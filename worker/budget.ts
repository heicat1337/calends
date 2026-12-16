// 日常预算的存储、接口、备份与月度提醒。计算规则在 shared/budget.ts。
// 数据只在登录后可读写，不进公开页；随 JSON 备份导出和恢复；AI 助手与 MCP 经 worker/ai/budget-tools.ts 读写。
import {
  addMonth,
  DEFAULT_BUDGET_SETTINGS,
  matchCategory,
  monthOf,
  setAmountFrom,
  sortCategories,
  summarizeBudget,
  validAmount,
  validAmounts,
  validCurrency,
  validDay,
  validMonth,
  validFixed,
  fixedDue,
  summarizeCategory,
  type BudgetAmount,
  type BudgetFixed,
  type BudgetCategory,
  type BudgetEntry,
  type BudgetFlow,
  type BudgetSettings,
  type BudgetSource,
  type BudgetTransfer,
} from '../shared/budget.ts';
import { todayIn, uid } from '../shared/billing.ts';
import { money, monthLabel } from '../shared/format.ts';
import { t } from '../shared/i18n.ts';
import type { Env } from './env.ts';
import { HttpError, readJson } from './http.ts';
import type { Digest } from './notify.ts';
import { getKv, getSettings, putKv } from './store.ts';

const json = (data: unknown, status = 200) => Response.json(data, { status });
const SETTINGS_KEY = 'budget';
const SOURCES: BudgetSource[] = ['web', 'assistant', 'mcp', 'api', 'telegram', 'auto'];
const MAX_NOTE = 200;

interface CategoryRow {
  id: string;
  name: string;
  currency: string;
  amounts: string;
  end_month: string | null;
  icon: string;
  sort: number;
  keywords: string;
  fixed: string | null;
}
interface EntryRow {
  id: string;
  category_id: string;
  date: string;
  amount: number;
  note: string;
  source: string;
}
interface TransferRow {
  id: string;
  category_id: string;
  date: string;
  amount: number;
  dest: string;
  note: string;
}

const toCategory = (r: CategoryRow): BudgetCategory => ({
  id: r.id,
  name: r.name,
  currency: r.currency,
  amounts: JSON.parse(r.amounts) as BudgetAmount[],
  ...(r.end_month ? { endMonth: r.end_month } : {}),
  icon: r.icon,
  sort: r.sort,
  ...(r.keywords ? { keywords: r.keywords } : {}),
  ...(r.fixed ? { fixed: JSON.parse(r.fixed) as BudgetFixed } : {}),
});
const toEntry = (r: EntryRow): BudgetEntry => ({
  id: r.id,
  categoryId: r.category_id,
  date: r.date,
  amount: r.amount,
  note: r.note,
  source: (SOURCES as string[]).includes(r.source) ? (r.source as BudgetSource) : 'web',
});
const toTransfer = (r: TransferRow): BudgetTransfer => ({ id: r.id, categoryId: r.category_id, date: r.date, amount: r.amount, dest: r.dest, note: r.note });

export async function loadCategories(env: Env): Promise<BudgetCategory[]> {
  const rows = await env.DB.prepare('SELECT id, name, currency, amounts, end_month, icon, sort, keywords, fixed FROM budget_categories').all<CategoryRow>();
  return sortCategories(rows.results.map(toCategory));
}

/** 各类别各月的花费、转出合计 */
export async function loadFlows(env: Env): Promise<BudgetFlow[]> {
  const [spent, moved] = await Promise.all([
    env.DB.prepare('SELECT category_id, substr(date, 1, 7) AS month, SUM(amount) AS total FROM budget_entries GROUP BY category_id, month').all<{
      category_id: string;
      month: string;
      total: number;
    }>(),
    env.DB.prepare('SELECT category_id, substr(date, 1, 7) AS month, SUM(amount) AS total FROM budget_transfers GROUP BY category_id, month').all<{
      category_id: string;
      month: string;
      total: number;
    }>(),
  ]);
  const map = new Map<string, BudgetFlow>();
  const at = (categoryId: string, month: string) => {
    const key = `${categoryId}\n${month}`;
    let f = map.get(key);
    if (!f) map.set(key, (f = { categoryId, month, spent: 0, transferred: 0 }));
    return f;
  };
  for (const r of spent.results) at(r.category_id, r.month).spent = r.total;
  for (const r of moved.results) at(r.category_id, r.month).transferred = r.total;
  return [...map.values()];
}

