// 链上收款进完整备份（v6）：导出、整体替换式恢复、旧备份不动现有数据、坏数据整份拒绝。全部用临时库和虚构数据。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import server from '../shared/locales/zh-CN/server.json' with { type: 'json' };

// Worker 模块按 Wrangler 的方式直接 import 文案 JSON（不带 with），测试里临时补上
const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { exportAll, parseBackup, restoreAll } = await import('../worker/backup.ts');
const { exportCrypto } = await import('../worker/crypto.ts');
const { ensureMigrated } = await import('../worker/migrate.ts');
const { putKv } = await import('../worker/store.ts');
hook.deregister();

// 虚构地址：符合各链格式，但不对应任何真实钱包
const LTC = 'MFakeLtcBackupAAAAAAAAAAAAAAAAAAAAA'.slice(0, 34);
const BTC = 'bc1qfakebackup0000000000000000000000000000';
const T0 = 1_760_000_000;

let dir;
let env;
const sql = (q, ...args) =>
  env.DB.prepare(q)
    .bind(...args)
    .run();
const count = async (table) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;

before(async () => {
  setLocale('zh-CN', [flatten('server', server)]);
  dir = mkdtempSync(join(tmpdir(), 'calends-crypto-backup-'));
  env = { DB: openD1(join(dir, 'test.sqlite')) };
  await ensureMigrated(env);
  await putKv(env, 'settings', { timezone: 'UTC', baseCurrency: 'USD' });
  await sql(
    "INSERT INTO crypto_addresses (chain, address, label, cursor, complete, synced_at, created_at) VALUES ('LTC', ?, '店铺', ?, 0, ?, '2026-01-02 03:04:05')",
    LTC,
    JSON.stringify({ tx: { next: 'abc', done: false } }),
    T0 + 500,
  );
  await sql("INSERT INTO crypto_addresses (chain, address, label, complete, synced_at) VALUES ('BTC', ?, '', 1, ?)", BTC, T0 + 600);
  // 一笔自动查到的价格、一笔手填的价格和备注、一笔缺价格、一笔转出
  await sql(
    "INSERT INTO crypto_txs (chain, address, txid, dir, ts, amount, fee, counterparties, price, price_src) VALUES ('LTC', ?, ?, 'in', ?, '1.5', '0', '[\"Lpayer\"]', '80.12', 'binance-1m')",
    LTC,
    'a'.repeat(64),
    T0,
  );
  await sql(
    "INSERT INTO crypto_txs (chain, address, txid, dir, ts, amount, fee, counterparties, price, price_src, note) VALUES ('LTC', ?, ?, 'in', ?, '0.25', '0', '[]', '91', 'manual', '客户 A')",
    LTC,
    'b'.repeat(64),
    T0 + 60,
  );
  await sql(
    "INSERT INTO crypto_txs (chain, address, txid, dir, ts, amount, fee, counterparties, price, price_src) VALUES ('BTC', ?, ?, 'in', ?, '0.001', '0', '[]', NULL, 'unavailable')",
    BTC,
    'c'.repeat(64),
    T0 + 120,
  );
  await sql(
    "INSERT INTO crypto_txs (chain, address, txid, dir, ts, amount, fee, counterparties, price, price_src) VALUES ('LTC', ?, ?, 'out', ?, '0.5', '0.0001', '[\"Lexchange\"]', '85', 'binance-1m')",
    LTC,
    'd'.repeat(64),
    T0 + 180,
  );
  await sql("INSERT INTO crypto_sales (id, chain, ts, amount, price, fee, note) VALUES ('sale1', 'LTC', ?, '0.5', '99.5', '0.3', '交易所')", T0 + 240);
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('导出：v6 带地址（含同步游标）、全部流水（含价格、来源、备注）和卖出', async () => {
  const backup = JSON.parse(JSON.stringify(await exportAll(env)));
  assert.equal(backup.version, 6);
  const c = backup.crypto;
  assert.equal(c.addresses.length, 2);
  const ltc = c.addresses.find((a) => a.chain === 'LTC');
  assert.deepEqual(
    { label: ltc.label, cursor: ltc.cursor, complete: ltc.complete, syncedAt: ltc.syncedAt },
    { label: '店铺', cursor: JSON.stringify({ tx: { next: 'abc', done: false } }), complete: false, syncedAt: T0 + 500 },
  );
  assert.equal(c.txs.length, 4);
  const manual = c.txs.find((x) => x.txid === 'b'.repeat(64));
  assert.deepEqual([manual.price, manual.priceSrc, manual.note], ['91', 'manual', '客户 A']);
  // 缺价格保持为 null，不会变成 0
  assert.equal(c.txs.find((x) => x.chain === 'BTC').price, null);
  assert.deepEqual(c.sales, [{ id: 'sale1', chain: 'LTC', ts: T0 + 240, amount: '0.5', price: '99.5', fee: '0.3', note: '交易所' }]);
});

test('恢复：整体替换回备份时的样子，地址游标保留', async () => {
  const backup = JSON.parse(JSON.stringify(await exportAll(env)));
  const before = await exportCrypto(env);
  // 恢复前改乱：删卖出、改手填价格、加一个备份里没有的地址
  await sql('DELETE FROM crypto_sales');
  await sql("UPDATE crypto_txs SET price = '1', note = '' WHERE txid = ?", 'b'.repeat(64));
  await sql("INSERT INTO crypto_addresses (chain, address, label) VALUES ('ETH', '0x00000000000000000000000000000000000fa1e0', '')");
  const r = await restoreAll(env, parseBackup(backup));
  assert.equal(r.cryptoTxs, 4);
  assert.equal(r.cryptoSales, 1);
  assert.deepEqual(await exportCrypto(env), before);
});

test('没有链上收款一节的旧备份（v5）恢复时不动现有链上收款', async () => {
  const legacy = JSON.parse(JSON.stringify(await exportAll(env)));
  legacy.version = 5;
  delete legacy.crypto;
  const before = await exportCrypto(env);
  const r = await restoreAll(env, parseBackup(legacy));
  assert.equal(r.cryptoTxs, undefined);
  assert.deepEqual(await exportCrypto(env), before);
});

test('坏数据整份拒绝，现有数据不变', async () => {
  const good = JSON.parse(JSON.stringify(await exportAll(env)));
  const cases = [
    (c) => (c.txs[0].address = 'MSomeoneElse'), // 流水指向备份里没有的地址
    (c) => (c.txs[0].price = 'abc'),
    (c) => (c.txs[0].price = 0), // 价格必须是字符串小数或 null，数字 0 不能混进来
    (c) => (c.txs[1] = { ...c.txs[0] }), // 同一笔重复
    (c) => (c.sales[0].amount = '0'),
    (c) => c.sales.push({ ...c.sales[0] }), // 卖出 ID 重复
    (c) => (c.sales[0].chain = 'DOGE'),
    (c) => (c.addresses[0].syncedAt = -1),
    (c) => delete c.sales,
  ];
  const before = await exportCrypto(env);
  for (const [i, broke] of cases.entries()) {
    const b = JSON.parse(JSON.stringify(good));
    broke(b.crypto);
    assert.throws(() => parseBackup(b), /链上收款数据不完整或格式不对/, `case ${i}`);
  }
  assert.deepEqual(await exportCrypto(env), before);
  assert.equal(await count('crypto_sales'), 1);
});
