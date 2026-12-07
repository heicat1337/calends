// 日常预算的 AI 工具：查预算、记一笔花费、转出攒下的钱。写入工具都支持 dry_run，
// 助手里一律先出草稿、确认后才写；MCP 客户端按自己的确认流程调用。
import { monthOf, summarizeBudget, summarizeCategory, validMonth, type BudgetCategory, type BudgetFlow, type CategorySummary } from '../../shared/budget.ts';
import { uid } from '../../shared/billing.ts';
import { t } from '../../shared/i18n.ts';
import { drySchema, objectSchema as obj } from '../../shared/tool-schema.ts';
import {
  checkOverspend,
  deleteEntry,
  deleteTransfer,
  entryFrom,
  getEntry,
  getTransfer,
  loadCategories,
  loadEntries,
  loadFlows,
  loadTransfers,
  saveEntry,
  saveTransfer,
  todayOf,
  transferFrom,
} from '../budget.ts';
import type { Tool, ToolCtx } from './tool-kit.ts';

const ID = { type: 'string', pattern: '^[\\w-]{1,40}$' };

const view = (s: CategorySummary) => ({
  id: s.category.id,
  name: s.category.name,
  currency: s.category.currency,
  monthly_budget: s.allotted,
  spent: s.spent,
  month_left: s.monthLeft,
  carried_in: s.carryIn,
  moved_out: s.transferred,
  balance: s.balance,
  active: s.active,
});

/** 某类别加上一笔变动前后的本月剩余与累计结余，供预览和确认卡 */
function effect(c: BudgetCategory, flows: BudgetFlow[], month: string, delta: { spent?: number; transferred?: number }) {
  const before = summarizeCategory(c, flows, month);
  const after = summarizeCategory(c, [...flows, { categoryId: c.id, month, spent: delta.spent ?? 0, transferred: delta.transferred ?? 0 }], month);
  return {
    id: c.id,
    name: c.name,
    currency: c.currency,
    month,
    before: { month_left: before.monthLeft, balance: before.balance },
    after: { month_left: after.monthLeft, balance: after.balance },
  };
}

const sourceOf = (ctx: ToolCtx) => (ctx.access?.client === 'mcp' ? ('mcp' as const) : ('assistant' as const));

