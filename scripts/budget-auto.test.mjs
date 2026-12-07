// 一句话记账的 AI 解析、固定支出自动记账、超支提醒。临时库、虚构数据；AI 服务商和 Telegram 接口全部模拟。
import assert from 'node:assert/strict';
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
const { runFixed } = await import('../worker/budget.ts');
const { ensureMigrated } = await import('../worker/migrate.ts');
const { putKv } = await import('../worker/store.ts');
const { todayIn } = await import('../shared/billing.ts');
const { addMonth, monthOf } = await import('../shared/budget.ts');
hook.deregister();

const ORIGIN = 'https://budget-auto.fictional.invalid';
const AI = 'https://ai.fictional.invalid/v1';
let dir;
let env;
let token;
let food;
const today = todayIn('UTC');
// 模拟的外部接口：AI 回复由测试指定；Telegram 只记下发出的消息
let aiReply = null;
let aiCalls = 0;
const sent = [];
const realFetch = globalThis.fetch;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'calends-budget-auto-'));
  env = { DB: openD1(join(dir, 'test.sqlite')), DEV_BYPASS_AUTH: '1', RUNTIME: 'node' };
  await ensureMigrated(env);
  await putKv(env, 'settings', {
    timezone: 'UTC',
    baseCurrency: 'CNY',
    language: 'zh-CN',
    channels: [{ id: 'tg1', kind: 'telegram', name: '虚构机器人', enabled: true, config: { token: 'fictional:bot', chatId: '1' } }],
  });
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(AI)) {
      aiCalls++;
      if (aiReply === 'fail') return new Response('boom', { status: 500 });
      return Response.json({
        id: 'x',
        object: 'chat.completion',
        created: 0,
        model: 'fictional-model',
        choices: [{ index: 0, message: { role: 'assistant', content: aiReply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }
    if (url.startsWith('https://api.telegram.org/')) {
      sent.push(JSON.parse(init.body));
      return Response.json({ ok: true, result: {} });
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
    new Request(ORIGIN + path, { ...init, headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-locale': 'zh-CN', ...init.headers } }),
    e,
  );
  return { status: res.status, body: await res.json().catch(() => undefined) };
};
const post = (path, body, headers = {}, method = 'POST') => call(path, { method, body: JSON.stringify(body), headers });
const parse = (text) => post('/api/budget/quick/parse', { text }, { authorization: `Bearer ${token}` });
const count = async (where = '1') => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM budget_entries WHERE ${where}`).first()).n;

test('准备：类别与记账令牌', async () => {
  food = (await post('/api/budget/categories', { name: '吃吃喝喝', currency: 'CNY', amount: 1500, from: addMonth(monthOf(today), -2) })).body;
  await post('/api/budget/categories', { name: '小玩具', currency: 'CNY', amount: 500, from: addMonth(monthOf(today), -2) });
  token = (await post('/api/budget/tokens', { name: '虚构' })).body.token;
});

test('没配置 AI：只用规则，不请求 AI', async () => {
  aiCalls = 0;
  const r = await parse('瑞幸 13');
  assert.equal(r.body.items[0].amount, 13);
  assert.equal(aiCalls, 0);
  assert.doesNotMatch(r.body.message, /AI 解析/);
});

test('配置了 AI：先用 AI，结果逐项校验；出错、不合格或关掉时退回规则', async () => {
  await putKv(env, 'assistant', { provider: 'custom-openai', baseUrl: AI, apiKey: 'fictional-key', model: 'fictional-model' });
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  aiReply = JSON.stringify({
    items: [
      { date: yesterday, amount: 35, note: '面', category: '吃吃喝喝' },
      { date: today, amount: 20, note: '扭蛋', category: '小玩具' },
    ],
  });
  aiCalls = 0;
  let r = await parse('昨天中午吃了碗面花了三十五，今天扭蛋二十');
  assert.equal(aiCalls, 1);
  assert.deepEqual(
    r.body.items.map((x) => [x.date, x.amount, x.note, x.category]),
    [
      [yesterday, 35, '面', '吃吃喝喝'],
      [today, 20, '扭蛋', '小玩具'],
    ],
  );
  assert.match(r.body.message, /AI 解析/);
  assert.equal(await count(), 0, 'AI 只给草稿，不写账');

  // 代码块包着也能读；不存在的类别不认，交给用户选
  aiReply = '```json\n' + JSON.stringify({ items: [{ date: today, amount: 13, note: '咖啡', category: '咖啡' }] }) + '\n```';
  r = await parse('咖啡13');
  assert.equal(r.body.needs, 'category');
  assert.equal(r.body.items[0].note, '咖啡');

  // 未来日期、没有金额、不是 JSON、服务商出错：都退回规则解析
  for (const reply of [
    JSON.stringify({ items: [{ date: '2999-01-01', amount: 5, note: 'x', category: null }] }),
    JSON.stringify({ items: [{ date: today, amount: 0, note: 'x', category: null }] }),
    '我不知道',
    'fail',
  ]) {
    aiReply = reply;
    r = await parse('7号瑞幸13');
    assert.doesNotMatch(r.body.message, /AI 解析/, reply);
    assert.equal(r.body.items[0].note, '瑞幸');
    assert.equal(r.body.items[0].amount, 13);
  }

  // 关掉「用 AI 解析」：不再请求
  await post('/api/budget/settings', { aiParse: false }, {}, 'PUT');
  aiCalls = 0;
  await parse('瑞幸 13');
  assert.equal(aiCalls, 0);
  // 整体关掉 AI 功能也不请求
  await post('/api/budget/settings', { aiParse: true }, {}, 'PUT');
  await putKv(env, 'settings', { ...(await call('/api/state')).body.settings, aiEnabled: false });
  await parse('瑞幸 13');
  assert.equal(aiCalls, 0);
});

test('固定支出：保存后到日子马上记；重复运行不多记；删掉的不补回；下个月到日子再记', async () => {
  const rent = await post('/api/budget/categories', {
    name: '房租',
    currency: 'CNY',
    amount: 4000,
    from: monthOf(today),
    fixed: { amount: 4000, day: 1, note: '十二月房租' },
  });
  assert.equal(rent.status, 201);
  const id = rent.body.id;
  const auto = `category_id = '${id}' AND source = 'auto'`;
  assert.equal(await count(auto), 1, '1 号已过，本月这笔马上记上');
  await runFixed(env);
  assert.equal(await count(auto), 1);
  const row = await env.DB.prepare(`SELECT id, date, amount FROM budget_entries WHERE ${auto}`).first();
  assert.equal(row.date, `${monthOf(today)}-01`);
  assert.equal(row.amount, 4000);
  await call(`/api/budget/entries/${row.id}`, { method: 'DELETE' });
  await runFixed(env);
  assert.equal(await count(auto), 0, '删掉的那笔不补回');

  const next = addMonth(monthOf(today), 1);
  assert.equal((await runFixed(env, `${next}-01`)).length, 1);
  assert.equal(await count(auto), 1);
  // 改金额不重记已记过的月份
  await post(`/api/budget/categories/${id}`, { fixed: { amount: 4200, day: 1, note: '房租' } }, {}, 'PATCH');
  assert.equal(await count(auto), 1);
  const cat = (await call('/api/budget')).body.categories.find((c) => c.id === id);
  assert.deepEqual(cat.fixed, { amount: 4200, day: 1, note: '房租', since: monthOf(today), through: next });
  // 不合法的设置拒绝
  assert.equal((await post(`/api/budget/categories/${id}`, { fixed: { amount: 0, day: 1 } }, {}, 'PATCH')).status, 400);
  assert.equal((await post(`/api/budget/categories/${id}`, { fixed: { amount: 10, day: 32 } }, {}, 'PATCH')).status, 400);
  // 随备份往返
  const backup = (await call('/api/backup')).body;
  assert.equal(backup.budget.categories.find((c) => c.id === id).fixed.through, next);
});

test('超支提醒：花超的那一笔触发一次，同月不重复；关掉后不发；以前月份不提醒', async () => {
  sent.length = 0;
  await post('/api/budget/entries', { category: food.id, amount: 1400, date: today });
  assert.equal(sent.length, 0, '还没超');
  await post('/api/budget/entries', { category: food.id, amount: 200, date: today });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /吃吃喝喝/);
  assert.match(sent[0].text, /超/);
  await post('/api/budget/entries', { category: food.id, amount: 50, date: today });
  assert.equal(sent.length, 1, '同一类别同一个月只提醒一次');
  // 以前月份花超不提醒
  const toys = (await call('/api/budget')).body.categories.find((c) => c.name === '小玩具');
  await post('/api/budget/entries', { category: toys.id, amount: 900, date: `${addMonth(monthOf(today), -1)}-02` });
  assert.equal(sent.length, 1);
  // 关掉后不发
  await post('/api/budget/settings', { overspendAlert: false }, {}, 'PUT');
  await post('/api/budget/entries', { category: toys.id, amount: 900, date: today });
  assert.equal(sent.length, 1);
});
