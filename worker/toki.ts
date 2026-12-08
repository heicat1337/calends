// 把快续费、快结束试用的订阅推成 Toki（toki.com）里的待办。Calends 作为 Toki MCP 服务器的客户端：
// OAuth 2.1（动态注册公开客户端 + PKCE）授权一次，之后用刷新令牌续期；推送前用 tools/list 认出「创建待办」的工具和字段。
// 令牌只存在 kv 的 toki 键里，不随 JSON 备份导出，接口只回传状态不回传令牌。
import { siteUrl } from '../shared/base.ts';
import { todayIn } from '../shared/billing.ts';
import { cnDate, money } from '../shared/format.ts';
import { t } from '../shared/i18n.ts';
import { pickTodoTool, todoArgs, tokiEvents, type McpToolInfo, type TokiEvent, type TokiMapping } from '../shared/toki.ts';
import { randomToken } from './auth.ts';
import type { Env } from './env.ts';
import { HttpError, readJson } from './http.ts';
import { getKv, loadState, putKv } from './store.ts';

export const TOKI_MCP = 'https://mcp.yestoki.com/mcp';
const KEY = 'toki';
const AUTH_KEY = 'tokiAuth';
const PROTOCOL = '2025-06-18';
/** 推失败的同一件事最多试几次（每轮定时任务一次） */
const MAX_ATTEMPTS = 5;
const TIMEOUT_MS = 20_000;

interface TokiTokens {
  access: string;
  refresh?: string;
  /** 毫秒时间戳；没有 expires_in 时不记 */
  expiresAt?: number;
}

interface TokiState {
  clientId?: string;
  redirectUri?: string;
  tokens?: TokiTokens;
  enabled?: boolean;
  mapping?: TokiMapping;
  /** 连接时读到的工具（只留名字和说明，给页面显示） */
  tools?: Array<{ name: string; description?: string }>;
  status?: { ok: boolean; error?: string; at: string };
}

const getState = async (env: Env) => (await getKv<TokiState>(env, KEY)) ?? {};
const putState = (env: Env, s: TokiState) => putKv(env, KEY, s);
const status = (ok: boolean, error?: string) => ({ ok, ...(error ? { error: error.slice(0, 300) } : {}), at: new Date().toISOString() });

// ---- OAuth ----

interface AuthMeta {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
}

async function fetchJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const u = new URL(url);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    // 连不上（被墙、DNS、超时）：说清楚是服务器连不到 Toki，而不是笼统的「服务器出错」
    throw new HttpError(502, t('server.toki.unreachable', { host: u.host }));
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  // 不把令牌、授权码写进错误；只带状态码和 Toki 给的错误名、说明
  if (!res.ok) {
    const reason = [data.error, data.error_description].filter((x) => typeof x === 'string' && x).join(': ');
    throw new HttpError(502, t('server.toki.rejected', { step: u.pathname, status: res.status, reason: String(reason || '—').slice(0, 200) }));
  }
  return data;
}

/** 按 MCP 授权规范从资源元数据找到授权服务器，再读它的元数据 */
async function discover(): Promise<AuthMeta> {
  const origin = new URL(TOKI_MCP).origin;
  const res = await fetchJson(`${origin}/.well-known/oauth-protected-resource`).catch(() => ({}) as Record<string, unknown>);
  const as = (Array.isArray(res.authorization_servers) && typeof res.authorization_servers[0] === 'string' ? res.authorization_servers[0] : origin).replace(
    /\/+$/,
    '',
  );
  const meta = await fetchJson(`${as}/.well-known/oauth-authorization-server`);
  if (typeof meta.authorization_endpoint !== 'string' || typeof meta.token_endpoint !== 'string') throw new Error('Toki: bad authorization metadata');
  return meta as unknown as AuthMeta;
}

