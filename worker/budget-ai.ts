// 一句话记账的 AI 解析：配置了 AI 助手且没关掉时先用 AI，把自由写法（「7号瑞幸13 晚饭自助餐93」「中午吃了碗面花了三十五」）
// 拆成几笔。AI 只给出草稿，照样要用户确认；返回的内容逐项校验，类别只认已有的名称，任何一项不合格就整条退回规则解析。
import { generateText } from 'ai';
import type { NoteHint, QuickParse } from '../shared/budget-parse.ts';
import { MAX_ITEMS } from '../shared/budget-parse.ts';
import { roundTo, type BudgetCategory } from '../shared/budget.ts';
import { addDays, validDay } from '../shared/billing.ts';
import { isConfigured, normProviderBaseUrl, providerRequestHeaders, resolveProvider } from '../shared/ai-providers.ts';
import { createLanguageModel } from './ai/provider.ts';
import { getConfig } from './ai/assistant.ts';
import { getBudgetSettings } from './budget.ts';
import type { Env } from './env.ts';
import { getSettings } from './store.ts';

/** AI 慢或挂了就不等，退回规则解析，Telegram 那头不至于半天没回复 */
const TIMEOUT_MS = 15_000;
/** 只认最近一年多的日期：AI 把年份写错时宁可退回规则，也不记到十年前 */
const OLDEST_DAYS = 400;

/** 能不能用 AI：配置好了 AI，AI 功能没关，预算页的「用 AI 解析」也开着 */
export async function aiParseEnabled(env: Env): Promise<boolean> {
  const [settings, budget, cfg] = await Promise.all([getSettings(env), getBudgetSettings(env), getConfig(env)]);
  return settings.aiEnabled !== false && budget.aiParse !== false && isConfigured(cfg);
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function prompt(text: string, categories: BudgetCategory[], hints: NoteHint[], today: string): string {
  const weekday = WEEKDAYS[new Date(`${today}T00:00:00Z`).getUTCDay()];
  const byId = new Map(categories.map((c) => [c.id, c.name]));
  const seen = new Set<string>();
  const examples = hints
    .filter((h) => byId.has(h.categoryId) && !seen.has(h.note) && seen.add(h.note))
    .slice(0, 30)
    .map((h) => `- "${h.note}" -> ${byId.get(h.categoryId)}`);
  return [
    `Today is ${today} (${weekday}).`,
    'Budget categories (name: keywords):',
    ...categories.map((c) => `- ${c.name}${c.keywords ? `: ${c.keywords}` : ''}`),
    ...(examples.length ? ['Earlier notes and their categories:', ...examples] : []),
    '',
    'Message:',
    text,
  ].join('\n');
}

const SYSTEM = [
  'You turn a short personal spending message into budget entries. The message is usually Chinese and may hold several expenses.',
  'Reply with JSON only, no prose and no code fence: {"items":[{"date":"YYYY-MM-DD","amount":number,"note":string,"category":string|null}]}',
  'Rules:',
  '- One item per expense, at most 10. Quantities ("3 cups") are not separate expenses.',
  '- amount is a positive number for spending, negative for a refund. Convert Chinese numerals (三十五 = 35). Never invent an amount; if an expense has no amount, leave the whole message out by returning {"items":[]}.',
  '- date: resolve "today", "yesterday", "7号", "12月7日", weekdays and similar relative to today. A date applies to the expenses after it until another date appears. Never use a future date: "8号" later than today means last month.',
  '- category must be exactly one of the listed category names, or null when none clearly fits. Do not invent categories.',
  '- note is a short description of what was bought, without the amount or the date.',
].join('\n');

/** 从回复里取出 JSON：有的模型会包一层代码块或前后加话 */
function extractJson(raw: string): unknown {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/** 逐项校验 AI 的结果；任何一项不合格返回 undefined，由调用方退回规则解析 */
export function validateAiItems(json: unknown, categories: BudgetCategory[], today: string): QuickParse[] | undefined {
  const items = (json as { items?: unknown })?.items;
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) return undefined;
  const byName = new Map(categories.map((c) => [c.name.trim().toLowerCase(), c]));
  const oldest = addDays(today, -OLDEST_DAYS);
  const out: QuickParse[] = [];
  for (const x of items as Array<Record<string, unknown>>) {
    if (!x || typeof x !== 'object') return undefined;
    const date = typeof x.date === 'string' ? x.date.trim() : '';
    if (!validDay(date) || date > today || date < oldest) return undefined;
    const amount = typeof x.amount === 'string' ? Number(x.amount) : x.amount;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount === 0 || Math.abs(amount) >= 1e9) return undefined;
    const cat = typeof x.category === 'string' ? byName.get(x.category.trim().toLowerCase()) : undefined;
    const note = typeof x.note === 'string' ? x.note.trim().slice(0, 200) : '';
    // 金额按类别币种的小数位取整（日元没有小数）；还没定类别时按两位
    const rounded = cat ? roundTo(amount, cat.currency) : Math.round(amount * 100) / 100;
    if (rounded === 0) return undefined;
    out.push({ amount: rounded, date, note, ...(cat ? { categoryId: cat.id, via: 'ai' as const } : {}) });
  }
  return out;
}

/** 用 AI 解析一条消息。没开、出错、超时或结果不合格都返回 undefined */
export async function aiParse(env: Env, text: string, categories: BudgetCategory[], hints: NoteHint[], today: string): Promise<QuickParse[] | undefined> {
  try {
    if (!(await aiParseEnabled(env))) return undefined;
    const cfg = (await getConfig(env))!;
    const preset = resolveProvider(cfg);
    const baseUrl = normProviderBaseUrl(preset.id, cfg.baseUrl);
    const headers = providerRequestHeaders(baseUrl, { sessionId: crypto.randomUUID().replace(/-/g, '') });
    const model = createLanguageModel({ ...cfg, baseUrl }, undefined, headers);
    const res = await generateText({
      model,
      system: SYSTEM,
      prompt: prompt(text, categories, hints, today),
      maxOutputTokens: 1200,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(TIMEOUT_MS),
      ...(headers ? { headers } : {}),
    });
    return validateAiItems(extractJson(res.text), categories, today);
  } catch (e) {
    // 只记错误类别，不记消息内容和密钥
    console.error('[budget ai]', e instanceof Error ? e.name : 'error');
    return undefined;
  }
}
