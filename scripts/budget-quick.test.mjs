// 一句话记账：记账令牌接口（快捷指令）与 Telegram 机器人。临时库、虚构数据；Telegram 接口全部模拟，不发真实请求。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';

// Worker 入口按 Wrangler 的方式直接 import 文案 JSON（不带 with），测试里临时补上
const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
const { pollTelegramOnce } = await import('../worker/budget-quick.ts');
const { ensureMigrated } = await import('../worker/migrate.ts');
const { putKv } = await import('../worker/store.ts');
hook.deregister();

const ORIGIN = 'https://budget.fictional.invalid';
const CHAT = '424242';
let dir;
let env;
let food;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'calends-budget-quick-'));
  env = { DB: openD1(join(dir, 'test.sqlite')), DEV_BYPASS_AUTH: '1', RUNTIME: 'node' };
  await ensureMigrated(env);
  await putKv(env, 'settings', {
    timezone: 'UTC',
    baseCurrency: 'CNY',
    language: 'zh-CN',
    channels: [{ id: 'tg1', kind: 'telegram', name: '虚构机器人', enabled: true, config: { token: 'fictional:bot-token', chatId: CHAT } }],
  });
});
after(() => rmSync(dir, { recursive: true, force: true }));

const call = async (path, init = {}, e = env) => {
  const res = await worker.fetch(
    new Request(ORIGIN + path, { ...init, headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-locale': 'zh-CN', ...init.headers } }),
    e,
  );
  return { status: res.status, body: await res.json().catch(() => undefined) };
};
const post = (path, body, headers = {}, e = env) => call(path, { method: 'POST', body: JSON.stringify(body), headers }, e);
const count = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM budget_entries').first()).n;

test('准备：建类别并设关键词', async () => {
  food = (await post('/api/budget/categories', { name: '吃饭', currency: 'CNY', amount: 1500, from: '2026-01', keywords: '午饭, 外卖' })).body;
  assert.equal(food.keywords, '午饭, 外卖');
  await post('/api/budget/categories', { name: '小玩具', currency: 'CNY', amount: 500, from: '2026-01' });
});

test('记账令牌：没有或错误的令牌一律 401；解析、确认、撤销；草稿只能用一次', async () => {
  const anon = { DB: env.DB, RUNTIME: 'node' };
  assert.equal((await post('/api/budget/quick/parse', { text: '午饭 35' }, {}, anon)).status, 401);
  assert.equal((await post('/api/budget/quick/parse', { text: '午饭 35' }, { authorization: 'Bearer bud_wrong' }, anon)).status, 401);
  // 令牌只能在登录后创建
  assert.equal((await post('/api/budget/tokens', {}, {}, anon)).status, 401);
  const { token } = (await post('/api/budget/tokens', { name: '虚构手机' })).body;
  assert.match(token, /^bud_/);
  const listed = (await call('/api/budget/tokens')).body;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].hash, undefined, '列表不回传哈希');
  const auth = { authorization: `Bearer ${token}` };

  const n = await count();
  const parsed = await post('/api/budget/quick/parse', { text: '午饭 35' }, auth, anon);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.body.ok, true);
  assert.equal(parsed.body.draft.category, '吃饭');
  assert.match(parsed.body.message, /记完本月剩/);
  assert.equal(await count(), n, '解析不写账');

  const saved = await post('/api/budget/quick/record', { draft_id: parsed.body.draft_id }, auth, anon);
  assert.equal(saved.status, 201);
  assert.equal(await count(), n + 1);
  const row = await env.DB.prepare('SELECT source, note, amount FROM budget_entries WHERE id = ?1').bind(saved.body.id).first();
  assert.deepEqual({ ...row }, { source: 'api', note: '午饭', amount: 35 });
  // 同一份草稿再确认一次不会多记
  assert.equal((await post('/api/budget/quick/record', { draft_id: parsed.body.draft_id }, auth, anon)).status, 404);
  assert.equal(await count(), n + 1);

  // 认不出类别：返回候选，确认时补上类别
  const unknown = await post('/api/budget/quick/parse', { text: '扭蛋 20' }, auth, anon);
  assert.equal(unknown.body.ok, false);
  assert.equal(unknown.body.needs, 'category');
  assert.deepEqual(unknown.body.categories.sort(), ['吃饭', '小玩具']);
  const picked = await post('/api/budget/quick/record', { draft_id: unknown.body.draft_id, category: '小玩具' }, auth, anon);
  assert.equal(picked.status, 201);
  // 下次同样的备注直接认出
  assert.equal((await post('/api/budget/quick/parse', { text: '扭蛋 25' }, auth, anon)).body.draft.category, '小玩具');

  assert.equal((await post('/api/budget/quick/parse', { text: '午饭' }, auth, anon)).body.needs, 'amount');
  assert.equal((await post('/api/budget/quick/undo', { id: saved.body.id }, auth, anon)).status, 200);
  assert.equal(await count(), n + 1);

  // 网页记的那笔不能经令牌删除
  const web = (await post('/api/budget/entries', { category: food.id, amount: 8 })).body;
  assert.equal((await post('/api/budget/quick/undo', { id: web.id }, auth, anon)).status, 404);

  await call(`/api/budget/tokens/${listed[0].id}`, { method: 'DELETE' });
  assert.equal((await post('/api/budget/quick/parse', { text: '午饭 35' }, auth, anon)).status, 401);
});