const sha256Bytes = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/** 开始连接：需要时注册客户端，返回让浏览器打开的授权地址 */
export async function startConnect(env: Env): Promise<string> {
  if (!env.SITE_URL) throw new HttpError(400, t('server.toki.noSite'));
  const redirectUri = `${env.SITE_URL}/api/toki/callback`;
  // OAuth 2.1 要求回调地址是 HTTPS（本机地址除外）：用 http:// 或内网 IP 打开时 Toki 会拒绝注册，先讲明白
  const host = new URL(redirectUri).hostname;
  if (new URL(redirectUri).protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(host))
    throw new HttpError(400, t('server.toki.needHttps', { url: env.SITE_URL }));
  const meta = await discover();
  const st = await getState(env);
  let clientId = st.redirectUri === redirectUri ? st.clientId : undefined;
  if (!clientId) {
    if (!meta.registration_endpoint) throw new Error('Toki: no registration endpoint');
    const reg = await fetchJson(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Calends',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'todos',
      }),
    });
    if (typeof reg.client_id !== 'string') throw new Error('Toki: registration returned no client_id');
    clientId = reg.client_id;
    await putState(env, { ...st, clientId, redirectUri });
  }
  const verifier = randomToken(32);
  const state = randomToken(16);
  await putKv(env, AUTH_KEY, { state, verifier, expiresAt: Date.now() + 10 * 60_000 });
  const url = new URL(meta.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'todos',
    state,
    code_challenge: b64url(await sha256Bytes(verifier)),
    code_challenge_method: 'S256',
    resource: TOKI_MCP,
  }).toString();
  return url.toString();
}

async function tokenRequest(meta: AuthMeta, params: Record<string, string>): Promise<TokiTokens> {
  const data = await fetchJson(meta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ ...params, resource: TOKI_MCP }).toString(),
  });
  if (typeof data.access_token !== 'string') throw new Error('Toki: token response without access_token');
  return {
    access: data.access_token,
    ...(typeof data.refresh_token === 'string' ? { refresh: data.refresh_token } : {}),
    ...(typeof data.expires_in === 'number' ? { expiresAt: Date.now() + data.expires_in * 1000 } : {}),
  };
}

/** 授权回调：校验 state，用授权码换令牌，然后读一次工具清单 */
export async function finishConnect(env: Env, code: string, state: string): Promise<void> {
  const pending = await getKv<{ state: string; verifier: string; expiresAt: number }>(env, AUTH_KEY);
  await putKv(env, AUTH_KEY, null);
  if (!pending || pending.state !== state || pending.expiresAt < Date.now()) throw new HttpError(400, t('server.toki.badState'));
  const st = await getState(env);
  if (!st.clientId || !st.redirectUri) throw new HttpError(400, t('server.toki.badState'));
  const meta = await discover();
  const tokens = await tokenRequest(meta, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: st.redirectUri,
    client_id: st.clientId,
    code_verifier: pending.verifier,
  });
  await putState(env, { ...st, tokens, enabled: st.enabled ?? true });
  await refreshTools(env);
}

/** 拿一个可用的访问令牌：快过期或 force 时用刷新令牌换新的（刷新令牌轮换时一并保存） */
async function accessToken(env: Env, force = false): Promise<string> {
  const st = await getState(env);
  if (!st.tokens) throw new HttpError(409, t('server.toki.notConnected'));
  const fresh = !st.tokens.expiresAt || st.tokens.expiresAt - 60_000 > Date.now();
  if (fresh && !force) return st.tokens.access;
  if (!st.tokens.refresh || !st.clientId) throw new Error(t('server.toki.expired'));
  const tokens = await tokenRequest(await discover(), { grant_type: 'refresh_token', refresh_token: st.tokens.refresh, client_id: st.clientId });
  await putState(env, { ...(await getState(env)), tokens: { ...tokens, refresh: tokens.refresh ?? st.tokens.refresh } });
  return tokens.access;
}

// ---- MCP（可流式 HTTP）----

class McpSession {
  private sessionId?: string;
  private seq = 0;
  private env: Env;
  private token: string;
  constructor(env: Env, token: string) {
    this.env = env;
    this.token = token;
  }

  private async post(body: unknown): Promise<Response> {
    return fetch(TOKI_MCP, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL,
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  /** 发一个请求并取回同 id 的响应；响应可能是 JSON，也可能是 SSE 流里的一条 */
  async request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.seq;
    let res = await this.post({ jsonrpc: '2.0', id, method, params });
    if (res.status === 401) {
      // 令牌被提前作废：刷新一次再试
      this.token = await accessToken(this.env, true);
      res = await this.post({ jsonrpc: '2.0', id, method, params });
    }
    if (!res.ok) throw new Error(`Toki MCP ${method}: ${res.status}`);
    this.sessionId = res.headers.get('mcp-session-id') ?? this.sessionId;
    const type = res.headers.get('content-type') ?? '';
    const text = await res.text();
    const messages = type.includes('text/event-stream')
      ? text
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => {
            try {
              return JSON.parse(l.slice(5).trim());
            } catch {
              return undefined;
            }
          })
      : [JSON.parse(text)];
    const reply = messages.flat().find((m) => m && m.id === id) as { result?: Record<string, unknown>; error?: { message?: string } } | undefined;
    if (!reply) throw new Error(`Toki MCP ${method}: no response`);
    if (reply.error) throw new Error(`Toki MCP ${method}: ${reply.error.message ?? 'error'}`);
    return reply.result ?? {};
  }