export async function loadEntries(env: Env, month: string): Promise<BudgetEntry[]> {
  const rows = await env.DB.prepare(
    'SELECT id, category_id, date, amount, note, source FROM budget_entries WHERE date >= ?1 AND date <= ?2 ORDER BY date DESC, created_at DESC',
  )
    .bind(`${month}-01`, `${month}-31`)
    .all<EntryRow>();
  return rows.results.map(toEntry);
}

export async function loadTransfers(env: Env): Promise<BudgetTransfer[]> {
  const rows = await env.DB.prepare(
    'SELECT id, category_id, date, amount, dest, note FROM budget_transfers ORDER BY date DESC, created_at DESC',
  ).all<TransferRow>();
  return rows.results.map(toTransfer);
}

export async function getBudgetSettings(env: Env): Promise<BudgetSettings> {
  return { ...DEFAULT_BUDGET_SETTINGS, ...(await getKv<Partial<BudgetSettings>>(env, SETTINGS_KEY)) };
}

export interface BudgetView {
  month: string;
  categories: BudgetCategory[];
  flows: BudgetFlow[];
  entries: BudgetEntry[];
  transfers: BudgetTransfer[];
  settings: BudgetSettings;
  /** 账本时区的今天（YYYY-MM-DD） */
  today: string;
  /** 该月各类别与各币种合计，由 shared/budget.ts 计算；原生客户端直接显示，不必自己重算结余 */
  summary: ReturnType<typeof summarizeBudget>;
}

export async function loadBudget(env: Env, month: string): Promise<BudgetView> {
  const [categories, flows, entries, transfers, settings, today] = await Promise.all([
    loadCategories(env),
    loadFlows(env),
    loadEntries(env, month),
    loadTransfers(env),
    getBudgetSettings(env),
    todayOf(env),
  ]);
  return { month, categories, flows, entries, transfers, settings, today, summary: summarizeBudget(categories, flows, month) };
}

// ---- 校验 ----

const bad = (key: string, p?: Parameters<typeof t>[1]) => new HttpError(400, t(`server.budget.${key}`, p));
const text = (v: unknown, max = MAX_NOTE) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function findCategory(categories: BudgetCategory[], ref: unknown): BudgetCategory {
  const q = String(ref ?? '').trim();
  if (!q) throw bad('needCategory');
  const { found, candidates } = matchCategory(categories, q);
  if (found) return found;
  if (!candidates.length) throw new HttpError(404, t('server.budget.noCategory', { q, list: categories.map((c) => c.name).join(', ') || '—' }));
  throw bad('ambiguousCategory', { q, list: candidates.map((c) => c.name).join(', ') });
}

/** 金额：允许数字或数字字符串，按类别币种的小数位校验 */
function amountOf(v: unknown, ccy: string, opts: { positive?: boolean } = {}): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!validAmount(n, ccy) || n === 0 || (opts.positive && n < 0)) throw bad('badAmount', { currency: ccy });
  return n;
}

function dayOf(v: unknown, today: string): string {
  if (v == null || v === '') return today;
  if (typeof v !== 'string' || !validDay(v)) throw bad('badDate');
  return v;
}

export interface CategoryInput {
  name?: unknown;
  currency?: unknown;
  icon?: unknown;
  keywords?: unknown;
  /** 固定支出：{ amount, day, note }，null 表示取消 */
  fixed?: unknown;
  sort?: unknown;
  amounts?: unknown;
  /** 便捷写法：自 from（缺省本月）起每月 amount */
  amount?: unknown;
  from?: unknown;
  endMonth?: unknown;
}

