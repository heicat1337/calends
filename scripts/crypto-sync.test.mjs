// 链上收款的定时增量同步：额度上限、轮流顺序、历史拉完后只查最新一页。外部接口全部用虚构数据模拟。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import server from '../shared/locales/zh-CN/server.json' with { type: 'json' };
import { cryptoApi, scheduledCrypto, scheduledCryptoSync } from '../worker/crypto.ts';
import { ensureMigrated } from '../worker/migrate.ts';

const ESPLORA = 'https://litecoinspace.org/api';
// 三个虚构的 LTC 地址，各有 60 笔历史收款（Esplora 每页 25 笔：25、25、10）
// 虚构地址也要符合 LTC 的 base58 格式（不含 0、O、I、l）
const ADDRS = ['A', 'B', 'C'].map((x) => `MFakeLtc${x.repeat(26)}`);
const T0 = 1_700_000_000;
const chains = new Map();
const mkTx = (addr, i) => ({
  txid: `${addr.slice(-4)}${String(i).padStart(60, '0')}`,
  fee: 100,
  status: { confirmed: true, block_time: T0 + i * 60 },
  vin: [{ prevout: { scriptpubkey_address: 'Lpayer', value: 2_000_000 } }],
  vout: [{ scriptpubkey_address: addr, value: 1_000_000 }],
});
let calls = [];

let dir;
let env;
before(async () => {
  setLocale('zh-CN', [flatten('server', server)]);
  dir = mkdtempSync(join(tmpdir(), 'calends-crypto-sync-'));
  env = { DB: openD1(join(dir, 'test.sqlite')) };
  await ensureMigrated(env);
  for (const a of ADDRS) {
    // 新的在前
    chains.set(a, Array.from({ length: 60 }, (_, i) => mkTx(a, i)).reverse());
  }
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    calls.push(url.href);
    if (url.href.startsWith(ESPLORA)) {
      const m = url.pathname.match(/\/address\/([^/]+)\/txs\/chain(?:\/(\w+))?$/);
      const list = chains.get(m[1]) ?? [];
      const start = m[2] ? list.findIndex((t) => t.txid === m[2]) + 1 : 0;
      return Response.json(list.slice(start, start + 25));
    }
    if (url.pathname.endsWith('/klines')) {
      const from = Number(url.searchParams.get('startTime'));
      return Response.json(Array.from({ length: 1000 }, (_, i) => [from + i * 60_000, '100']));
    }
    return new Response('unexpected', { status: 500 });
  };
  for (const address of ADDRS) {
    const res = await cryptoApi(
      new Request('https://x/api/crypto/addresses', { method: 'POST', body: JSON.stringify({ chain: 'LTC', address }) }),
      env,
      '/api/crypto/addresses',
    );
    assert.equal(res.status, 201);
  }
});
after(() => rmSync(dir, { recursive: true, force: true }));

const counts = async () =>
  (await env.DB.prepare('SELECT address, COUNT(*) AS n FROM crypto_txs GROUP BY address').all()).results.reduce((m, r) => ({ ...m, [r.address]: r.n }), {});
const complete = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM crypto_addresses WHERE complete = 1').first()).n;

test('定时同步：每轮不超过额度，从没同步过的地址先来，几轮后历史全部拉完', async () => {
  calls = [];
  await scheduledCryptoSync(env);
  assert.ok(calls.length <= 20, `第一轮请求 ${calls.length} 个`);
  // 额度按 8 个一份轮流分，第一轮三个地址都轮到
  const first = await counts();
  assert.deepEqual(Object.keys(first).sort(), [...ADDRS].sort());
  for (let i = 0; i < 10 && (await complete()) < ADDRS.length; i++) {
    calls = [];
    await scheduledCryptoSync(env);
    assert.ok(calls.length <= 20, `第 ${i + 2} 轮请求 ${calls.length} 个`);
  }
  assert.equal(await complete(), ADDRS.length);
  for (const a of ADDRS) assert.equal((await counts())[a], 60);
  const unpriced = await env.DB.prepare('SELECT COUNT(*) AS n FROM crypto_txs WHERE price IS NULL').first();
  assert.equal(unpriced.n, 0);
});

test('定时同步：历史拉完后每个地址只查最新一页；有新交易只多存新的那笔', async () => {
  calls = [];
  await scheduledCryptoSync(env);
  assert.equal(calls.length, ADDRS.length, '每个地址一次请求，不翻历史、不查价格');
  assert.ok(calls.every((u) => u.endsWith('/txs/chain')));

  const [a] = ADDRS;
  chains.get(a).unshift(mkTx(a, 60));
  calls = [];
  await scheduledCryptoSync(env);
  const c = await counts();
  assert.equal(c[a], 61);
  assert.equal(c[ADDRS[1]], 60);
  // 三个地址各一次最新页，加上给新交易查一次价格
  assert.equal(calls.length, ADDRS.length + 1);
});

test('定时同步按设置的频率触发：间隔内不再请求，关闭后不跑', async () => {
  const call = (path, init) => cryptoApi(new Request(`https://x${path}`, init), env, path).then((r) => r.json());
  assert.equal((await call('/api/crypto')).autoSync.interval, 60, '默认每小时');
  const t = Date.UTC(2026, 11, 7, 3, 0);
  calls = [];
  await scheduledCrypto(env, t);
  assert.ok(calls.length > 0, '从没跑过：这一轮就跑');
  calls = [];
  await scheduledCrypto(env, t + 15 * 60_000);
  assert.equal(calls.length, 0, '间隔内不跑');
  await scheduledCrypto(env, t + 60 * 60_000);
  assert.ok(calls.length > 0, '满一小时再跑');
  assert.equal((await call('/api/crypto/auto-sync', { method: 'PUT', body: JSON.stringify({ interval: 0 }) })).interval, 0);
  calls = [];
  await scheduledCrypto(env, t + 5 * 60 * 60_000);
  assert.equal(calls.length, 0, '关闭后不跑');
  const bad = await cryptoApi(new Request('https://x/api/crypto/auto-sync', { method: 'PUT', body: '{"interval":7}' }), env, '/api/crypto/auto-sync').catch(
    (e) => e,
  );
  assert.equal(bad.status, 400);
});