  async notify(method: string): Promise<void> {
    const res = await this.post({ jsonrpc: '2.0', method });
    await res.body?.cancel();
  }

  static async open(env: Env): Promise<McpSession> {
    const s = new McpSession(env, await accessToken(env));
    await s.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'Calends', version: '1' } });
    await s.notify('notifications/initialized');
    return s;
  }
}

/** 读工具清单并认出「创建待办」的工具；认不出时保留清单给页面显示 */
export async function refreshTools(env: Env): Promise<TokiState> {
  try {
    const mcp = await McpSession.open(env);
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const r = await mcp.request('tools/list', cursor ? { cursor } : {});
      tools.push(...((r.tools as McpToolInfo[]) ?? []));
      cursor = typeof r.nextCursor === 'string' ? r.nextCursor : undefined;
      if (!cursor) break;
    }
    const mapping = pickTodoTool(tools);
    const st = await getState(env);
    const next: TokiState = {
      ...st,
      tools: tools.map((x) => ({ name: x.name, ...(x.description ? { description: x.description.slice(0, 200) } : {}) })),
      mapping,
      status: mapping ? status(true) : status(false, t('server.toki.noTodoTool')),
    };
    if (!mapping) delete next.mapping;
    await putState(env, next);
    return next;
  } catch (e) {
    const st = await getState(env);
    await putState(env, { ...st, status: status(false, e instanceof Error ? e.message : String(e)) });
    throw e;
  }
}

// ---- 推送 ----

function texts(e: TokiEvent, site: string): { title: string; notes: string } {
  const p = { name: e.name, date: cnDate(e.date, true), amount: money(e.amount, e.currency) };
  return {
    title: t(e.kind === 'trial' ? 'server.toki.trialTitle' : 'server.toki.renewTitle', p),
    notes: t('server.toki.notes', { url: site ? `${site}/` : 'Calends' }),
  };
}

/**
 * 推送 3 天内要续费、试用到期的订阅；每件事只推一次（toki_pushes 记账），失败的下一轮再试，最多 5 次。
 * 没连接、关掉了或没认出工具时什么都不做。
 */
export async function syncToki(env: Env): Promise<{ pushed: number; failed: number; skipped?: string }> {
  const st = await getState(env);
  if (!st.tokens || st.enabled === false) return { pushed: 0, failed: 0, skipped: 'off' };
  if (!st.mapping) return { pushed: 0, failed: 0, skipped: 'noTool' };
  const state = await loadState(env, false);
  const today = todayIn(state.settings.timezone);
  const events = tokiEvents(state, today);
  if (!events.length) return { pushed: 0, failed: 0 };
  const done = await env.DB.prepare(`SELECT key, status, attempts FROM toki_pushes WHERE key IN (${events.map((_, i) => `?${i + 1}`).join(',')})`)
    .bind(...events.map((e) => e.key))
    .all<{ key: string; status: string; attempts: number }>();
  const byKey = new Map(done.results.map((r) => [r.key, r]));
  const todo = events.filter((e) => {
    const r = byKey.get(e.key);
    return !r || (r.status !== 'sent' && r.attempts < MAX_ATTEMPTS);
  });
  if (!todo.length) return { pushed: 0, failed: 0 };
  let pushed = 0;
  let failed = 0;
  let mcp: McpSession | undefined;
  for (const e of todo) {
    let error: string | undefined;
    try {
      mcp ??= await McpSession.open(env);
      // 定时任务里没有请求地址：用后台最近一次访问时记下的地址
      const { title, notes } = texts(e, siteUrl(env.SITE_URL || state.settings.siteUrl || '', env.BASE_PATH));
      const r = await mcp.request('tools/call', { name: st.mapping.tool, arguments: todoArgs(st.mapping, title, notes, e.date, state.settings.timezone) });
      if (r.isError) {
        const content = Array.isArray(r.content) ? (r.content as Array<{ text?: string }>).map((c) => c.text ?? '').join(' ') : '';
        throw new Error(`Toki ${st.mapping.tool}: ${content || 'error'}`);
      }
      pushed++;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      failed++;
    }
    await env.DB.prepare(
      `INSERT INTO toki_pushes (key, status, attempts, error, pushed_at) VALUES (?1, ?2, 1, ?3, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET status = excluded.status, attempts = toki_pushes.attempts + 1, error = excluded.error, pushed_at = excluded.pushed_at`,
    )
      .bind(e.key, error ? 'failed' : 'sent', error?.slice(0, 300) ?? null)
      .run();
  }
  // 两个月前的推送记录没用了：日期早于今天的事件不会再推
  await env.DB.prepare("DELETE FROM toki_pushes WHERE pushed_at < datetime('now', '-60 days')").run();
  await putState(env, { ...(await getState(env)), status: failed ? status(false, t('server.toki.someFailed', { count: failed })) : status(true) });
  return { pushed, failed };
}