/** 新建或修改类别。币种在有流水后不能改，免得历史金额被换了单位 */
export function categoryFrom(
  b: CategoryInput,
  prev: BudgetCategory | undefined,
  opts: { id: string; month: string; used: boolean; sort: number },
): BudgetCategory {
  const name = 'name' in b ? text(b.name, 40) : (prev?.name ?? '');
  if (!name) throw bad('needName');
  const currency = 'currency' in b && b.currency != null ? String(b.currency).trim().toUpperCase() : prev?.currency;
  if (!validCurrency(currency)) throw bad('badCurrency');
  if (prev && currency !== prev.currency && opts.used) throw new HttpError(409, t('server.budget.currencyLocked'));
  let amounts: BudgetAmount[] | undefined = prev?.amounts;
  if (b.amounts !== undefined) {
    if (!validAmounts(b.amounts, currency)) throw bad('badAmounts');
    amounts = (b.amounts as BudgetAmount[]).map((a) => ({ from: a.from, amount: a.amount }));
  }
  if (b.amount !== undefined) {
    const n = typeof b.amount === 'string' ? Number(b.amount) : b.amount;
    if (!validAmount(n, currency) || n < 0) throw bad('badAmount', { currency });
    const from = b.from == null || b.from === '' ? opts.month : b.from;
    if (!validMonth(from)) throw bad('badMonth');
    amounts = setAmountFrom(amounts ?? [], from, n);
  }
  if (!amounts?.length) throw bad('needAmount');
  let endMonth = prev?.endMonth;
  if ('endMonth' in b) {
    if (b.endMonth == null || b.endMonth === '') endMonth = undefined;
    else if (!validMonth(b.endMonth)) throw bad('badMonth');
    else endMonth = b.endMonth;
  }
  if (endMonth && endMonth < amounts[0].from) throw bad('endBeforeStart');
  const keywords = 'keywords' in b ? text(b.keywords, 200) : (prev?.keywords ?? '');
  let fixed = prev?.fixed;
  if ('fixed' in b) {
    if (b.fixed == null) fixed = undefined;
    else {
      const f = b.fixed as Record<string, unknown>;
      const amount = typeof f.amount === 'string' ? Number(f.amount) : f.amount;
      const day = typeof f.day === 'string' ? Number(f.day) : f.day;
      // 新开的从本月起记；改金额、日子时保留起始月和已记到的月份，不重记、不补记
      const next = {
        amount,
        day,
        note: text(f.note, MAX_NOTE),
        since: prev?.fixed?.since ?? opts.month,
        ...(prev?.fixed?.through ? { through: prev.fixed.through } : {}),
      };
      if (!validFixed(next, currency)) throw bad('badFixed', { currency });
      fixed = next as BudgetFixed;
    }
  }
  const sort = typeof b.sort === 'number' && Number.isInteger(b.sort) ? b.sort : (prev?.sort ?? opts.sort);
  return {
    id: opts.id,
    name,
    currency,
    amounts,
    ...(endMonth ? { endMonth } : {}),
    icon: 'icon' in b ? text(b.icon, 16) : (prev?.icon ?? ''),
    sort,
    ...(keywords ? { keywords } : {}),
    ...(fixed ? { fixed } : {}),
  };
}

export interface EntryInput {
  category?: unknown;
  amount?: unknown;
  date?: unknown;
  note?: unknown;
}

export function entryFrom(
  b: EntryInput,
  categories: BudgetCategory[],
  opts: { id: string; today: string; source: BudgetSource; prev?: BudgetEntry },
): BudgetEntry {
  const p = opts.prev;
  const cat = b.category != null && b.category !== '' ? findCategory(categories, b.category) : categories.find((c) => c.id === p?.categoryId);
  if (!cat) throw bad('needCategory');
  return {
    id: opts.id,
    categoryId: cat.id,
    date: b.date !== undefined ? dayOf(b.date, opts.today) : (p?.date ?? opts.today),
    amount: b.amount !== undefined || !p ? amountOf(b.amount, cat.currency) : p.amount,
    note: b.note !== undefined ? text(b.note) : (p?.note ?? ''),
    source: p?.source ?? opts.source,
  };
}

