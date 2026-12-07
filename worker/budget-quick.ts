// 一句话记账：iOS 快捷指令（记账令牌 + HTTP）与 Telegram 机器人。
// 两条路都是「先解析成草稿、回复结果，确认后才写入」：草稿只能用一次，一天后过期。
// Telegram 复用已配置的 Telegram 通知渠道（同一个机器人和 chat），只处理来自那个 chat 的消息；
// 收消息用长轮询，只在 Docker / Node 部署里运行（见 docker/entrypoint.mjs），不需要公网地址。
import { parseQuickMany, type NoteHint, type QuickParse } from '../shared/budget-parse.ts';
import { monthOf, summarizeBudget, summarizeCategory, type BudgetCategory, type BudgetEntry } from '../shared/budget.ts';
import { uid } from '../shared/billing.ts';
import { cnDate, money } from '../shared/format.ts';
import { t } from '../shared/i18n.ts';
import { channelsOf, type Channel } from '../shared/types.ts';
import { randomToken, sha256 } from './auth.ts';
import { aiParse } from './budget-ai.ts';
import {
  checkOverspend,
  deleteEntry,
  entryFrom,
  findCategory,
  getBudgetSettings,
  getEntry,
  loadCategories,
  loadFlows,
  saveEntries,
  todayOf,
} from './budget.ts';
import type { Env } from './env.ts';
import { HttpError, readJson } from './http.ts';
import { applyLocale, settingsLocale, withLocaleScope } from './i18n.ts';
import { getKv, getSettings, putKv } from './store.ts';

const json = (data: unknown, status = 200) => Response.json(data, { status });
const DRAFT_TTL_MS = 24 * 3_600_000;

// ---- 草稿 ----

/** 一条消息解析出的草稿：可以有好几笔（「瑞幸13 晚饭自助餐93」）。done 是确认后写入的那几笔，撤销用 */
export interface Draft {
  text: string;
  source: 'api' | 'telegram';
  items: QuickParse[];
  /** 这份草稿是 AI 解析的（预览里注明） */
  ai?: boolean;
  done?: string[];
}

async function saveDraft(env: Env, d: Draft, id = uid()): Promise<string> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM budget_drafts WHERE created_at < ?1').bind(now - DRAFT_TTL_MS),
    env.DB.prepare('INSERT INTO budget_drafts (id, data, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET data = excluded.data').bind(
      id,
      JSON.stringify(d),
      now,
    ),
  ]);
  return id;
}

async function getDraft(env: Env, id: string): Promise<Draft | undefined> {
  const r = await env.DB.prepare('SELECT data FROM budget_drafts WHERE id = ?1 AND created_at >= ?2')
    .bind(id, Date.now() - DRAFT_TTL_MS)
    .first<{ data: string }>();
  if (!r) return undefined;
  // 升级前存下的草稿只有一笔，字段在最外层
  const d = JSON.parse(r.data) as Draft & QuickParse;
  return d.items ? d : { text: d.text, source: d.source, items: [{ amount: d.amount, date: d.date, note: d.note, categoryId: d.categoryId, via: d.via }] };
}

/** 取走草稿：删除成功的那一次才算数，同一份草稿不会被确认两次 */
async function takeDraft(env: Env, id: string): Promise<Draft | undefined> {
  const d = await getDraft(env, id);
  if (!d || d.done) return undefined;
  const r = await env.DB.prepare('DELETE FROM budget_drafts WHERE id = ?1').bind(id).run();
  return r.meta.changes ? d : undefined;
}

const dropDraft = (env: Env, id: string) => env.DB.prepare('DELETE FROM budget_drafts WHERE id = ?1').bind(id).run();

/** 最近记过的备注 → 类别，给解析猜类别用 */
async function loadHints(env: Env): Promise<NoteHint[]> {
  const rows = await env.DB.prepare(
    "SELECT note, category_id FROM budget_entries WHERE note != '' AND amount > 0 ORDER BY date DESC, created_at DESC LIMIT 500",
  ).all<{ note: string; category_id: string }>();
  return rows.results.map((r) => ({ note: r.note, categoryId: r.category_id }));
}