export const get_budget: Tool = {
  name: 'get_budget',
  description:
    'Daily-spending envelope budgets. Each category gets a monthly allowance; unspent money accumulates (balance) and overspending reduces the balance, which may go negative; savings moved out are recorded as transfers. Returns every category for the month (default: current) with monthly_budget, spent, month_left (this month only), carried_in, moved_out and balance (cumulative), totals per currency, that month’s expense entries and recent transfers. Amounts are in each category’s own currency and are never converted.',
  idempotent: true,
  inputSchema: obj({ month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$', description: 'YYYY-MM; default current month.' } }),
  async run(a, ctx) {
    const today = await todayOf(ctx.env);
    const month = validMonth(a.month) ? a.month : monthOf(today);
    const [categories, flows, entries, transfers] = await Promise.all([
      loadCategories(ctx.env),
      loadFlows(ctx.env),
      loadEntries(ctx.env, month),
      loadTransfers(ctx.env),
    ]);
    const { rows, totals } = summarizeBudget(categories, flows, month);
    const name = new Map(categories.map((c) => [c.id, c.name]));
    return {
      today,
      month,
      categories: rows.map(view),
      totals: totals.map((x) => ({
        currency: x.currency,
        monthly_budget: x.allotted,
        spent: x.spent,
        month_left: x.monthLeft,
        moved_out: x.transferred,
        balance: x.balance,
      })),
      entries: entries.slice(0, 200).map((e) => ({ id: e.id, date: e.date, category: name.get(e.categoryId), amount: e.amount, note: e.note || undefined })),
      ...(entries.length > 200 ? { entries_truncated: entries.length - 200 } : {}),
      transfers: transfers
        .slice(0, 20)
        .map((x) => ({ id: x.id, date: x.date, category: name.get(x.categoryId), amount: x.amount, to: x.dest || undefined, note: x.note || undefined })),
      ...(categories.length ? {} : { hint: t('mcp.budget.noCategories') }),
    };
  },
};

export const record_expense: Tool = {
  name: 'record_expense',
  description:
    'Record a daily expense against a budget category, edit one (pass its id), or delete one (delete=<entry id>). category: id or name from get_budget. amount in the category currency; negative = refund. date defaults to today. Preview with dry_run first and show the category’s month_left and balance before/after.',
  write: true,
  inputSchema: obj({
    category: { type: 'string', description: 'Budget category id or name.' },
    amount: { type: 'number', description: 'Amount in the category currency; negative for a refund.' },
    date: { type: 'string', format: 'date' },
    note: { type: 'string', description: 'What it was for, e.g. "lunch".' },
    id: { ...ID, description: 'Existing entry id to edit; omit to add a new one.' },
    delete: { ...ID, description: 'Entry id to delete; other fields are ignored.' },
    dry_run: drySchema,
  }),
  async run(a, ctx) {
    const env = ctx.env;
    const [categories, flows, today] = await Promise.all([loadCategories(env), loadFlows(env), todayOf(env)]);
    if (typeof a.delete === 'string') {
      const prev = await getEntry(env, a.delete);
      if (!prev) throw new Error(t('server.budget.noEntry'));
      const cat = categories.find((c) => c.id === prev.categoryId)!;
      const out = { deleted: prev, category: effect(cat, flows, monthOf(prev.date), { spent: -prev.amount }) };
      if (a.dry_run) return { dry_run: true, ...out };
      await deleteEntry(env, prev.id);
      return out;
    }
    if (!categories.length) throw new Error(t('mcp.budget.noCategories'));
    const prev = typeof a.id === 'string' ? await getEntry(env, a.id) : undefined;
    const e = entryFrom(a, categories, { id: typeof a.id === 'string' ? a.id : uid(), today, source: sourceOf(ctx), prev });
    const cat = categories.find((c) => c.id === e.categoryId)!;
    // 改动：先把原来那笔从流水里扣掉，再加上新的
    const base = prev ? [...flows, { categoryId: prev.categoryId, month: monthOf(prev.date), spent: -prev.amount, transferred: 0 }] : flows;
    const out = {
      ...(prev ? { before: prev } : { created: { id: e.id } }),
      entry: { ...e, category: cat.name },
      category: effect(cat, base, monthOf(e.date), { spent: e.amount }),
    };
    if (a.dry_run) return { dry_run: true, ...out };
    await saveEntry(env, e);
    await checkOverspend(env, [e]);
    return out;
  },
};

export const record_budget_transfer: Tool = {
  name: 'record_budget_transfer',
  description:
    'Move saved money out of a budget category’s balance (e.g. into a savings pot, a fund or crypto), edit one (pass its id), or delete one (delete=<transfer id>). amount in the category currency; negative = moved back in. to: where the money went. date defaults to today. Preview with dry_run first.',
  write: true,
  inputSchema: obj({
    category: { type: 'string', description: 'Budget category id or name.' },
    amount: { type: 'number', description: 'Amount moved out, in the category currency.' },
    to: { type: 'string', description: 'Destination, e.g. "savings pot".' },
    date: { type: 'string', format: 'date' },
    note: { type: 'string' },
    id: { ...ID, description: 'Existing transfer id to edit; omit to add a new one.' },
    delete: { ...ID, description: 'Transfer id to delete; other fields are ignored.' },
    dry_run: drySchema,
  }),
  async run(a, ctx) {
    const env = ctx.env;
    const [categories, flows, today] = await Promise.all([loadCategories(env), loadFlows(env), todayOf(env)]);
    if (typeof a.delete === 'string') {
      const prev = await getTransfer(env, a.delete);
      if (!prev) throw new Error(t('server.budget.noTransfer'));
      const cat = categories.find((c) => c.id === prev.categoryId)!;
      const out = { deleted: prev, category: effect(cat, flows, monthOf(prev.date), { transferred: -prev.amount }) };
      if (a.dry_run) return { dry_run: true, ...out };
      await deleteTransfer(env, prev.id);
      return out;
    }
    if (!categories.length) throw new Error(t('mcp.budget.noCategories'));
    const prev = typeof a.id === 'string' ? await getTransfer(env, a.id) : undefined;
    const x = transferFrom({ ...a, dest: a.to }, categories, { id: typeof a.id === 'string' ? a.id : uid(), today, prev });
    const cat = categories.find((c) => c.id === x.categoryId)!;
    const base = prev ? [...flows, { categoryId: prev.categoryId, month: monthOf(prev.date), spent: 0, transferred: -prev.amount }] : flows;
    const out = {
      ...(prev ? { before: prev } : { created: { id: x.id } }),
      transfer: { ...x, category: cat.name },
      category: effect(cat, base, monthOf(x.date), { transferred: x.amount }),
    };
    if (a.dry_run) return { dry_run: true, ...out };
    await saveTransfer(env, x);
    return out;
  },
};

export const budgetTools: Tool[] = [get_budget, record_expense, record_budget_transfer];