test('Telegram：只理配置的 chat；先回预览，点「记下」才写入，可撤销；进度保存', async () => {
  const sent = [];
  let queue = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    assert.ok(url.startsWith('https://api.telegram.org/botfictional:bot-token/'), url);
    const method = url.split('/').at(-1);
    const body = JSON.parse(init.body);
    if (method === 'getUpdates') {
      const out = queue.filter((u) => u.update_id >= (body.offset ?? 0));
      queue = [];
      return Response.json({ ok: true, result: out });
    }
    sent.push({ method, body });
    return Response.json({ ok: true, result: {} });
  };
  try {
    // 没开时不拉消息
    assert.equal(await pollTelegramOnce(env, { timeout: 0 }), undefined);
    const on = await call('/api/budget/settings', { method: 'PUT', body: JSON.stringify({ telegram: { channelId: 'tg1', enabled: true } }) });
    assert.equal(on.status, 200);
    assert.deepEqual(on.body.telegram, { channelId: 'tg1', enabled: true });

    const n = await count();
    queue = [
      { update_id: 10, message: { message_id: 1, chat: { id: 999 }, text: '午饭 35' } },
      { update_id: 11, message: { message_id: 2, chat: { id: Number(CHAT) }, text: '午饭 42' } },
    ];
    assert.equal(await pollTelegramOnce(env, { timeout: 0 }), 2);
    assert.equal(sent.length, 1, '陌生 chat 不回复');
    assert.equal(sent[0].method, 'sendMessage');
    assert.equal(sent[0].body.chat_id, CHAT);
    assert.match(sent[0].body.text, /吃饭/);
    assert.equal(await count(), n, '预览不写账');
    const ok = sent[0].body.reply_markup.inline_keyboard[0][0].callback_data;
    assert.match(ok, /^b:ok:/);

    // 别的 chat 按不了这个按钮
    queue = [{ update_id: 12, callback_query: { id: 'q0', data: ok, message: { message_id: 2, chat: { id: 999 } } } }];
    await pollTelegramOnce(env, { timeout: 0 });
    assert.equal(await count(), n);

    sent.length = 0;
    queue = [{ update_id: 13, callback_query: { id: 'q1', data: ok, message: { message_id: 3, chat: { id: Number(CHAT) } } } }];
    await pollTelegramOnce(env, { timeout: 0 });
    assert.equal(await count(), n + 1);
    const edit = sent.find((s) => s.method === 'editMessageText');
    assert.match(edit.body.text, /已记下/);
    const undo = edit.body.reply_markup.inline_keyboard[0][0].callback_data;
    assert.ok(sent.some((s) => s.method === 'answerCallbackQuery'));
    const row = await env.DB.prepare("SELECT source FROM budget_entries WHERE source = 'telegram'").first();
    assert.equal(row.source, 'telegram');

    // 同一个按钮再按一次：草稿已用掉，不会多记，并弹出原因
    sent.length = 0;
    queue = [{ update_id: 14, callback_query: { id: 'q2', data: ok, message: { message_id: 3, chat: { id: Number(CHAT) } } } }];
    await pollTelegramOnce(env, { timeout: 0 });
    assert.equal(await count(), n + 1);
    assert.equal(sent.find((s) => s.method === 'answerCallbackQuery').body.show_alert, true);

    queue = [{ update_id: 15, callback_query: { id: 'q3', data: undo, message: { message_id: 3, chat: { id: Number(CHAT) } } } }];
    await pollTelegramOnce(env, { timeout: 0 });
    assert.equal(await count(), n);

    // 认不出类别：给出类别按钮；选了之后再确认
    sent.length = 0;
    queue = [{ update_id: 16, message: { message_id: 4, chat: { id: Number(CHAT) }, text: '打车 28' } }];
    await pollTelegramOnce(env, { timeout: 0 });
    const pick = sent[0].body.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('吃饭')).callback_data;
    assert.match(pick, /^b:c:/);
    sent.length = 0;
    queue = [{ update_id: 17, callback_query: { id: 'q4', data: pick, message: { message_id: 5, chat: { id: Number(CHAT) } } } }];
    await pollTelegramOnce(env, { timeout: 0 });
    assert.match(sent.find((s) => s.method === 'editMessageText').body.reply_markup.inline_keyboard[0][0].callback_data, /^b:ok:/);

    // /budget 回本月汇总
    sent.length = 0;
    queue = [{ update_id: 18, message: { message_id: 6, chat: { id: Number(CHAT) }, text: '/budget' } }];
    await pollTelegramOnce(env, { timeout: 0 });
    assert.match(sent[0].body.text, /本月预算/);

    const status = (await call('/api/budget/telegram')).body;
    assert.equal(status.supported, true);
    assert.equal(status.status.offset, 19);
    assert.equal(status.status.ok, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Cloudflare 上标记为不支持；关键词随备份往返', async () => {
  assert.equal((await call('/api/budget/telegram', {}, { ...env, RUNTIME: undefined })).body.supported, false);
  const backup = (await call('/api/backup')).body;
  assert.equal(backup.budget.categories.find((c) => c.name === '吃饭').keywords, '午饭, 外卖');
  assert.deepEqual(backup.budget.settings.telegram, { channelId: 'tg1', enabled: true });
});