export async function draftFrom(env: Env, text: string, source: Draft['source']): Promise<{ id: string; draft: Draft; categories: BudgetCategory[] }> {
  const [categories, hints, today] = await Promise.all([loadCategories(env), loadHints(env), todayOf(env)]);
  if (!categories.length) throw new HttpError(409, t('server.budget.quick.noCategories'));
  const msg = text.slice(0, 300);
  // 先用 AI（配置了且没关时）；AI 不可用或结果不合格就按规则解析
  const ai = await aiParse(env, msg, categories, hints, today);
  const draft: Draft = { items: ai ?? parseQuickMany(msg, categories, hints, today), text: msg, source, ...(ai ? { ai: true } : {}) };
  return { id: await saveDraft(env, draft), draft, categories };
}

const label = (c: BudgetCategory) => [c.icon, c.name].filter(Boolean).join(' ');
/** 第一笔还没定类别的；都定了返回 -1 */
const pendingIndex = (d: Draft) => d.items.findIndex((x) => !x.categoryId);
const openCategories = (categories: BudgetCategory[], d: Draft) => categories.filter((c) => !c.endMonth || d.items.some((x) => c.endMonth! >= monthOf(x.date)));

/** 给还没定类别的笔补上类别：只给第一笔（Telegram 逐笔问），或全部（快捷指令一次选一个） */
function assignCategory(d: Draft, categoryId: string, all: boolean) {
  for (const x of d.items) {
    if (x.categoryId) continue;
    x.categoryId = categoryId;
    if (!all) break;
  }
}

/** 草稿的说明：缺什么，或者每笔记到哪、记完后各类别本月还剩多少 */
async function describe(env: Env, d: Draft, categories: BudgetCategory[]): Promise<{ message: string; needs?: 'amount' | 'category'; pending?: number }> {
  if (d.items.some((x) => x.amount === undefined || x.amount === 0)) return { message: t('server.budget.quick.noAmount'), needs: 'amount' };
  const n = d.items.length;
  const pending = pendingIndex(d);
  if (pending >= 0) {
    const x = d.items[pending];
    const p = { amount: String(x.amount), note: x.note || '—', index: pending + 1, count: n };
    return { message: t(n > 1 ? 'server.budget.quick.pickCategoryOf' : 'server.budget.quick.pickCategory', p), needs: 'category', pending };
  }
  const byId = new Map(categories.map((c) => [c.id, c]));
  if (d.items.some((x) => !byId.has(x.categoryId!))) throw new HttpError(409, t('server.budget.noCategoryId'));
  const flows = await loadFlows(env);
  const added = d.items.map((x) => ({ categoryId: x.categoryId!, month: monthOf(x.date), spent: x.amount!, transferred: 0 }));
  const after = (c: BudgetCategory, month: string) => summarizeCategory(c, [...flows, ...added], month);
  const byAi = d.ai ? `\n${t('server.budget.quick.byAi')}` : '';
  if (n === 1) {
    const [x] = d.items;
    const c = byId.get(x.categoryId!)!;
    const s = after(c, monthOf(x.date));
    return {
      message:
        t('server.budget.quick.preview', {
          category: label(c),
          amount: money(x.amount!, c.currency),
          date: cnDate(x.date, true),
          note: x.note || '—',
          left: money(s.monthLeft, c.currency),
          balance: money(s.balance, c.currency),
        }) + byAi,
    };
  }
  const lines = d.items.map((x, i) => {
    const c = byId.get(x.categoryId!)!;
    return t('server.budget.quick.previewLine', { index: i + 1, category: label(c), amount: money(x.amount!, c.currency), note: x.note || '—' });
  });
  // 几笔日期不同时，每行写自己的日期，标题不写日期
  const sameDay = d.items.every((x) => x.date === d.items[0].date);
  const head = sameDay
    ? t('server.budget.quick.previewHead', { count: n, date: cnDate(d.items[0].date, true) })
    : t('server.budget.quick.previewHeadDays', { count: n });
  const body = sameDay ? lines : lines.map((l, i) => `${l} (${cnDate(d.items[i].date)})`);
  return { message: [head, ...body, ...afterLines(d, byId, after)].join('\n') + byAi };
}

