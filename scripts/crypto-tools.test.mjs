// 链上收款的 AI 只读工具 get_crypto：与网页同一套成本计算、缺价格给 null 不当 0、按时间和链筛选、只读。
// 全部用临时库、虚构地址和模拟的现价接口。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import { summarize } from '../shared/crypto.ts';
import server from '../shared/locales/zh-CN/server.json' with { type: 'json' };
import mcpMessages from '../shared/locales/zh-CN/mcp.json' with { type: 'json' };

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { TOOLS } = await import('../worker/ai/mcp-tools.ts');
const { ASSISTANT_TOOLS } = await import('../worker/ai/assistant.ts');
const { loadCrypto } = await import('../worker/crypto.ts');
const { ensureMigrated } = await import('../worker/migrate.ts');
const { putKv } = await import('../worker/store.ts');
hook.deregister();

// 虚构地址：符合格式，但不对应任何真实钱包
const LTC_SHOP = 'MFakeLtcShopAAAAAAAAAAAAAAAAAAAAAA';
const LTC_COLD = 'MFakeLtcCoLdBBBBBBBBBBBBBBBBBBBBBB';
const BTC = 'bc1qfaketools000000000000000000000000000000';
// 2026-03-31 23:30 UTC = 2026-04-01 07:30 上海时间：按账本时区算是 4 月
const APR1_SH = Date.UTC(2026, 2, 31, 23, 30) / 1000;
const MAR15 = Date.UTC(2026, 2, 15, 12) / 1000;
const APR10 = Date.UTC(2026, 3, 10, 12) / 1000;
const MAY2 = Date.UTC(2026, 4, 2, 12) / 1000;

let dir;
let env;
let prices = { LTCUSDT: '100', BTCUSDT: '50000' };
const sql = (q, ...args) =>
  env.DB.prepare(q)
    .bind(...args)
    .run();
const tx = (chain, address, id, dir, ts, amount, price, counterparties = ['Lpayer'], note = '') =>
  sql(
    'INSERT INTO crypto_txs (chain, address, txid, dir, ts, amount, fee, counterparties, price, price_src, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    chain,
    address,
    id.repeat(64).slice(0, 64),
    dir,
    ts,
    amount,
    '0',
    JSON.stringify(counterparties),
    price,
    price == null ? 'unavailable' : 'binance-1m',
    note,
  );
const tool = TOOLS.find((x) => x.name === 'get_crypto');
const call = (args = {}) => tool.run(args, { env, access: { client: 'mcp', scope: 'read' } });

before(async () => {
  setLocale('zh-CN', [flatten('server', server), flatten('mcp', mcpMessages)]);
  dir = mkdtempSync(join(tmpdir(), 'calends-crypto-tools-'));
  env = { DB: openD1(join(dir, 'test.sqlite')) };
  await ensureMigrated(env);
  await putKv(env, 'settings', { timezone: 'Asia/Shanghai', baseCurrency: 'CNY' });
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/ticker/price')) {
      const p = prices[url.searchParams.get('symbol')];
      return p ? Response.json({ price: p }) : new Response('{}', { status: 503 });
    }
    return new Response('unexpected', { status: 500 });
  };
  await sql("INSERT INTO crypto_addresses (chain, address, label, complete) VALUES ('LTC', ?, '店铺', 1)", LTC_SHOP);
  await sql("INSERT INTO crypto_addresses (chain, address, label, complete) VALUES ('LTC', ?, '', 1)", LTC_COLD);
  await sql("INSERT INTO crypto_addresses (chain, address, label, complete) VALUES ('BTC', ?, '', 0)", BTC);
  await tx('LTC', LTC_SHOP, 'a', 'in', MAR15, '2', '80', ['Lpayer'], '客户 A');
  await tx('LTC', LTC_SHOP, 'b', 'in', APR1_SH, '1', '90');
  await tx('LTC', LTC_SHOP, 'c', 'in', APR10, '0.5', null);
  // 店铺地址转到自己的冷钱包：两边各一条，都不算收款
  await tx('LTC', LTC_SHOP, 'd', 'out', MAY2, '1', '95', [LTC_COLD]);
  await tx('LTC', LTC_COLD, 'd', 'in', MAY2, '1', '95', [LTC_SHOP]);
  await tx('BTC', BTC, 'e', 'in', APR10, '0.01', '60000');
  await sql("INSERT INTO crypto_sales (id, chain, ts, amount, price, fee, note) VALUES ('s1', 'LTC', ?, '1', '120', '1', '交易所')", APR10 + 60);
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('只读：在助手和读令牌里可用，没有写入标记', () => {
  assert.ok(tool);
  assert.equal(tool.write, undefined);
  assert.equal(tool.idempotent, true);
  assert.ok(ASSISTANT_TOOLS.some((x) => x.name === 'get_crypto'));
});

