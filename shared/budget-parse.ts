// 一句话记账的规则解析：「午饭 35」「昨天 打车 28」「退款 20 玩具」。不调 AI，结果交给用户确认后才写入。
// 类别依次按：消息里写了类别名 → 类别关键词 → 以前记过同样备注的类别 → 只有一个类别时就用它。
import { addDays, validDay } from './billing.ts';
import type { BudgetCategory } from './budget.ts';

export type CategoryVia = 'name' | 'keyword' | 'history' | 'only' | 'ai';

export interface QuickParse {
  /** 解析出的金额，已带符号（退款为负）；没找到数字时为 undefined */
  amount?: number;
  date: string;
  note: string;
  categoryId?: string;
  via?: CategoryVia;
}

/** 最近的流水（新的在前），用来按备注猜类别 */
export interface NoteHint {
  note: string;
  categoryId: string;
}

const FULL_WIDTH = /[０-９．－，]/g;
const half = (s: string) => s.replace(FULL_WIDTH, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

/** 关键词：逗号、顿号、空格分隔 */
export const keywordList = (s: string | undefined) =>
  (s ?? '')
    .split(/[,，、\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);

const norm = (s: string) => s.trim().toLowerCase();

/** 相对日期词：今天、昨天、前天、大前天，以及英文的 today / yesterday */
const DAY_WORDS: Array<[RegExp, number]> = [
  [/大前天/, -3],
  [/前天/, -2],
  [/昨天|昨日|\byesterday\b/i, -1],
  [/今天|今日|\btoday\b/i, 0],
];
/** 「7号」「8日」「12月7日」：只写几号时是本月，算出来在今天之后就是上个月；写了月份、在今天之后就是去年 */
const ABS_DAY = /(?:(\d{1,2})\s*月\s*)?(\d{1,2})\s*[号日]/g;

function absoluteDay(m: RegExpMatchArray, today: string): string | undefined {
  const [y, mo] = today.split('-').map(Number);
  const day = Number(m[2]);
  const month = m[1] ? Number(m[1]) : mo;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const make = (yy: number, mm: number) => {
    const d = `${yy}-${String(mm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return validDay(d) ? d : undefined;
  };
  let d = make(y, month);
  if (d && d > today) d = m[1] ? make(y - 1, month) : month === 1 ? make(y - 1, 12) : make(y, month - 1);
  return d;
}

/** 取出一段文字里的日期词，返回去掉它们之后的文字和日期（没有日期词时 date 不变） */
export function takeDates(text: string, today: string, date: string): { rest: string; date: string } {
  let rest = text;
  for (const [re, offset] of DAY_WORDS) {
    if (re.test(rest)) {
      date = addDays(today, offset);
      rest = rest.replace(re, ' ');
    }
  }
  rest = rest.replace(ABS_DAY, (...m) => {
    const d = absoluteDay(m as unknown as RegExpMatchArray, today);
    if (!d) return m[0];
    date = d;
    return ' ';
  });
  return { rest, date };
}

const REFUND = /退款|退钱|退了|\brefund(ed)?\b/i;
// 金额：可带货币符号或「元、块、rmb」，允许千分位和小数
const AMOUNT = /([-+]?)(?:[¥￥$€£]\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(?:元|块钱?|rmb|cny|usd)?/gi;

export function parseQuick(text: string, categories: BudgetCategory[], hints: NoteHint[], today: string): QuickParse {
  const taken = takeDates(half(text).trim(), today, today);
  let rest = taken.rest;
  const date = taken.date;
  const refund = REFUND.test(rest);
  if (refund) rest = rest.replace(REFUND, ' ');

  // 金额取带货币标记的那个，没有就取最后一个数字（「3 杯奶茶 18」是 18）
  const found = [...rest.matchAll(AMOUNT)].filter((m) => m[2]);
  const marked = found.filter((m) => /[¥￥$€£]|元|块|rmb|cny|usd/i.test(m[0]));
  const pick = marked.at(-1) ?? found.at(-1);
  let amount: number | undefined;
  if (pick) {
    const n = Number(`${pick[2].replace(/,/g, '')}${pick[3] ? `.${pick[3]}` : ''}`);
    amount = (pick[1] === '-') !== refund ? -n : n;
    rest = rest.slice(0, pick.index) + ' ' + rest.slice(pick.index! + pick[0].length);
  }

  // 孤立的 + - 号（「午饭 - 35」）不进备注
  let note = rest
    .replace(/[\s,，。.!！:：;；/]+/g, ' ')
    .replace(/(^|\s)[-+](?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let categoryId: string | undefined;
  let via: CategoryVia | undefined;
  // 1. 写了类别名：取最长的那个，并从备注里去掉
  const named = categories.filter((c) => c.name && norm(note).includes(norm(c.name))).sort((a, b) => b.name.length - a.name.length)[0];
  if (named) {
    categoryId = named.id;
    via = 'name';
    note = note
      .replace(new RegExp(named.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  // 2. 关键词：最长的关键词优先，免得「奶茶」被「茶」抢走
  if (!categoryId) {
    let best: { id: string; len: number } | undefined;
    for (const c of categories)
      for (const k of keywordList(c.keywords)) if (norm(note).includes(norm(k)) && (!best || k.length > best.len)) best = { id: c.id, len: k.length };
    if (best) {
      categoryId = best.id;
      via = 'keyword';
    }
  }
  // 3. 以前记过同样的备注
  if (!categoryId && note) {
    const hit = hints.find((h) => norm(h.note) === norm(note) && categories.some((c) => c.id === h.categoryId));
    if (hit) {
      categoryId = hit.categoryId;
      via = 'history';
    }
  }
  // 4. 只有一个类别
  if (!categoryId && categories.length === 1) {
    categoryId = categories[0].id;
    via = 'only';
  }
  return { ...(amount !== undefined ? { amount } : {}), date, note, ...(categoryId ? { categoryId, via } : {}) };
}

/** 只是数量、不算一笔的词：「奶茶 3 杯 45元」里的「杯」 */
const QUANTITY = /^(杯|个|份|次|件|瓶|盒|包|张|斤|位|人|只|碗|串|根|支|条|双|箱|袋|顿)+$/;
/** 一条消息最多拆成几笔 */
export const MAX_ITEMS = 10;

/**
 * 一条消息里记几笔：「瑞幸13 晚饭自助餐93」是两笔。按空白和标点切开，每遇到带数字的一段就结束一笔；
 * 文字只有数量词（或没有文字）的一段并回相邻那笔，所以「奶茶 3 杯 45元」「3 杯奶茶 45」仍是一笔。
 * 「昨天」这类日期词对整条消息的每一笔都生效。
 */
export function parseQuickMany(text: string, categories: BudgetCategory[], hints: NoteHint[], today: string): QuickParse[] {
  // 千分位的英文逗号（1,280）不是分隔符
  const chunks = half(text)
    .trim()
    .split(/(?:[\s，、;；]|,(?!\d{3}))+/)
    .filter(Boolean);
  // 日期往后生效：「7号瑞幸13 晚饭93，8号宵夜20」前两笔是 7 号，宵夜是 8 号
  let date = today;
  const items: Array<{ parts: string[]; date: string }> = [];
  let open: string[] = [];
  for (const raw of chunks) {
    const taken = takeDates(raw, today, date);
    date = taken.date;
    const c = taken.rest.trim();
    if (!c) continue;
    open.push(c);
    if (/\d/.test(c)) {
      items.push({ parts: open, date });
      open = [];
    }
  }
  // 最后一个数字后面的文字归到最后一笔（「35 午饭」）
  if (open.length) {
    if (items.length) items[items.length - 1].parts.push(...open);
    else items.push({ parts: open, date });
  }
  const words = (parts: string[]) =>
    parts
      .join('')
      .replace(/[-+]?[¥￥$€£]?\d[\d,.]*(元|块钱?|rmb|cny|usd)?/gi, '')
      .replace(/退款|退钱|退了|refund(ed)?/gi, '')
      .replace(/[.。!！:：/-]/g, '');
  for (let i = 0; i < items.length;) {
    const w = words(items[i].parts);
    if (items.length > 1 && (!w || QUANTITY.test(w))) {
      // 没有文字或只有数量词：并回前一笔，没有前一笔就并到后一笔
      if (i > 0) items[i - 1].parts.push(...items.splice(i, 1)[0].parts);
      else items[1].parts.unshift(...items.splice(0, 1)[0].parts);
      continue;
    }
    i++;
  }
  return items.slice(0, MAX_ITEMS).map((x) => ({ ...parseQuick(x.parts.join(' '), categories, hints, today), date: x.date }));
}
