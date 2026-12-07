// 日常预算：经真实 Worker 路径读写、登录保护、备份往返、AI 工具的 dry_run 与月度提醒。全部用临时库和虚构数据。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import server from '../shared/locales/zh-CN/server.json' with { type: 'json' };
import notify from '../shared/locales/zh-CN/notify.json' with { type: 'json' };
import mcpMessages from '../shared/locales/zh-CN/mcp.json' with { type: 'json' };

// Worker 入口按 Wrangler 的方式直接 import 文案 JSON（不带 with），测试里临时补上
const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
const { exportAll, parseBackup, restoreAll } = await import('../worker/backup.ts');
const { buildBudgetDigest } = await import('../worker/budget.ts');
const { TOOLS } = await import('../worker/ai/mcp-tools.ts');
const { apply } = await import('../worker/ai/assistant.ts');
const { ensureMigrated } = await import('../worker/migrate.ts');
const { putKv } = await import('../worker/store.ts');
hook.deregister();

let dir;
let env;
const ORIGIN = 'https://budget.fictional.invalid';
before(async () => {
  setLocale('zh-CN', [flatten('server', server), flatten('notify', notify), flatten('mcp', mcpMessages)]);
  dir = mkdtempSync(join(tmpdir(), 'calends-budget-'));
  env = { DB: openD1(join(dir, 'test.sqlite')), DEV_BYPASS_AUTH: '1' };
  await ensureMigrated(env);
  await putKv(env, 'settings', { timezone: 'UTC', baseCurrency: 'CNY', publicView: true });
});
after(() => rmSync(dir, { recursive: true, force: true }));

const call = async (path, init = {}, e = env) => {
  const res = await worker.fetch(new Request(ORIGIN + path, { ...init, headers: { 'content-type': 'application/json', origin: ORIGIN, ...init.headers } }), e);
  const body = await res.json().catch(() => undefined);
  return { status: res.status, body };
};
const post = (path, body, method = 'POST') => call(path, { method, body: JSON.stringify(body) });
const run = (name, args, client = 'mcp') => TOOLS.find((t) => t.name === name).run(args, { env, access: { client, scope: 'write' } });
const count = async (table) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;

test('需要登录；公开页不带预算数据', async () => {
  const anon = { DB: env.DB };
  assert.equal((await call('/api/budget', {}, anon)).status, 401);
  assert.equal((await call('/api/budget/entries', { method: 'POST', body: '{}' }, anon)).status, 401);
  const pub = await call('/api/public', {}, anon);
  assert.equal(pub.status, 200);
  assert.doesNotMatch(JSON.stringify(pub.body), /budget/i);
});

test('类别、花费、转出经接口读写，结余按月累计', async () => {
  const food = await post('/api/budget/categories', { name: '吃饭', currency: 'CNY', amount: 1500, from: '2026-10', icon: '🍜' });
  assert.equal(food.status, 201);
  const id = food.body.id;
  for (const [date, amount] of [
    ['2026-10-05', 1000],
    ['2026-11-20', 1700],
  ])
    assert.equal((await post('/api/budget/entries', { category: '吃饭', date, amount, note: '虚构' })).status, 201);
  assert.equal((await post('/api/budget/transfers', { category: id, date: '2026-11-30', amount: 100, dest: '小荷包' })).status, 201);

  const nov = await call('/api/budget?month=2026-11');
  assert.equal(nov.status, 200);
  assert.equal(nov.body.entries.length, 1);
  assert.equal(nov.body.transfers.length, 1);
  const flows = nov.body.flows.filter((f) => f.categoryId === id).sort((a, b) => a.month.localeCompare(b.month));
  assert.deepEqual(
    flows.map((f) => [f.month, f.spent, f.transferred]),
    [
      ['2026-10', 1000, 0],
      ['2026-11', 1700, 100],
    ],
  );

  // 校验：小数位超过币种精度、0 元、未知类别、坏日期都拒绝，库里不多出一笔
  const before = await count('budget_entries');
  for (const body of [
    { category: id, amount: 1.234 },
    { category: id, amount: 0 },
    { category: '不存在', amount: 5 },
    { category: id, amount: 5, date: '2026-02-30' },
  ])
    assert.equal((await post('/api/budget/entries', body)).status >= 400, true, JSON.stringify(body));
  assert.equal(await count('budget_entries'), before);

  // 有流水后不能改币种，也不能删类别
  assert.equal((await post(`/api/budget/categories/${id}`, { currency: 'USD' }, 'PATCH')).status, 409);
  assert.equal((await call(`/api/budget/categories/${id}`, { method: 'DELETE' })).status, 409);
  // 改额度只影响所选月份之后
  const patched = await post(`/api/budget/categories/${id}`, { amount: 1800, from: '2026-12' }, 'PATCH');
  assert.deepEqual(patched.body.amounts, [
    { from: '2026-10', amount: 1500 },
    { from: '2026-12', amount: 1800 },
  ]);
  // 跨站请求被拒绝
  assert.equal((await call('/api/budget/entries', { method: 'POST', body: '{}', headers: { origin: 'https://evil.invalid' } }, { DB: env.DB })).status, 401);
});