export interface TransferInput extends EntryInput {
  dest?: unknown;
}

export function transferFrom(b: TransferInput, categories: BudgetCategory[], opts: { id: string; today: string; prev?: BudgetTransfer }): BudgetTransfer {
  const p = opts.prev;
  const cat = b.category != null && b.category !== '' ? findCategory(categories, b.category) : categories.find((c) => c.id === p?.categoryId);
  if (!cat) throw bad('needCategory');
  return {
    id: opts.id,
    categoryId: cat.id,
    date: b.date !== undefined ? dayOf(b.date, opts.today) : (p?.date ?? opts.today),
    amount: b.amount !== undefined || !p ? amountOf(b.amount, cat.currency) : p.amount,
    dest: b.dest !== undefined ? text(b.dest, 60) : (p?.dest ?? ''),
    note: b.note !== undefined ? text(b.note) : (p?.note ?? ''),
  };
}

// ---- 写入 ----

const categoryStmt = (env: Env, c: BudgetCategory) =>
  env.DB.prepare(
    `INSERT INTO budget_categories (id, name, currency, amounts, end_month, icon, sort, keywords, fixed) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, currency = excluded.currency, amounts = excluded.amounts, end_month = excluded.end_month, icon = excluded.icon, sort = excluded.sort, keywords = excluded.keywords, fixed = excluded.fixed`,
  ).bind(c.id, c.name, c.currency, JSON.stringify(c.amounts), c.endMonth ?? null, c.icon, c.sort, c.keywords ?? '', c.fixed ? JSON.stringify(c.fixed) : null);
const entryStmt = (env: Env, e: BudgetEntry) =>
  env.DB.prepare(
    `INSERT INTO budget_entries (id, category_id, date, amount, note, source) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(id) DO UPDATE SET category_id = excluded.category_id, date = excluded.date, amount = excluded.amount, note = excluded.note`,
  ).bind(e.id, e.categoryId, e.date, e.amount, e.note, e.source);
const transferStmt = (env: Env, x: BudgetTransfer) =>
  env.DB.prepare(
    `INSERT INTO budget_transfers (id, category_id, date, amount, dest, note) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(id) DO UPDATE SET category_id = excluded.category_id, date = excluded.date, amount = excluded.amount, dest = excluded.dest, note = excluded.note`,
  ).bind(x.id, x.categoryId, x.date, x.amount, x.dest, x.note);

export const saveCategory = (env: Env, c: BudgetCategory) => categoryStmt(env, c).run();
export const saveEntry = (env: Env, e: BudgetEntry) => entryStmt(env, e).run();
/** 几笔一起写入（一个事务）：一条消息里的几笔要么都记下，要么都不记 */
export const saveEntries = (env: Env, es: BudgetEntry[]) => env.DB.batch(es.map((e) => entryStmt(env, e)));
export const saveTransfer = (env: Env, x: BudgetTransfer) => transferStmt(env, x).run();

export async function getEntry(env: Env, id: string): Promise<BudgetEntry | undefined> {
  const r = await env.DB.prepare('SELECT id, category_id, date, amount, note, source FROM budget_entries WHERE id = ?1').bind(id).first<EntryRow>();
  return r ? toEntry(r) : undefined;
}
export async function getTransfer(env: Env, id: string): Promise<BudgetTransfer | undefined> {
  const r = await env.DB.prepare('SELECT id, category_id, date, amount, dest, note FROM budget_transfers WHERE id = ?1').bind(id).first<TransferRow>();
  return r ? toTransfer(r) : undefined;
}
export async function deleteEntry(env: Env, id: string): Promise<boolean> {
  return !!(await env.DB.prepare('DELETE FROM budget_entries WHERE id = ?1').bind(id).run()).meta.changes;
}
export async function deleteTransfer(env: Env, id: string): Promise<boolean> {
  return !!(await env.DB.prepare('DELETE FROM budget_transfers WHERE id = ?1').bind(id).run()).meta.changes;
}

