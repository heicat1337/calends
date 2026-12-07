// 日常预算（信封预算）：每个类别每月放进一笔额度，花费从里面扣，没花完的留在信封里累计；
// 超支的部分同样从累计结余里扣，结余可以是负数；攒下的钱用「转出」拿走（小荷包、投资等）。
// 这里只放纯计算，浏览器、Worker、提醒和 AI 工具共用；存储在 worker/budget.ts。
// 金额都是类别自己的币种，不做汇率折算：不同币种的类别分开合计，不会因为缺汇率把某一类当成 0。
import { currencyDecimals } from './format.ts';
import { validDay } from './billing.ts';

/** 额度历史的一项：自该月起每月放进这么多 */
export interface BudgetAmount {
  /** YYYY-MM */
  from: string;
  amount: number;
}

export interface BudgetCategory {
  id: string;
  name: string;
  /** ISO 货币代码；类别下有流水后不能再改 */
  currency: string;
  /** 按月份升序；第一项的月份就是开始月份 */
  amounts: BudgetAmount[];
  /** 最后一个放额度的月份（含）；之后不再放，已有结余和流水照旧保留 */
  endMonth?: string;
  icon: string;
  sort: number;
  /** 一句话记账时认这个类别的词，逗号或空格分隔（如「午饭, 外卖, 奶茶」） */
  keywords?: string;
  /** 固定支出：每月几号自动记一笔（如房租） */
  fixed?: BudgetFixed;
}

export interface BudgetFixed {
  /** 每月记的金额（类别币种） */
  amount: number;
  /** 每月几号；那个月没有这一天（如 31 号）就记在月底 */
  day: number;
  note: string;
  /** 从哪个月开始记（YYYY-MM） */
  since: string;
  /** 已经记过的最后一个月；之后的月份到日子才记，删掉的那笔不会被补回来 */
  through?: string;
}

export type BudgetSource = 'web' | 'assistant' | 'mcp' | 'api' | 'telegram' | 'auto';

export interface BudgetEntry {
  id: string;
  categoryId: string;
  /** YYYY-MM-DD */
  date: string;
  /** 类别币种；退款为负 */
  amount: number;
  note: string;
  source: BudgetSource;
}

export interface BudgetTransfer {
  id: string;
  categoryId: string;
  date: string;
  /** 从信封里转出的金额（类别币种）；转回为负 */
  amount: number;
  /** 去向：小荷包、基金、买币…… */
  dest: string;
  note: string;
}

export interface BudgetSettings {
  /** 每月 1 日推送上月预算结余，默认开 */
  monthlyDigest: boolean;
  /** Telegram 记账：用哪个 Telegram 通知渠道的机器人收消息 */
  telegram?: { channelId: string; enabled: boolean };
  /** 一句话记账先用 AI 解析（配置了 AI 助手时）；缺省开 */
  aiParse?: boolean;
  /** 某类别本月花超了就马上提醒；缺省开 */
  overspendAlert?: boolean;
}
export const DEFAULT_BUDGET_SETTINGS: BudgetSettings = { monthlyDigest: true };

/** 某类别某月的流水合计（Worker 用 SQL 按月汇总，浏览器不必拿到全部历史流水） */
export interface BudgetFlow {
  categoryId: string;
  /** YYYY-MM */
  month: string;
  spent: number;
  transferred: number;
}

export interface CategorySummary {
  category: BudgetCategory;
  month: string;
  /** 本月放进的额度 */
  allotted: number;
  spent: number;
  transferred: number;
  /** 本月额度减本月花费：只看这个月，不含之前的结余 */
  monthLeft: number;
  /** 上月底的累计结余 */
  carryIn: number;
  /** 本月底的累计结余 = 上月底 + 本月额度 − 本月花费 − 本月转出 */
  balance: number;
  /** 这个月还在放额度（已开始、未结束） */
  active: boolean;
}