test('AI 工具：dry_run 不写库，确认后写入同一条；只读工具给出结余', async () => {
  const n = await count('budget_entries');
  const preview = await run('record_expense', { category: '吃饭', amount: 35, date: '2026-12-01', note: '午饭', dry_run: true }, 'assistant');
  assert.equal(preview.dry_run, true);
  assert.equal(await count('budget_entries'), n);
  assert.equal(preview.category.after.month_left, preview.category.before.month_left - 35);
  // 助手的确认接口：先预览再写入，写的就是预览里的那一笔
  const saved = await apply(env, { tool: 'record_expense', args: { category: '吃饭', amount: 35, date: '2026-12-01', note: '午饭' } });
  assert.equal(saved.entry.amount, 35);
  assert.equal(await count('budget_entries'), n + 1);
  const row = await env.DB.prepare('SELECT source FROM budget_entries WHERE id = ?1').bind(saved.entry.id).first();
  assert.equal(row.source, 'assistant');

  const view = await run('get_budget', { month: '2026-12' });
  const food = view.categories.find((c) => c.name === '吃饭');
  // 10 月剩 500，11 月超支 200 再转出 100，12 月额度 1800 花了 35
  assert.deepEqual([food.carried_in, food.monthly_budget, food.spent, food.balance], [200, 1800, 35, 1965]);

  const delPreview = await run('record_expense', { delete: saved.entry.id, dry_run: true });
  assert.equal(await count('budget_entries'), n + 1);
  assert.equal(delPreview.category.after.balance, 2000);
  await run('record_expense', { delete: saved.entry.id });
  assert.equal(await count('budget_entries'), n);

  await assert.rejects(run('record_expense', { category: '没有这个', amount: 5 }), /没有叫/);
  const moved = await run('record_budget_transfer', { category: '吃饭', amount: 300, to: '基金', date: '2026-12-02', dry_run: true });
  assert.equal(moved.category.after.balance, moved.category.before.balance - 300);
});

test('月度提醒：每月 1 日发上月结余；关掉后不发', async () => {
  const d = await buildBudgetDigest(env, '2026-12-01');
  assert.equal(d.key, 'budget:2026-11');
  assert.equal(d.sections[0].rows.length, 1);
  assert.match(d.sections[0].rows[0].title, /吃饭/);
  assert.equal(d.sections[0].rows[0].tone, 'warn');
  assert.equal(await buildBudgetDigest(env, '2026-12-02'), undefined);
  assert.equal((await post('/api/budget/settings', { monthlyDigest: false }, 'PUT')).status, 200);
  assert.equal(await buildBudgetDigest(env, '2026-12-01'), undefined);
  await post('/api/budget/settings', { monthlyDigest: true }, 'PUT');
});

test('备份：导出带预算，恢复整体替换；没有预算的旧备份不动现有预算；坏数据整份拒绝', async () => {
  const backup = JSON.parse(JSON.stringify(await exportAll(env)));
  assert.equal(backup.version, 5);
  assert.equal(backup.budget.categories.length, 1);
  const entries = backup.budget.entries.length;
  assert.ok(entries >= 2);

  await post('/api/budget/entries', { category: '吃饭', amount: 9, date: '2026-12-03' });
  await restoreAll(env, parseBackup(backup));
  assert.equal(await count('budget_entries'), entries);

  const legacy = { ...backup, version: 4 };
  delete legacy.budget;
  await restoreAll(env, parseBackup(legacy));
  assert.equal(await count('budget_entries'), entries);
  assert.equal(await count('budget_categories'), 1);

  const broken = JSON.parse(JSON.stringify(backup));
  broken.budget.entries[0].categoryId = 'missing';
  assert.throws(() => parseBackup(broken), /预算数据格式不对/);
  broken.budget.entries[0].categoryId = backup.budget.categories[0].id;
  broken.budget.entries[0].amount = 1.234;
  assert.throws(() => parseBackup(broken), /预算数据格式不对/);
});