/** 类别下有没有花费或转出 */
async function categoryUsed(env: Env, id: string): Promise<boolean> {
  const r = await env.DB.prepare(
    'SELECT (SELECT COUNT(*) FROM budget_entries WHERE category_id = ?1) + (SELECT COUNT(*) FROM budget_transfers WHERE category_id = ?1) AS n',
  )
    .bind(id)
    .first<{ n: number }>();
  return (r?.n ?? 0) > 0;
}

/** 本地时区的今天：预算按日记账，时区沿用账本设置 */
export async function todayOf(env: Env): Promise<string> {
  return todayIn((await getSettings(env)).timezone);
}

// ---- 接口 ----

export async function budgetApi(req: Request, env: Env, path: string): Promise<Response | undefined> {
  const method = req.method;
  if (path === '/api/budget' && method === 'GET') {
    const q = new URL(req.url).searchParams.get('month');
    const month = validMonth(q) ? q : monthOf(await todayOf(env));
    return json(await loadBudget(env, month));
  }

  if (path === '/api/budget/settings' && method === 'PUT') {
    const b = await readJson<Partial<BudgetSettings>>(req);
    const next: BudgetSettings = { ...(await getBudgetSettings(env)) };
    if (typeof b.monthlyDigest === 'boolean') next.monthlyDigest = b.monthlyDigest;
    if (typeof b.aiParse === 'boolean') next.aiParse = b.aiParse;
    if (typeof b.overspendAlert === 'boolean') next.overspendAlert = b.overspendAlert;
    if (b.telegram === null) delete next.telegram;
    else if (b.telegram && typeof b.telegram.channelId === 'string' && typeof b.telegram.enabled === 'boolean')
      next.telegram = { channelId: b.telegram.channelId.slice(0, 40), enabled: b.telegram.enabled };
    await putKv(env, SETTINGS_KEY, next);
    return json(next);
  }

  if (path === '/api/budget/categories' && method === 'POST') {
    const b = await readJson<CategoryInput>(req);
    const cats = await loadCategories(env);
    const month = monthOf(await todayOf(env));
    const c = categoryFrom(b, undefined, { id: uid(), month, used: false, sort: cats.reduce((n, x) => Math.max(n, x.sort + 1), 0) });
    await saveCategory(env, c);
    // 设了固定支出且今天已过那一天：马上记上本月这笔
    if (c.fixed) await runFixed(env);
    return json(c, 201);
  }
  const cm = path.match(/^\/api\/budget\/categories\/([\w-]+)$/);
  if (cm) {
    const prev = (await loadCategories(env)).find((c) => c.id === cm[1]);
    if (!prev) throw new HttpError(404, t('server.budget.noCategoryId'));
    if (method === 'PATCH') {
      const b = await readJson<CategoryInput>(req);
      const c = categoryFrom(b, prev, { id: prev.id, month: monthOf(await todayOf(env)), used: await categoryUsed(env, prev.id), sort: prev.sort });
      await saveCategory(env, c);
      if (c.fixed) await runFixed(env);
      return json(c);
    }
    if (method === 'DELETE') {
      // 有流水的类别不能删：删了历史花费和结余就没了。要停用就设结束月份
      if (await categoryUsed(env, prev.id)) throw new HttpError(409, t('server.budget.categoryInUse'));
      await env.DB.prepare('DELETE FROM budget_categories WHERE id = ?1').bind(prev.id).run();
      return json({ ok: true });
    }
  }

  if (path === '/api/budget/entries' && method === 'POST') {
    const b = await readJson<EntryInput>(req);
    const e = entryFrom(b, await loadCategories(env), { id: uid(), today: await todayOf(env), source: 'web' });
    await saveEntry(env, e);
    await checkOverspend(env, [e]);
    return json(e, 201);
  }
  const em = path.match(/^\/api\/budget\/entries\/([\w-]+)$/);
  if (em) {
    const prev = await getEntry(env, em[1]);
    if (!prev) throw new HttpError(404, t('server.budget.noEntry'));
    if (method === 'PATCH') {
      const e = entryFrom(await readJson<EntryInput>(req), await loadCategories(env), { id: prev.id, today: await todayOf(env), source: prev.source, prev });
      await saveEntry(env, e);
      await checkOverspend(env, [e]);
      return json(e);
    }
    if (method === 'DELETE') {
      await deleteEntry(env, prev.id);
      return json({ ok: true });
    }
  }

  if (path === '/api/budget/transfers' && method === 'POST') {
    const x = transferFrom(await readJson<TransferInput>(req), await loadCategories(env), { id: uid(), today: await todayOf(env) });
    await saveTransfer(env, x);
    return json(x, 201);
  }
  const tm = path.match(/^\/api\/budget\/transfers\/([\w-]+)$/);
  if (tm) {
    const prev = await getTransfer(env, tm[1]);
    if (!prev) throw new HttpError(404, t('server.budget.noTransfer'));
    if (method === 'PATCH') {
      const x = transferFrom(await readJson<TransferInput>(req), await loadCategories(env), { id: prev.id, today: await todayOf(env), prev });
      await saveTransfer(env, x);
      return json(x);
    }
    if (method === 'DELETE') {
      await deleteTransfer(env, prev.id);
      return json({ ok: true });
    }
  }
  return undefined;
}

