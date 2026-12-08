// 推送到 Toki 的纯逻辑：哪些订阅快续费、快结束试用（提前几天），以及从 Toki 的 MCP 工具清单里认出「创建待办」的工具和字段。
// Toki 不公开工具说明，字段名只能连接后按 tools/list 的 inputSchema 认；认不出就不推，交给页面把清单显示出来。
import { chargesBetween, currentPhase, diffDays, effectiveStatus, isPostpaid, isSeparate, nextCharge, priceAt } from './billing.ts';
import { resolveState } from './bundle.ts';
import type { AppState } from './types.ts';

/** 提前几天推送 */
export const TOKI_DAYS_AHEAD = 3;

export interface TokiEvent {
  /** 去重键：同一件事只推一次 */
  key: string;
  kind: 'renew' | 'trial';
  subId: string;
  name: string;
  /** 续费日或试用最后一天 */
  date: string;
  amount: number;
  currency: string;
}

/**
 * today 起 days 天内（含今天、含第 days 天）要续费或试用到期的订阅。
 * 订阅自己关掉提醒（remindDays = -1，或缺省跟随的默认值为 -1）时不推。
 */
export function tokiEvents(state: AppState, today: string, days = TOKI_DAYS_AHEAD): TokiEvent[] {
  const rawById = new Map(state.subscriptions.map((s) => [s.id, s]));
  const resolved = resolveState(state);
  const out: TokiEvent[] = [];
  for (const s of resolved.subscriptions) {
    if ((s.remindDays ?? resolved.settings.remindDays) < 0) continue;
    const raw = rawById.get(s.id) ?? s;
    const st = effectiveStatus(s, today);
    if (st === 'trial' && raw.status === 'trial' && raw.trialEnd) {
      const d = diffDays(today, raw.trialEnd);
      if (d >= 0 && d <= days)
        out.push({ key: `trial:${s.id}:${raw.trialEnd}`, kind: 'trial', subId: s.id, name: s.name, date: raw.trialEnd, amount: s.price, currency: s.currency });
    }
    // 与每日提醒同一口径：后付费停止、暂停后还有最后一张账单
    const postpaid = isPostpaid(currentPhase(s, today));
    if (st === 'active' || st === 'ending' || (postpaid && ['ended', 'terminated', 'paused'].includes(st))) {
      const n = nextCharge(s, today);
      if (!n) continue;
      const d = diffDays(today, n);
      if (d < 0 || d > days) continue;
      const price =
        postpaid || isSeparate(currentPhase(s, today))
          ? (chargesBetween(s, n, n, today).find((c) => !c.kind && !c.paidOn)?.amount ?? priceAt(s, n))
          : priceAt(s, n);
      if (price <= 0) continue;
      out.push({ key: `renew:${s.id}:${n}`, kind: 'renew', subId: s.id, name: s.name, date: n, amount: price, currency: s.currency });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

// ---- 认工具 ----

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, { type?: string | string[]; format?: string; description?: string }>; required?: string[] };
}

export interface TokiMapping {
  tool: string;
  title: string;
  due?: string;
  /** 到期字段要日期（YYYY-MM-DD）还是日期时间（ISO 8601） */
  dueKind?: 'date' | 'datetime';
  notes?: string;
}

const TITLE = ['title', 'name', 'content', 'text', 'summary', 'task', 'todo'];
const DUE = [
  'due',
  'due_date',
  'duedate',
  'due_at',
  'dueat',
  'due_time',
  'deadline',
  'remind_at',
  'reminder',
  'date',
  'datetime',
  'start',
  'start_time',
  'when',
];
const NOTES = ['notes', 'note', 'description', 'details', 'body'];

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
function pick(props: string[], wanted: string[]): string | undefined {
  for (const w of wanted) {
    const hit = props.find((p) => norm(p) === norm(w));
    if (hit) return hit;
  }
  return undefined;
}

/**
 * 从工具清单里找「创建待办」：名字带 todo/task/reminder，又带 create/add/new；
 * 必填字段都要能填上（标题、到期、备注之外还有必填项就不用，免得瞎填）。
 */
export function pickTodoTool(tools: McpToolInfo[]): TokiMapping | undefined {
  const score = (t: McpToolInfo) => {
    const n = t.name.toLowerCase();
    const what = /todo|to_do|task|reminder/.test(n) ? 2 : 0;
    const verb = /create|add|new|make/.test(n) ? 1 : 0;
    return what && verb ? what + verb : 0;
  };
  const ranked = tools.filter((t) => score(t) > 0).sort((a, b) => score(b) - score(a));
  for (const t of ranked) {
    const props = Object.keys(t.inputSchema?.properties ?? {});
    const title = pick(props, TITLE);
    if (!title) continue;
    const due = pick(props, DUE);
    const notes = pick(props, NOTES);
    const filled = new Set([title, due, notes].filter(Boolean));
    if ((t.inputSchema?.required ?? []).some((r) => !filled.has(r))) continue;
    let dueKind: TokiMapping['dueKind'];
    if (due) {
      const p = t.inputSchema!.properties![due];
      const hint = `${p.format ?? ''} ${p.description ?? ''} ${due}`.toLowerCase();
      dueKind = p.format === 'date' || (/\bdate\b|yyyy-mm-dd/.test(hint) && !/time|iso ?8601|datetime|hh:mm/.test(hint)) ? 'date' : 'datetime';
    }
    return { tool: t.name, title, ...(due ? { due, dueKind } : {}), ...(notes ? { notes } : {}) };
  }
  return undefined;
}

/** 某天上午 9 点在 timeZone 里的 ISO 8601 时间（带时区偏移） */
export function morningIso(date: string, timeZone: string): string {
  const guess = Date.parse(`${date}T09:00:00Z`);
  let offsetMin = 0;
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(new Date(guess));
    const m = parts.find((p) => p.type === 'timeZoneName')?.value.match(/GMT([+-])(\d{2}):?(\d{2})?/);
    if (m) offsetMin = (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
  } catch {
    // 时区写错时按 UTC
  }
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  return `${date}T09:00:00${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** 按认出的字段组装 tools/call 的参数 */
export function todoArgs(m: TokiMapping, title: string, notes: string, date: string, timeZone: string): Record<string, unknown> {
  return {
    [m.title]: title,
    ...(m.due ? { [m.due]: m.dueKind === 'date' ? date : morningIso(date, timeZone) } : {}),
    ...(m.notes ? { [m.notes]: notes } : {}),
  };
}