export interface CurrencyTotal {
  currency: string;
  allotted: number;
  spent: number;
  transferred: number;
  monthLeft: number;
  balance: number;
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const validMonth = (m: unknown): m is string => typeof m === 'string' && MONTH.test(m);
export const validCurrency = (c: unknown): c is string => typeof c === 'string' && /^[A-Z]{3}$/.test(c);
export { validDay };

export const monthOf = (day: string) => day.slice(0, 7);

/** 月份加减：addMonth('2026-12', 1) = '2027-01' */
export function addMonth(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const i = y * 12 + (m - 1) + n;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
}

/** 从 from 到 to（都含）一共几个月；to 在 from 之前时为 0 */
export function monthSpan(from: string, to: string): number {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  return Math.max(0, (ty - fy) * 12 + (tm - fm) + 1);
}

/** 按币种精度取整，避免小数累加出 0.30000000000000004 */
export function roundTo(n: number, ccy: string): number {
  const f = 10 ** currencyDecimals(ccy);
  return Math.round(n * f) / f;
}

/** 金额在该币种下是否合法：有限数、不超过币种小数位 */
export function validAmount(n: unknown, ccy: string): n is number {
  return typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 1e12 && roundTo(n, ccy) === n;
}

export const startMonth = (c: BudgetCategory) => c.amounts[0]?.from;

/** 额度历史是否合法：至少一项、月份合法且严格递增、金额非负 */
export function validAmounts(amounts: unknown, ccy: string): amounts is BudgetAmount[] {
  if (!Array.isArray(amounts) || amounts.length === 0 || amounts.length > 600) return false;
  return amounts.every(
    (a, i) =>
      a &&
      typeof a === 'object' &&
      validMonth(a.from) &&
      validAmount(a.amount, ccy) &&
      a.amount >= 0 &&
      (i === 0 || (amounts[i - 1] as BudgetAmount).from < a.from),
  );
}

/** 把「自某月起每月 X」并入额度历史：同月覆盖，其余按月份排好；和前一项金额相同的项并掉，改名时重存原额度不会多出一条 */
export function setAmountFrom(amounts: BudgetAmount[], from: string, amount: number): BudgetAmount[] {
  const sorted = [...amounts.filter((a) => a.from !== from), { from, amount }].sort((a, b) => a.from.localeCompare(b.from));
  return sorted.filter((a, i) => i === 0 || a.amount !== sorted[i - 1].amount);
}

/** 某月放进的额度：开始前、结束后为 0，其余取该月当时生效的那一项 */
export function allotment(c: BudgetCategory, month: string): number {
  if (c.endMonth && month > c.endMonth) return 0;
  let v = 0;
  for (const a of c.amounts) {
    if (a.from > month) break;
    v = a.amount;
  }
  return v;
}

/** 开始月份到 month（含）一共放进的额度 */
export function allottedThrough(c: BudgetCategory, month: string): number {
  const start = startMonth(c);
  if (!start || month < start) return 0;
  const last = c.endMonth && c.endMonth < month ? c.endMonth : month;
  let sum = 0;
  for (let i = 0; i < c.amounts.length; i++) {
    const a = c.amounts[i];
    if (a.from > last) break;
    const until = i + 1 < c.amounts.length && c.amounts[i + 1].from <= last ? addMonth(c.amounts[i + 1].from, -1) : last;
    sum += a.amount * monthSpan(a.from, until);
  }
  return roundTo(sum, c.currency);
}

/** 原始流水按类别、月份汇总成 BudgetFlow（测试、备份校验用；Worker 读库时用 SQL 做同样的事） */
export function aggregate(
  entries: Array<Pick<BudgetEntry, 'categoryId' | 'date' | 'amount'>>,
  transfers: Array<Pick<BudgetTransfer, 'categoryId' | 'date' | 'amount'>>,
): BudgetFlow[] {
  const map = new Map<string, BudgetFlow>();
  const at = (categoryId: string, date: string) => {
    const key = `${categoryId}\n${monthOf(date)}`;
    let f = map.get(key);
    if (!f) map.set(key, (f = { categoryId, month: monthOf(date), spent: 0, transferred: 0 }));
    return f;
  };
  for (const e of entries) at(e.categoryId, e.date).spent += e.amount;
  for (const x of transfers) at(x.categoryId, x.date).transferred += x.amount;
  return [...map.values()];
}

/** 一个类别在 month 这个月的情况。早于开始月份的流水也算进结余（先花后建预算时结余为负，不会被丢掉） */
export function summarizeCategory(c: BudgetCategory, flows: BudgetFlow[], month: string): CategorySummary {
  const ccy = c.currency;
  let before = 0;
  let spent = 0;
  let transferred = 0;
  for (const f of flows) {
    if (f.categoryId !== c.id || f.month > month) continue;
    if (f.month === month) {
      spent += f.spent;
      transferred += f.transferred;
    } else before += f.spent + f.transferred;
  }
  const allotted = allotment(c, month);
  const carryIn = roundTo(allottedThrough(c, addMonth(month, -1)) - before, ccy);
  spent = roundTo(spent, ccy);
  transferred = roundTo(transferred, ccy);
  const start = startMonth(c);
  return {
    category: c,
    month,
    allotted,
    spent,
    transferred,
    monthLeft: roundTo(allotted - spent, ccy),
    carryIn,
    balance: roundTo(carryIn + allotted - spent - transferred, ccy),
    active: !!start && start <= month && (!c.endMonth || month <= c.endMonth),
  };
}

export function sortCategories(cs: BudgetCategory[]): BudgetCategory[] {
  return [...cs].sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
}

/** 全部类别在 month 的情况，加上按币种分开的合计 */
export function summarizeBudget(categories: BudgetCategory[], flows: BudgetFlow[], month: string): { rows: CategorySummary[]; totals: CurrencyTotal[] } {
  const rows = sortCategories(categories).map((c) => summarizeCategory(c, flows, month));
  const totals = new Map<string, CurrencyTotal>();
  for (const r of rows) {
    const ccy = r.category.currency;
    let x = totals.get(ccy);
    if (!x) totals.set(ccy, (x = { currency: ccy, allotted: 0, spent: 0, transferred: 0, monthLeft: 0, balance: 0 }));
    x.allotted = roundTo(x.allotted + r.allotted, ccy);
    x.spent = roundTo(x.spent + r.spent, ccy);
    x.transferred = roundTo(x.transferred + r.transferred, ccy);
    x.monthLeft = roundTo(x.monthLeft + r.monthLeft, ccy);
    x.balance = roundTo(x.balance + r.balance, ccy);
  }
  return { rows, totals: [...totals.values()] };
}

/** 按 id 或名称找类别：先精确（不分大小写），再唯一的包含匹配；找不到或不唯一返回候选供报错 */
export function matchCategory(categories: BudgetCategory[], ref: string): { found?: BudgetCategory; candidates: BudgetCategory[] } {
  const q = ref.trim();
  const byId = categories.find((c) => c.id === q);
  if (byId) return { found: byId, candidates: [byId] };
  const k = q.toLowerCase();
  if (!k) return { candidates: [] };
  const exact = categories.filter((c) => c.name.toLowerCase() === k);
  if (exact.length === 1) return { found: exact[0], candidates: exact };
  const fuzzy = exact.length ? exact : categories.filter((c) => c.name.toLowerCase().includes(k) || k.includes(c.name.toLowerCase()));
  return fuzzy.length === 1 ? { found: fuzzy[0], candidates: fuzzy } : { candidates: fuzzy };
}

/** 某月的第 day 天；那个月没有这一天就取月底 */
export function dayInMonth(month: string, day: number): string {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(Math.min(day, last)).padStart(2, '0')}`;
}

export function validFixed(f: unknown, ccy: string): f is BudgetFixed {
  const x = f as BudgetFixed;
  return (
    !!x &&
    typeof x === 'object' &&
    validAmount(x.amount, ccy) &&
    x.amount > 0 &&
    Number.isInteger(x.day) &&
    x.day >= 1 &&
    x.day <= 31 &&
    typeof x.note === 'string' &&
    validMonth(x.since) &&
    (x.through === undefined || validMonth(x.through))
  );
}

/** 到今天为止该自动记、还没记的那几个月（含日期）。类别停用后的月份不记 */
export function fixedDue(c: BudgetCategory, today: string): Array<{ month: string; date: string }> {
  const f = c.fixed;
  if (!f) return [];
  const out: Array<{ month: string; date: string }> = [];
  const current = monthOf(today);
  for (let m = f.through ? addMonth(f.through, 1) : f.since; m <= current; m = addMonth(m, 1)) {
    if (c.endMonth && m > c.endMonth) break;
    const date = dayInMonth(m, f.day);
    if (date > today) break;
    out.push({ month: m, date });
  }
  return out;
}