// ---- 备份 ----

export interface BudgetBackup {
  categories: BudgetCategory[];
  entries: BudgetEntry[];
  transfers: BudgetTransfer[];
  settings: BudgetSettings;
}

export async function exportBudget(env: Env): Promise<BudgetBackup> {
  const [categories, entries, transfers, settings] = await Promise.all([
    loadCategories(env),
    env.DB.prepare('SELECT id, category_id, date, amount, note, source FROM budget_entries ORDER BY date, created_at').all<EntryRow>(),
    env.DB.prepare('SELECT id, category_id, date, amount, dest, note FROM budget_transfers ORDER BY date, created_at').all<TransferRow>(),
    getBudgetSettings(env),
  ]);
  return { categories, entries: entries.results.map(toEntry), transfers: transfers.results.map(toTransfer), settings };
}

/**
 * 读取备份里的预算部分。任何一条不合法就整份拒绝，而不是悄悄丢掉几笔：
 * 恢复是整体替换，少一笔历史花费就会让结余算错。
 */
export function parseBudgetBackup(raw: unknown): BudgetBackup {
  const b = raw as Partial<BudgetBackup>;
  const fail = () => new Error(t('server.budget.badBackup'));
  if (!b || typeof b !== 'object' || !Array.isArray(b.categories) || !Array.isArray(b.entries) || !Array.isArray(b.transfers)) throw fail();
  const ids = new Set<string>();
  const categories = b.categories.map((c) => {
    if (
      !c ||
      typeof c.id !== 'string' ||
      !c.id ||
      ids.has(c.id) ||
      typeof c.name !== 'string' ||
      !validCurrency(c.currency) ||
      !validAmounts(c.amounts, c.currency)
    )
      throw fail();
    if (c.endMonth != null && !validMonth(c.endMonth)) throw fail();
    if (c.fixed != null && !validFixed(c.fixed, c.currency)) throw fail();
    ids.add(c.id);
    return {
      id: c.id,
      name: c.name.slice(0, 40),
      currency: c.currency,
      amounts: c.amounts.map((a) => ({ from: a.from, amount: a.amount })),
      ...(c.endMonth ? { endMonth: c.endMonth } : {}),
      icon: typeof c.icon === 'string' ? c.icon.slice(0, 16) : '',
      ...(typeof c.keywords === 'string' && c.keywords ? { keywords: c.keywords.slice(0, 200) } : {}),
      ...(c.fixed ? { fixed: { ...c.fixed, note: c.fixed.note.slice(0, MAX_NOTE) } } : {}),
      sort: Number.isInteger(c.sort) ? c.sort : 0,
    };
  });
  const ccy = new Map(categories.map((c) => [c.id, c.currency]));
  const seen = new Set<string>();
  const row = <T extends { id: string; categoryId: string; date: string; amount: number }>(x: T) => {
    const cur = x && ccy.get(x.categoryId);
    if (!cur || typeof x.id !== 'string' || !x.id || seen.has(x.id) || !validDay(x.date) || !validAmount(x.amount, cur)) throw fail();
    seen.add(x.id);
  };
  const entries = b.entries.map((e) => {
    row(e);
    return {
      id: e.id,
      categoryId: e.categoryId,
      date: e.date,
      amount: e.amount,
      note: typeof e.note === 'string' ? e.note.slice(0, MAX_NOTE) : '',
      source: (SOURCES as string[]).includes(e.source) ? e.source : 'web',
    } satisfies BudgetEntry;
  });
  seen.clear();
  const transfers = b.transfers.map((x) => {
    row(x);
    return {
      id: x.id,
      categoryId: x.categoryId,
      date: x.date,
      amount: x.amount,
      dest: typeof x.dest === 'string' ? x.dest.slice(0, 60) : '',
      note: typeof x.note === 'string' ? x.note.slice(0, MAX_NOTE) : '',
    } satisfies BudgetTransfer;
  });
  const tg = b.settings?.telegram;
  const settings: BudgetSettings = {
    ...DEFAULT_BUDGET_SETTINGS,
    ...(typeof b.settings?.monthlyDigest === 'boolean' ? { monthlyDigest: b.settings.monthlyDigest } : {}),
    ...(tg && typeof tg.channelId === 'string' && typeof tg.enabled === 'boolean' ? { telegram: { channelId: tg.channelId, enabled: tg.enabled } } : {}),
    ...(typeof b.settings?.aiParse === 'boolean' ? { aiParse: b.settings.aiParse } : {}),
    ...(typeof b.settings?.overspendAlert === 'boolean' ? { overspendAlert: b.settings.overspendAlert } : {}),
  };
  return { categories, entries, transfers, settings };
}