test('一条消息几笔：快捷指令补类别后一起记下，按草稿一次撤销', async () => {
  const { token } = (await post('/api/budget/tokens', { name: '多笔' })).body;
  const auth = { authorization: `Bearer ${token}` };
  const anon = { DB: env.DB, RUNTIME: 'node' };
  const n = await count();
  const parsed = await post('/api/budget/quick/parse', { text: '瑞幸13 午饭93' }, auth, anon);
  assert.equal(parsed.body.needs, 'category');
  assert.deepEqual(
    parsed.body.items.map((x) => [x.note, x.amount, x.category]),
    [
      ['瑞幸', 13, null],
      ['午饭', 93, '吃饭'],
    ],
  );
  assert.equal(await count(), n);
  const saved = await post('/api/budget/quick/record', { draft_id: parsed.body.draft_id, category: '吃饭' }, auth, anon);
  assert.equal(saved.status, 201);
  assert.equal(saved.body.ids.length, 2);
  assert.match(saved.body.message, /已记下 2 笔/);
  assert.equal(await count(), n + 2);
  // 已确认的草稿不能再确认，也不能再改类别
  assert.equal((await post('/api/budget/quick/record', { draft_id: parsed.body.draft_id }, auth, anon)).status, 404);
  assert.equal((await post('/api/budget/quick/record', { draft_id: parsed.body.draft_id, category: '吃饭' }, auth, anon)).status, 404);
  assert.equal((await post('/api/budget/quick/undo', { draft_id: parsed.body.draft_id }, auth, anon)).status, 200);
  assert.equal(await count(), n);
  assert.equal((await post('/api/budget/quick/undo', { draft_id: parsed.body.draft_id }, auth, anon)).status, 404);
  // 有一笔不合法（小数位超过币种精度）：一笔都不记，草稿放回去
  const bad = await post('/api/budget/quick/parse', { text: '午饭 12 外卖 3.456' }, auth, anon);
  assert.equal((await post('/api/budget/quick/record', { draft_id: bad.body.draft_id }, auth, anon)).status, 400);
  assert.equal(await count(), n);
});

test('Telegram 一条消息几笔：逐笔问类别，记下后一键撤销整批', async () => {
  const sent = [];
  let queue = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const method = String(input).split('/').at(-1);
    const body = JSON.parse(init.body);
    if (method === 'getUpdates') {
      const out = queue;
      queue = [];
      return Response.json({ ok: true, result: out });
    }
    sent.push({ method, body });
    return Response.json({ ok: true, result: {} });
  };
  const chat = { id: Number(CHAT) };
  let uid = 100;
  const press = async (data) => {
    sent.length = 0;
    queue = [{ update_id: uid++, callback_query: { id: `q${uid}`, data, message: { message_id: 9, chat } } }];
    await pollTelegramOnce(env, { timeout: 0 });
    return sent.find((s) => s.method === 'editMessageText')?.body;
  };
  try {
    const n = await count();
    sent.length = 0;
    queue = [{ update_id: uid++, message: { message_id: 8, chat, text: '瑞幸13 扭扭车20 午饭42' } }];
    await pollTelegramOnce(env, { timeout: 0 });
    assert.match(sent[0].body.text, /第 1\/3 笔/);
    const pick = (body, name) => body.reply_markup.inline_keyboard.flat().find((b) => b.text.includes(name)).callback_data;
    // 第 1 笔选吃饭；第 2 笔接着问；第 3 笔有关键词，不问
    let msg = await press(pick(sent[0].body, '吃饭'));
    assert.match(msg.text, /第 2\/3 笔/);
    msg = await press(pick(msg, '小玩具'));
    assert.match(msg.text, /共 3 笔/);
    assert.equal(await count(), n);
    const ok = msg.reply_markup.inline_keyboard[0][0].callback_data;
    msg = await press(ok);
    assert.match(msg.text, /已记下 3 笔/);
    assert.equal(await count(), n + 3);
    const rows = (await env.DB.prepare("SELECT note, amount FROM budget_entries WHERE source = 'telegram' ORDER BY amount").all()).results;
    assert.deepEqual(
      rows.map((r) => [r.note, r.amount]),
      [
        ['瑞幸', 13],
        ['扭扭车', 20],
        ['午饭', 42],
      ],
    );
    await press(ok);
    assert.equal(await count(), n + 3, '再按一次不会多记');
    await press(msg.reply_markup.inline_keyboard[0][0].callback_data);
    assert.equal(await count(), n);
  } finally {
    globalThis.fetch = realFetch;
  }
});