/** 每个涉及的类别一行：记完后本月剩多少、累计多少 */
function afterLines(d: Draft, byId: Map<string, BudgetCategory>, after: (c: BudgetCategory, month: string) => { monthLeft: number; balance: number }) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of d.items) {
    const key = `${x.categoryId}|${monthOf(x.date)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const c = byId.get(x.categoryId!)!;
    const s = after(c, monthOf(x.date));
    out.push(t('server.budget.quick.previewAfter', { category: label(c), left: money(s.monthLeft, c.currency), balance: money(s.balance, c.currency) }));
  }
  return out;
}

/**
 * 确认：取走草稿，把几笔一起写入（一个事务）。写入失败时把草稿放回去，可以再点一次；
 * 写好后草稿留着记下写入的 id，供一天内撤销，但不能再被确认。
 */
async function commit(env: Env, id: string): Promise<{ entries: BudgetEntry[]; categories: BudgetCategory[] }> {
  const d = await takeDraft(env, id);
  if (!d) throw new HttpError(404, t('server.budget.quick.draftGone'));
  try {
    const categories = await loadCategories(env);
    const today = await todayOf(env);
    const entries = d.items.map((x) =>
      entryFrom({ category: x.categoryId, amount: x.amount, date: x.date, note: x.note }, categories, { id: uid(), today, source: d.source }),
    );
    await saveEntries(env, entries);
    await checkOverspend(env, entries);
    await saveDraft(env, { ...d, done: entries.map((e) => e.id) }, id);
    return { entries, categories };
  } catch (e) {
    await saveDraft(env, d, id).catch(() => {});
    throw e;
  }
}

async function savedMessage(env: Env, entries: BudgetEntry[], categories: BudgetCategory[]): Promise<string> {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const flows = await loadFlows(env);
  if (entries.length === 1) {
    const [e] = entries;
    const c = byId.get(e.categoryId)!;
    const s = summarizeCategory(c, flows, monthOf(e.date));
    return t('server.budget.quick.saved', { category: label(c), amount: money(e.amount, c.currency), left: money(s.monthLeft, c.currency) });
  }
  const d: Draft = { text: '', source: 'api', items: entries.map((e) => ({ amount: e.amount, date: e.date, note: e.note, categoryId: e.categoryId })) };
  return [t('server.budget.quick.savedMulti', { count: entries.length }), ...afterLines(d, byId, (c, month) => summarizeCategory(c, flows, month))].join('\n');
}

/** 撤销一次确认写入的几笔：只删一句话记账来源的，网页和助手记的不经这里删 */
async function undoDraft(env: Env, id: string): Promise<boolean> {
  const d = await getDraft(env, id);
  if (!d?.done) return false;
  for (const eid of d.done) {
    const e = await getEntry(env, eid);
    if (e && (e.source === 'api' || e.source === 'telegram')) await deleteEntry(env, eid);
  }
  await dropDraft(env, id);
  return true;
}

// ---- 记账令牌（快捷指令用）：只能记账，和登录、MCP 令牌分开 ----

export interface QuickToken {
  id: string;
  name: string;
  hash: string;
  prefix: string;
  createdAt: string;
}
const TOKENS = 'budgetTokens';
const storedTokens = async (env: Env) => (await getKv<QuickToken[]>(env, TOKENS)) ?? [];
export const listQuickTokens = async (env: Env) => (await storedTokens(env)).map(({ hash: _h, ...x }) => x);

export async function createQuickToken(env: Env, name: string): Promise<{ token: string; item: Omit<QuickToken, 'hash'> }> {
  const token = `bud_${randomToken(24)}`;
  const item: QuickToken = {
    id: randomToken(6),
    name: name.trim().slice(0, 40) || t('server.budget.quick.tokenName'),
    hash: await sha256(token),
    prefix: token.slice(0, 10),
    createdAt: new Date().toISOString(),
  };
  await putKv(env, TOKENS, [...(await storedTokens(env)), item]);
  const { hash: _h, ...view } = item;
  return { token, item: view };
}

export async function revokeQuickToken(env: Env, id: string): Promise<void> {
  await putKv(
    env,
    TOKENS,
    (await storedTokens(env)).filter((x) => x.id !== id),
  );
}

async function tokenOk(req: Request, env: Env): Promise<boolean> {
  const raw = req.headers
    .get('authorization')
    ?.match(/^Bearer\s+(.+)$/i)?.[1]
    ?.trim();
  if (!raw?.startsWith('bud_')) return false;
  const hash = await sha256(raw);
  return (await storedTokens(env)).some((x) => x.hash === hash);
}

/**
 * 快捷指令接口（记账令牌鉴权，不走登录会话）：
 * POST /api/budget/quick/parse  { text, category? } → { ok, draft_id, message, items, needs?, categories? }
 * POST /api/budget/quick/record { draft_id, category? } → { ok, id, ids, message }
 * POST /api/budget/quick/undo   { draft_id } 或 { id } → { ok, message }
 * 一条消息可以有好几笔；category 补给所有没认出类别的那几笔。
 */
export async function quickApi(req: Request, env: Env, path: string): Promise<Response | undefined> {
  if (!path.startsWith('/api/budget/quick/')) return undefined;
  if (req.method !== 'POST') return json({ ok: false, message: 'method not allowed' }, 405);
  if (!(await tokenOk(req, env))) return json({ ok: false, message: t('server.budget.quick.badToken') }, 401);
  const b = await readJson<Record<string, unknown>>(req);
  try {
    if (path === '/api/budget/quick/parse') {
      const text = typeof b.text === 'string' ? b.text.trim() : '';
      if (!text) return json({ ok: false, message: t('server.budget.quick.noAmount'), needs: 'amount' }, 400);
      const { id, draft, categories } = await draftFrom(env, text, 'api');
      if (b.category != null && b.category !== '') {
        assignCategory(draft, findCategory(categories, b.category).id, true);
        await saveDraft(env, draft, id);
      }
      const d = await describe(env, draft, categories);
      const byId = new Map(categories.map((c) => [c.id, c]));
      const items = draft.items.map((x) => {
        const c = x.categoryId ? byId.get(x.categoryId) : undefined;
        return { category: c?.name ?? null, amount: x.amount ?? null, currency: c?.currency ?? null, date: x.date, note: x.note };
      });
      return json({
        ok: !d.needs,
        draft_id: id,
        message: d.message,
        ...(d.needs ? { needs: d.needs } : {}),
        ...(d.needs === 'category' ? { categories: openCategories(categories, draft).map((c) => c.name) } : {}),
        items,
        // 只有一笔时的旧字段，已搭好的快捷指令照常可用
        draft: items[0],
      });
    }
    if (path === '/api/budget/quick/record') {
      const id = typeof b.draft_id === 'string' ? b.draft_id : '';
      // 解析时没认出类别：确认时可以补上（快捷指令里从列表选一个）
      if (b.category != null && b.category !== '') {
        const d = await getDraft(env, id);
        if (!d || d.done) throw new HttpError(404, t('server.budget.quick.draftGone'));
        assignCategory(d, findCategory(await loadCategories(env), b.category).id, true);
        await saveDraft(env, d, id);
      }
      const { entries, categories } = await commit(env, id);
      return json({ ok: true, id: entries[0].id, ids: entries.map((e) => e.id), message: await savedMessage(env, entries, categories) }, 201);
    }
    if (path === '/api/budget/quick/undo') {
      if (typeof b.draft_id === 'string') {
        if (!(await undoDraft(env, b.draft_id))) throw new HttpError(404, t('server.budget.noEntry'));
        return json({ ok: true, message: t('server.budget.quick.undone') });
      }
      const id = typeof b.id === 'string' ? b.id : '';
      const e = await getEntry(env, id);
      // 只撤销一句话记账记下的那几笔，网页和助手记的不经这里删
      if (!e || (e.source !== 'api' && e.source !== 'telegram')) throw new HttpError(404, t('server.budget.noEntry'));
      await deleteEntry(env, id);
      return json({ ok: true, message: t('server.budget.quick.undone') });
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    return json({ ok: false, message: e instanceof Error ? e.message : String(e) }, status);
  }
  return json({ ok: false, message: 'not found' }, 404);
}

// ---- Telegram ----

interface TgMessage {
  message_id: number;
  chat: { id: number | string };
  text?: string;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; data?: string; message?: TgMessage };
}
type Keyboard = Array<Array<{ text: string; callback_data: string }>>;

export interface TelegramStatus {
  offset?: number;
  ok?: boolean;
  error?: string;
  at?: string;
}
const STATUS = 'budgetTelegram';
export const telegramStatus = async (env: Env) => (await getKv<TelegramStatus>(env, STATUS)) ?? {};
const setStatus = async (env: Env, s: TelegramStatus) => putKv(env, STATUS, { ...(await telegramStatus(env)), ...s, at: new Date().toISOString() });

/** 开着 Telegram 记账时用的那个通知渠道（要有机器人令牌和 chat ID） */
export async function telegramChannel(env: Env): Promise<Channel | undefined> {
  const tg = (await getBudgetSettings(env)).telegram;
  if (!tg?.enabled) return undefined;
  const c = channelsOf(await getSettings(env)).find((x) => x.id === tg.channelId && x.kind === 'telegram');
  return c?.config.token && c.config.chatId ? c : undefined;
}

async function tg(token: string, method: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string };
  // 不把带令牌的地址写进错误
  if (!data.ok) throw new Error(`Telegram ${method}: ${res.status} ${data.description ?? ''}`.trim());
  return data.result;
}

function confirmKeyboard(draftId: string): Keyboard {
  return [
    [
      { text: t('server.budget.quick.tgSave'), callback_data: `b:ok:${draftId}` },
      { text: t('server.budget.quick.tgCancel'), callback_data: `b:no:${draftId}` },
    ],
  ];
}
function categoryKeyboard(draftId: string, cats: BudgetCategory[]): Keyboard {
  const rows: Keyboard = [];
  for (let i = 0; i < cats.length; i += 2) rows.push(cats.slice(i, i + 2).map((c) => ({ text: label(c), callback_data: `b:c:${draftId}:${c.id}` })));
  rows.push([{ text: t('server.budget.quick.tgCancel'), callback_data: `b:no:${draftId}` }]);
  return rows;
}

async function monthSummary(env: Env): Promise<string> {
  const month = monthOf(await todayOf(env));
  const { rows } = summarizeBudget(await loadCategories(env), await loadFlows(env), month);
  if (!rows.length) return t('server.budget.quick.noCategories');
  return [
    t('server.budget.quick.summaryTitle'),
    ...rows
      .filter((r) => r.active || r.spent)
      .map((r) =>
        t('server.budget.quick.summaryRow', {
          category: label(r.category),
          left: money(r.monthLeft, r.category.currency),
          balance: money(r.balance, r.category.currency),
        }),
      ),
  ].join('\n');
}

/** 处理一条更新。只认配置的那个 chat；别处来的消息不回复，免得机器人被陌生人拿来探测账本 */
export async function handleTelegramUpdate(env: Env, channel: Channel, u: TgUpdate): Promise<void> {
  const token = channel.config.token;
  const chat = String(channel.config.chatId);
  const send = (text: string, keyboard?: Keyboard) =>
    tg(token, 'sendMessage', { chat_id: chat, text, ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}) });

  if (u.message?.text && String(u.message.chat.id) === chat) {
    const text = u.message.text.trim();
    if (/^\/(start|help)\b/.test(text)) return void (await send(t('server.budget.quick.tgHelp')));
    if (/^\/budget\b/.test(text) || text === t('server.budget.quick.tgSummaryWord')) return void (await send(await monthSummary(env)));
    try {
      const { id, draft, categories } = await draftFrom(env, text, 'telegram');
      const d = await describe(env, draft, categories);
      if (d.needs === 'amount') {
        await dropDraft(env, id);
        return void (await send(d.message));
      }
      await send(d.message, d.needs === 'category' ? categoryKeyboard(id, openCategories(categories, draft)) : confirmKeyboard(id));
    } catch (e) {
      await send(e instanceof Error ? e.message : String(e));
    }
    return;
  }

  const q = u.callback_query;
  if (!q?.data?.startsWith('b:') || !q.message || String(q.message.chat.id) !== chat) return;
  const edit = (text: string, keyboard?: Keyboard) =>
    tg(token, 'editMessageText', {
      chat_id: chat,
      message_id: q.message!.message_id,
      text,
      reply_markup: { inline_keyboard: keyboard ?? [] },
    });
  const [, action, id, extra] = q.data.split(':');
  let note: string | undefined;
  try {
    if (action === 'ok') {
      const { entries, categories } = await commit(env, id);
      await edit(await savedMessage(env, entries, categories), [[{ text: t('server.budget.quick.tgUndo'), callback_data: `b:undo:${id}` }]]);
    } else if (action === 'no') {
      await dropDraft(env, id);
      await edit(t('server.budget.quick.cancelled'));
    } else if (action === 'c') {
      const d = await getDraft(env, id);
      if (!d || d.done) throw new Error(t('server.budget.quick.draftGone'));
      const categories = await loadCategories(env);
      assignCategory(d, findCategory(categories, extra).id, false);
      await saveDraft(env, d, id);
      // 还有没定类别的就接着问下一笔
      const next = await describe(env, d, categories);
      await edit(next.message, next.needs === 'category' ? categoryKeyboard(id, openCategories(categories, d)) : confirmKeyboard(id));
    } else if (action === 'undo') {
      // 按钮里是草稿 id；升级前发出的按钮里是那一笔的 id
      if (!(await undoDraft(env, id))) {
        const e = await getEntry(env, id);
        if (e && e.source === 'telegram') await deleteEntry(env, id);
      }
      await edit(t('server.budget.quick.undone'));
    }
  } catch (e) {
    note = e instanceof Error ? e.message : String(e);
  }
  // 按钮要应答，否则客户端一直转圈；出错时把原因弹出来
  await tg(token, 'answerCallbackQuery', { callback_query_id: q.id, ...(note ? { text: note.slice(0, 190), show_alert: true } : {}) }).catch(() => {});
}

/** 拉一轮更新（长轮询最多等 timeout 秒）。返回处理的条数；没开 Telegram 记账时返回 undefined */
export async function pollTelegramOnce(env: Env, opts: { timeout?: number; signal?: AbortSignal } = {}): Promise<number | undefined> {
  return withLocaleScope(async () => {
    const settings = await getSettings(env);
    applyLocale(settingsLocale(settings));
    const channel = await telegramChannel(env);
    if (!channel) return undefined;
    const { offset } = await telegramStatus(env);
    let updates: TgUpdate[];
    try {
      updates = (await tg(
        channel.config.token,
        'getUpdates',
        { offset, timeout: opts.timeout ?? 50, allowed_updates: ['message', 'callback_query'] },
        opts.signal,
      )) as TgUpdate[];
    } catch (e) {
      if (opts.signal?.aborted) return 0;
      await setStatus(env, { ok: false, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
    for (const u of updates) {
      // 先记下进度再处理：一条消息处理失败不会被反复重放
      await setStatus(env, { offset: u.update_id + 1, ok: true, error: undefined });
      await handleTelegramUpdate(env, channel, u).catch((e) => console.error('[budget telegram]', e instanceof Error ? e.message : e));
    }
    if (!updates.length) await setStatus(env, { ok: true, error: undefined });
    return updates.length;
  });
}

/** Docker / Node 部署的后台轮询：没开时每 30 秒看一次设置；出错后等一分钟再试 */
export function startTelegramPoller(env: Env, log: (...a: unknown[]) => void = console.log): () => void {
  const ctl = new AbortController();
  const sleep = (ms: number) =>
    new Promise<void>((r) => {
      const timer = setTimeout(r, ms);
      ctl.signal.addEventListener('abort', () => (clearTimeout(timer), r()), { once: true });
    });
  void (async () => {
    while (!ctl.signal.aborted) {
      try {
        const n = await pollTelegramOnce(env, { signal: ctl.signal });
        if (n === undefined) await sleep(30_000);
      } catch (e) {
        log('budget telegram:', e instanceof Error ? e.message : e);
        await sleep(60_000);
      }
    }
  })();
  return () => ctl.abort();
}

// ---- 登录后的管理接口：记账令牌与 Telegram 状态 ----

export async function quickAdminApi(req: Request, env: Env, path: string): Promise<Response | undefined> {
  const method = req.method;
  if (path === '/api/budget/tokens' && method === 'GET') return json(await listQuickTokens(env));
  if (path === '/api/budget/tokens' && method === 'POST') {
    const b = await readJson<{ name?: unknown }>(req);
    return json(await createQuickToken(env, typeof b.name === 'string' ? b.name : ''), 201);
  }
  const tm = path.match(/^\/api\/budget\/tokens\/([\w-]+)$/);
  if (tm && method === 'DELETE') return (await revokeQuickToken(env, tm[1]), json({ ok: true }));
  if (path === '/api/budget/telegram' && method === 'GET') {
    // Telegram 记账靠后台长轮询，只有 Docker / Node 部署在跑
    return json({ supported: (env.RUNTIME ?? 'cloudflare') !== 'cloudflare', status: await telegramStatus(env) });
  }
  if (path === '/api/budget/telegram/test' && method === 'POST') {
    const channel = await telegramChannel(env);
    if (!channel) throw new HttpError(409, t('server.budget.quick.tgOff'));
    await tg(channel.config.token, 'sendMessage', { chat_id: String(channel.config.chatId), text: t('server.budget.quick.tgHelp') });
    return json({ ok: true });
  }
  return undefined;
}