/** 整体替换预算数据的语句，和账本恢复放进同一个事务 */
export function restoreBudgetStmts(env: Env, b: BudgetBackup): D1PreparedStatement[] {
  return [
    env.DB.prepare('DELETE FROM budget_entries'),
    env.DB.prepare('DELETE FROM budget_transfers'),
    env.DB.prepare('DELETE FROM budget_categories'),
    ...b.categories.map((c) => categoryStmt(env, c)),
    ...b.entries.map((e) => entryStmt(env, e)),
    ...b.transfers.map((x) => transferStmt(env, x)),
    env.DB.prepare(
      "INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).bind(SETTINGS_KEY, JSON.stringify(b.settings)),
  ];
}

// ---- 月度提醒 ----

/** 每月 1 日：上个月各类别花了多少、剩多少、累计结余多少。没有类别或关掉提醒时不发 */
export async function buildBudgetDigest(env: Env, today: string): Promise<Digest | undefined> {
  if (!today.endsWith('-01')) return undefined;
  const settings = await getBudgetSettings(env);
  if (!settings.monthlyDigest) return undefined;
  const categories = await loadCategories(env);
  if (!categories.length) return undefined;
  const month = addMonth(monthOf(today), -1);
  const { rows, totals } = summarizeBudget(categories, await loadFlows(env), month);
  const shown = rows.filter((r) => r.active || r.spent || r.transferred || r.balance);
  if (!shown.length) return undefined;
  const label = monthLabel(month, { long: true });
  const totalText = totals.map((x) => t('notify.budget.total', { spent: money(x.spent, x.currency), left: money(x.monthLeft, x.currency) })).join(' · ');
  return {
    key: `budget:${month}`,
    kind: 'monthly',
    subject: t('notify.budget.subject', { month: label }),
    intro: t('notify.budget.intro', { month: label, total: totalText }),
    date: today,
    stats: totals.map((x) => ({ label: t('notify.budget.balanceStat', { currency: x.currency }), value: money(x.balance, x.currency) })),
    sections: [
      {
        heading: t('notify.budget.heading'),
        rows: shown.map((r) => {
          const ccy = r.category.currency;
          return {
            title: [r.category.icon, r.category.name].filter(Boolean).join(' '),
            amount: money(r.balance, ccy),
            tone: r.monthLeft < 0 || r.balance < 0 ? ('warn' as const) : ('ok' as const),
            sub: t('notify.budget.row', { spent: money(r.spent, ccy), allotted: money(r.allotted, ccy), left: money(r.monthLeft, ccy) }),
            ...(r.transferred ? { note: t('notify.budget.moved', { amount: money(r.transferred, ccy) }) } : {}),
          };
        }),
      },
    ],
  };
}

// ---- 固定支出与超支提醒 ----

/**
 * 把到日子的固定支出记上（如每月 1 号的房租）。每个类别一个事务：记下这几笔并把「已记到的月份」往后挪，
 * 所以重复运行不会多记，用户删掉的那笔也不会被补回来。返回记下的笔数。
 */
export async function runFixed(env: Env, today?: string): Promise<BudgetEntry[]> {
  const day = today ?? (await todayOf(env));
  const created: BudgetEntry[] = [];
  for (const c of await loadCategories(env)) {
    const due = fixedDue(c, day);
    if (!due.length) continue;
    const entries = due.map((d): BudgetEntry => ({
      id: uid(),
      categoryId: c.id,
      date: d.date,
      amount: c.fixed!.amount,
      note: c.fixed!.note || c.name,
      source: 'auto',
    }));
    const next = { ...c, fixed: { ...c.fixed!, through: due[due.length - 1].month } };
    await env.DB.batch([...entries.map((e) => entryStmt(env, e)), categoryStmt(env, next)]);
    created.push(...entries);
  }
  if (created.length) await checkOverspend(env, created);
  return created;
}

/**
 * 记账之后看一眼：本月花超了的类别马上通过已开启的通知渠道提醒，每个类别每月只提醒一次（去重键 budget-over:类别:月份）。
 * 只看本月；补记以前月份的流水不提醒。提醒失败不影响记账。
 */
export async function checkOverspend(env: Env, entries: Array<Pick<BudgetEntry, 'categoryId' | 'date'>>): Promise<void> {
  try {
    const settings = await getBudgetSettings(env);
    if (settings.overspendAlert === false) return;
    const month = monthOf(await todayOf(env));
    const ids = new Set(entries.filter((e) => monthOf(e.date) === month).map((e) => e.categoryId));
    if (!ids.size) return;
    const [categories, flows] = await Promise.all([loadCategories(env), loadFlows(env)]);
    const { sendDigest } = await import('./notify.ts');
    const app = { settings: await getSettings(env) } as Parameters<typeof sendDigest>[1];
    for (const c of categories) {
      if (!ids.has(c.id)) continue;
      const s = summarizeCategory(c, flows, month);
      if (s.allotted <= 0 || s.monthLeft >= 0) continue;
      const p = {
        category: [c.icon, c.name].filter(Boolean).join(' '),
        spent: money(s.spent, c.currency),
        allotted: money(s.allotted, c.currency),
        over: money(-s.monthLeft, c.currency),
        balance: money(s.balance, c.currency),
      };
      await sendDigest(env, app, {
        key: `budget-over:${c.id}:${month}`,
        kind: 'daily',
        subject: t('notify.budget.overSubject', p),
        intro: t('notify.budget.overIntro', p),
        sections: [],
      });
    }
  } catch (e) {
    console.error('[budget overspend]', e instanceof Error ? e.message : e);
  }
}
