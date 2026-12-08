// 推送到 Toki：OAuth（动态注册 + PKCE）连接、读工具、推送续费和试用到期、令牌刷新、失败重试、断开。
// Toki 的授权服务器和 MCP 接口全部在本地模拟；临时库、虚构订阅。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
const { ensureMigrated } = await import('../worker/migrate.ts');
const { putKv, getKv, upsert } = await import('../worker/store.ts');
const { addDays, addMonths, todayIn } = await import('../shared/billing.ts');
hook.deregister();

const ORIGIN = 'https://calends.fictional.invalid';
const TOKI = 'https://mcp.yestoki.com';
const today = todayIn('UTC');
let dir;
let env;

// ---- 模拟的 Toki ----
const toki = {
  challenge: '',
  codes: new Set(),
  access: new Set(),
  refreshes: 0,
  revoked: [],
  calls: [],
  failNextCall: false,
  regError: false,
  offline: false,
  tools: [
    { name: 'list_todos', inputSchema: { type: 'object', properties: {} } },
    {
      name: 'create_todo',
      description: 'Create a to-do',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' }, due_date: { type: 'string', format: 'date' }, notes: { type: 'string' } },
        required: ['title'],
      },
    },
  ],
};
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sse = (obj) => new Response(`event: message\ndata: ${JSON.stringify(obj)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });

async function fakeToki(url, init) {
  const u = new URL(url);
  const body = init?.body ? String(init.body) : '';
  if (u.pathname === '/.well-known/oauth-protected-resource') return Response.json({ resource: `${TOKI}/mcp`, authorization_servers: [TOKI] });
  if (u.pathname === '/.well-known/oauth-authorization-server')
    return Response.json({
      authorization_endpoint: `${TOKI}/authorize`,
      token_endpoint: `${TOKI}/token`,
      registration_endpoint: `${TOKI}/oauth/register`,
      revocation_endpoint: `${TOKI}/oauth/revoke`,
    });
  if (u.pathname === '/oauth/register') {
    if (toki.regError) return Response.json({ error: 'invalid_redirect_uri', error_description: 'redirect_uri must use https' }, { status: 400 });
    const reg = JSON.parse(body);
    assert.equal(reg.token_endpoint_auth_method, 'none');
    assert.deepEqual(reg.redirect_uris, [`${ORIGIN}/api/toki/callback`]);
    return Response.json({ client_id: 'fictional-client', redirect_uris: reg.redirect_uris }, { status: 201 });
  }
  if (u.pathname === '/token') {
    const p = new URLSearchParams(body);
    assert.equal(p.get('client_id'), 'fictional-client');
    assert.equal(p.get('resource'), `${TOKI}/mcp`);
    if (p.get('grant_type') === 'authorization_code') {
      // PKCE：verifier 的 SHA-256 要等于授权时给的 challenge
      if (b64url(createHash('sha256').update(p.get('code_verifier')).digest()) !== toki.challenge)
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      if (!toki.codes.has(p.get('code'))) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      toki.access.add('access-1');
      return Response.json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, token_type: 'Bearer' });
    }
    if (p.get('grant_type') === 'refresh_token') {
      toki.refreshes++;
      const access = `access-r${toki.refreshes}`;
      toki.access.add(access);
      return Response.json({ access_token: access, refresh_token: `refresh-r${toki.refreshes}`, expires_in: 3600 });
    }
  }
  if (u.pathname === '/oauth/revoke') {
    toki.revoked.push(new URLSearchParams(body).get('token'));
    return new Response(null, { status: 200 });
  }
  if (u.pathname === '/mcp') {
    const auth = new Headers(init.headers).get('authorization') ?? '';
    if (!toki.access.has(auth.replace('Bearer ', ''))) return new Response('unauthorized', { status: 401 });
    const msg = JSON.parse(body);
    if (msg.method === 'initialize') {
      const r = sse({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'toki' } } });
      r.headers.set('mcp-session-id', 'fictional-session');
      return r;
    }
    if (!msg.id) return new Response(null, { status: 202 });
    assert.equal(new Headers(init.headers).get('mcp-session-id'), 'fictional-session');
    if (msg.method === 'tools/list') return sse({ jsonrpc: '2.0', id: msg.id, result: { tools: toki.tools } });
    if (msg.method === 'tools/call') {
      toki.calls.push(msg.params);
      if (toki.failNextCall) {
        toki.failNextCall = false;
        return Response.json({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'list is full' }] } });
      }
      return Response.json({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'created' }] } });
    }
  }
  return new Response('not found', { status: 404 });
}

const realFetch = globalThis.fetch;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'calends-toki-'));
  env = { DB: openD1(join(dir, 'test.sqlite')), DEV_BYPASS_AUTH: '1', SITE_URL: ORIGIN };
  await ensureMigrated(env);
  await putKv(env, 'settings', { timezone: 'UTC', baseCurrency: 'USD', language: 'zh-CN', remindDays: 3 });
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(TOKI)) {
      if (toki.offline) return Promise.reject(new TypeError('fetch failed'));
      return fakeToki(url, init);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
});
after(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

const call = async (path, init = {}, e = env) => {
  const res = await worker.fetch(
    new Request(ORIGIN + path, { redirect: 'manual', ...init, headers: { 'content-type': 'application/json', origin: ORIGIN, ...init.headers } }),
    e,
  );
  return { status: res.status, location: res.headers.get('location'), body: await res.json().catch(() => undefined) };
};

/** 走一遍授权：拿授权地址，记下 challenge，假装用户同意，带授权码回调 */
async function connect() {
  const { body } = await call('/api/toki/connect', { method: 'POST' });
  const url = new URL(body.url);
  assert.equal(url.origin + url.pathname, `${TOKI}/authorize`);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('client_id'), 'fictional-client');
  toki.challenge = url.searchParams.get('code_challenge');
  toki.codes.add('code-1');
  return call(`/api/toki/callback?code=code-1&state=${url.searchParams.get('state')}`);
}

test('需要登录；连接时 state 对不上就失败，不留令牌', async () => {
  assert.equal((await call('/api/toki', {}, { DB: env.DB })).status, 401);
  const { body } = await call('/api/toki/connect', { method: 'POST' });
  toki.challenge = new URL(body.url).searchParams.get('code_challenge');
  toki.codes.add('code-x');
  const bad = await call('/api/toki/callback?code=code-x&state=forged');
  assert.equal(bad.status, 302);
  assert.match(bad.location, /settings\?toki=failed$/);
  assert.equal((await call('/api/toki')).body.connected, false);
});

test('连接：授权码换令牌（PKCE），读出工具并认出创建待办的字段；接口不回传令牌', async () => {
  const r = await connect();
  assert.match(r.location, /settings\?toki=ok$/);
  const view = (await call('/api/toki')).body;
  assert.equal(view.connected, true);
  assert.deepEqual(view.mapping, { tool: 'create_todo', title: 'title', due: 'due_date', dueKind: 'date', notes: 'notes' });
  assert.doesNotMatch(JSON.stringify(view), /access-1|refresh-1|fictional-client/);
  // 令牌不进备份
  const backup = await call('/api/backup');
  assert.doesNotMatch(JSON.stringify(backup.body), /access-1|refresh-1/);
});

test('推送：3 天内的续费和试用到期各推一次，再跑不重复；到期字段是那一天', async () => {
  const renew = addDays(today, 2);
  await upsert(env, 'subscriptions', 'music', {
    id: 'music',
    name: '虚构音乐',
    price: 10,
    currency: 'USD',
    category: 'tools',
    tags: [],
    cycle: { unit: 'month', every: 1 },
    start: addMonths(renew, -1),
    status: 'active',
  });
  await upsert(env, 'subscriptions', 'trial', {
    id: 'trial',
    name: '虚构试用',
    price: 5,
    currency: 'USD',
    category: 'tools',
    tags: [],
    cycle: { unit: 'month', every: 1 },
    start: addDays(today, -10),
    status: 'trial',
    trialEnd: addDays(today, 3),
  });
  await upsert(env, 'subscriptions', 'later', {
    id: 'later',
    name: '虚构以后',
    price: 7,
    currency: 'USD',
    category: 'tools',
    tags: [],
    cycle: { unit: 'month', every: 1 },
    start: addMonths(addDays(today, 10), -1),
    status: 'active',
  });
  toki.calls = [];
  const r = (await call('/api/toki/sync', { method: 'POST' })).body;
  assert.deepEqual(r, { pushed: 2, failed: 0 });
  const byTitle = Object.fromEntries(toki.calls.map((c) => [c.arguments.title, c]));
  const music = toki.calls.find((c) => c.arguments.title.includes('虚构音乐'));
  assert.equal(music.name, 'create_todo');
  assert.equal(music.arguments.due_date, renew);
  assert.match(music.arguments.title, /续费/);
  assert.match(music.arguments.notes, /calends\.fictional\.invalid/);
  assert.ok(Object.keys(byTitle).some((x) => x.includes('虚构试用') && x.includes('试用')));
  assert.ok(!toki.calls.some((c) => c.arguments.title.includes('虚构以后')), '10 天后的不推');
  toki.calls = [];
  assert.deepEqual((await call('/api/toki/sync', { method: 'POST' })).body, { pushed: 0, failed: 0 });
  assert.equal(toki.calls.length, 0);
  const recent = (await call('/api/toki')).body.recent;
  assert.equal(recent.length, 2);
  assert.ok(recent.every((x) => x.status === 'sent' && x.name));
});

test('访问令牌过期就用刷新令牌换新的；推送失败下一轮再试', async () => {
  const st = await getKv(env, 'toki');
  await putKv(env, 'toki', { ...st, tokens: { ...st.tokens, expiresAt: Date.now() - 1000 } });
  await upsert(env, 'subscriptions', 'video', {
    id: 'video',
    name: '虚构视频',
    price: 12,
    currency: 'USD',
    category: 'tools',
    tags: [],
    cycle: { unit: 'month', every: 1 },
    start: addMonths(addDays(today, 1), -1),
    status: 'active',
  });
  toki.failNextCall = true;
  const first = (await call('/api/toki/sync', { method: 'POST' })).body;
  assert.equal(toki.refreshes, 1);
  assert.deepEqual(first, { pushed: 0, failed: 1 });
  assert.match((await call('/api/toki')).body.status.error, /1 件待办没建成/);
  const second = (await call('/api/toki/sync', { method: 'POST' })).body;
  assert.deepEqual(second, { pushed: 1, failed: 0 });
  // 刷新令牌轮换后保存新的
  assert.equal((await getKv(env, 'toki')).tokens.refresh, 'refresh-r1');
});

test('认不出创建待办的工具：不推，页面拿到工具清单', async () => {
  const saved = toki.tools;
  toki.tools = [{ name: 'search_matters', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }];
  const r = (await call('/api/toki/tools', { method: 'POST' })).body;
  assert.equal(r.mapping, null);
  assert.deepEqual(
    r.tools.map((x) => x.name),
    ['search_matters'],
  );
  assert.deepEqual((await call('/api/toki/sync', { method: 'POST' })).body, { pushed: 0, failed: 0, skipped: 'noTool' });
  toki.tools = saved;
  await call('/api/toki/tools', { method: 'POST' });
});

test('关掉后不推；断开时作废刷新令牌并清掉本地保存', async () => {
  await call('/api/toki', { method: 'PUT', body: JSON.stringify({ enabled: false }) });
  assert.equal((await call('/api/toki/sync', { method: 'POST' })).body.skipped, 'off');
  await call('/api/toki', { method: 'DELETE' });
  assert.deepEqual(toki.revoked, ['refresh-r1']);
  const view = (await call('/api/toki')).body;
  assert.equal(view.connected, false);
  assert.deepEqual(await getKv(env, 'toki'), {});
});

test('连接失败时页面看得到原因：http 地址、连不上 Toki、Toki 拒绝注册', async () => {
  const http = await call('/api/toki/connect', { method: 'POST' }, { ...env, SITE_URL: 'http://192.168.1.5:8787' });
  assert.equal(http.status, 400);
  assert.match(http.body.error, /HTTPS/);
  assert.match(http.body.error, /192\.168\.1\.5/);

  toki.offline = true;
  const off = await call('/api/toki/connect', { method: 'POST' });
  toki.offline = false;
  assert.equal(off.status, 502);
  assert.match(off.body.error, /连不上 mcp\.yestoki\.com/);

  toki.regError = true;
  const rej = await call('/api/toki/connect', { method: 'POST' });
  toki.regError = false;
  assert.equal(rej.status, 502);
  assert.match(rej.body.error, /invalid_redirect_uri: redirect_uri must use https/);
  assert.doesNotMatch(JSON.stringify(rej.body), /server error/);
});