test('持仓、成本和盈亏与链上收款页同一套计算（FIFO）', async () => {
  const r = await call();
  const { txs, sales, addresses } = await loadCrypto(env);
  const expected = summarize(
    'BTC',
    txs,
    sales,
    addresses.filter((a) => a.chain === 'BTC').map((a) => a.address),
    'fifo',
    50000,
  );
  const btc = r.chains.find((c) => c.chain === 'BTC');
  assert.equal(r.method, 'fifo');
  assert.equal(btc.holding, expected.holding);
  assert.equal(btc.holding_cost, 600);
  assert.equal(btc.market_value, 500);
  assert.equal(btc.unrealized_pnl, -100);
  assert.equal(btc.history_complete, false);
  // LTC：卖出 1 个按 FIFO 匹配 3 月那笔 $80，卖出所得 119，已实现 +39
  const ltc = r.chains.find((c) => c.chain === 'LTC');
  assert.equal(ltc.realized_pnl, 39);
  assert.equal(ltc.receipts, 3);
  assert.equal(ltc.received, 3.5);
  assert.equal(ltc.sold, 1);
  assert.deepEqual(r.sales, [{ id: 's1', chain: 'LTC', date: '2026-04-10', amount: 1, price: 120, fee: 1, proceeds: 119, pnl: 39, note: '交易所' }]);
});

test('缺价格：相关金额是 null 并标 incomplete，不当成 0', async () => {
  const r = await call();
  const ltc = r.chains.find((c) => c.chain === 'LTC');
  assert.equal(ltc.missing_price, 1);
  assert.equal(ltc.incomplete, true);
  assert.equal(ltc.received_cost, null);
  assert.equal(ltc.holding_cost, null);
  assert.equal(ltc.unrealized_pnl, null);
  assert.equal(r.totals.unrealized_pnl, null);
  assert.equal(r.totals.received_cost, null);
  assert.equal(r.totals.missing_price, 1);
  assert.equal(r.totals.incomplete, true);
  // 市值只依赖现价，照常给出
  assert.equal(ltc.market_value, 250);
});

test('按账本时区的日期筛选某段时间的收款；自有地址互转不算收款', async () => {
  const r = await call({ from: '2026-04-01', to: '2026-04-30' });
  const ltc = r.period.receipts.find((x) => x.chain === 'LTC');
  // 3 月 31 日 23:30 UTC 是上海 4 月 1 日，算进 4 月；4 月 10 日那笔缺价格，所以美元合计是 null
  assert.deepEqual(ltc, { chain: 'LTC', count: 2, amount: 1.5, usd: null, missing_price: 1 });
  assert.deepEqual(
    r.period.receipts.find((x) => x.chain === 'BTC'),
    { chain: 'BTC', count: 1, amount: 0.01, usd: 600, missing_price: 0 },
  );
  assert.equal(r.transactions.find((x) => x.price == null).usd, null);

  const may = await call({ from: '2026-05-01', to: '2026-05-31', chain: 'LTC' });
  assert.deepEqual(may.period.receipts, [{ chain: 'LTC', count: 0, amount: 0, usd: 0, missing_price: 0 }]);
  assert.deepEqual(may.transactions.map((x) => x.kind).sort(), ['internal_in', 'internal_out']);
  assert.ok(may.chains.every((c) => c.chain === 'LTC'));
});

test('交易按时间倒序，limit 截断但给出总数；备注名代替地址', async () => {
  const r = await call({ chain: 'LTC', limit: 2 });
  assert.equal(r.transactions_total, 5);
  assert.equal(r.transactions.length, 2);
  assert.ok(r.transactions[0].date >= r.transactions[1].date);
  const all = await call({ chain: 'LTC', limit: 200 });
  const first = all.transactions.find((x) => x.note === '客户 A');
  assert.equal(first.address, '店铺');
  assert.equal(first.kind, 'receipt');
});

test('现价拿不到时市值和未实现盈亏是 null', async () => {
  prices = { LTCUSDT: '100' };
  try {
    const r = await call({ chain: 'BTC' });
    const btc = r.chains[0];
    assert.equal(btc.current_price, null);
    assert.equal(btc.market_value, null);
    assert.equal(btc.unrealized_pnl, null);
    assert.equal(btc.incomplete, true);
    assert.equal(btc.holding_cost, 600);
  } finally {
    prices = { LTCUSDT: '100', BTCUSDT: '50000' };
  }
});

test('参数校验：未知的链、格式不对的日期、超出范围的 limit 都被拒绝', async () => {
  for (const bad of [{ chain: 'DOGE' }, { from: '2026-4-1' }, { limit: 0 }, { limit: 500 }, { method: 'lifo' }]) {
    await assert.rejects(() => tool.run(bad, { env, access: { client: 'mcp', scope: 'read' } }), undefined, JSON.stringify(bad));
  }
});