/** 断开：尽量作废刷新令牌，然后清掉本地保存的客户端和令牌 */
export async function disconnect(env: Env): Promise<void> {
  const st = await getState(env);
  if (st.tokens?.refresh && st.clientId) {
    try {
      const meta = await discover();
      if (meta.revocation_endpoint)
        await fetch(meta.revocation_endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: st.tokens.refresh, token_type_hint: 'refresh_token', client_id: st.clientId }).toString(),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch {
      // 作废失败也照样在本地断开
    }
  }
  await putKv(env, KEY, {});
  await putKv(env, AUTH_KEY, null);
}

// ---- 接口（登录后）----

/** 页面上要看到原因：Toki 这边的出错（MCP 报错、令牌失效）转成带说明的 502，不落成笼统的「server error」 */
async function readable<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, e instanceof Error ? e.message : String(e));
  }
}

const json = (data: unknown, status = 200) => Response.json(data, { status });

export async function tokiApi(req: Request, env: Env, path: string): Promise<Response | undefined> {
  const method = req.method;
  if (path === '/api/toki' && method === 'GET') {
    const st = await getState(env);
    const rows = await env.DB.prepare('SELECT key, status, attempts, error, pushed_at FROM toki_pushes ORDER BY pushed_at DESC LIMIT 10').all<{
      key: string;
      status: string;
      attempts: number;
      error: string | null;
      pushed_at: string;
    }>();
    const names = new Map((await loadState(env, false)).subscriptions.map((x) => [x.id, x.name]));
    // 键是「类别:订阅:日期」；订阅删了就只显示日期
    const recent = rows.results.map((r) => {
      const [kind, subId, date] = r.key.split(':');
      return { ...r, kind, date, name: names.get(subId) ?? '' };
    });
    // 不回传令牌和客户端信息
    return json({
      connected: !!st.tokens,
      enabled: st.enabled !== false,
      mapping: st.mapping ?? null,
      tools: st.tools ?? [],
      status: st.status ?? null,
      recent,
    });
  }
  if (path === '/api/toki' && method === 'PUT') {
    const b = await readJson<{ enabled?: unknown }>(req);
    const st = await getState(env);
    if (typeof b.enabled === 'boolean') await putState(env, { ...st, enabled: b.enabled });
    return json({ ok: true });
  }
  if (path === '/api/toki' && method === 'DELETE') return (await disconnect(env), json({ ok: true }));
  if (path === '/api/toki/connect' && method === 'POST') return json({ url: await readable(startConnect(env)) });
  if (path === '/api/toki/callback' && method === 'GET') {
    const u = new URL(req.url);
    const code = u.searchParams.get('code');
    const state = u.searchParams.get('state') ?? '';
    // 授权页上点了拒绝、或任何失败：回到设置页显示原因，不留半截状态
    let result = 'ok';
    try {
      if (!code) throw new Error(u.searchParams.get('error') ?? 'denied');
      await finishConnect(env, code, state);
    } catch (e) {
      result = 'failed';
      const st = await getState(env);
      await putState(env, { ...st, status: status(false, e instanceof Error ? e.message : String(e)) });
    }
    return Response.redirect(`${env.SITE_URL ?? new URL(req.url).origin}/settings?toki=${result}`, 302);
  }
  if (path === '/api/toki/tools' && method === 'POST') {
    const st = await readable(refreshTools(env));
    return json({ mapping: st.mapping ?? null, tools: st.tools ?? [] });
  }
  if (path === '/api/toki/sync' && method === 'POST') return json(await readable(syncToki(env)));
  return undefined;
}

/** 定时任务用：出错只记在状态里，不影响其他任务 */
export async function scheduledToki(env: Env): Promise<void> {
  try {
    const r = await syncToki(env);
    if (r.pushed || r.failed) console.log('[toki]', JSON.stringify(r));
  } catch (e) {
    const st = await getState(env);
    if (st.tokens) await putState(env, { ...st, status: status(false, e instanceof Error ? e.message : String(e)) });
    console.error('[toki]', e instanceof Error ? e.message : e);
  }
}
