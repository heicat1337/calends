// 链上收款的抓取与存储。地址的交易历史从公开区块浏览器分页拉取，每笔按上链那一分钟的 K 线开盘价记美元单价。
// Cloudflare 免费套餐每次请求最多 50 个子请求，所以一次同步只做固定额度的工作，返回 pending 让前端接着调用，直到拉完、查完价。
import {
  addressKey,
  autoSyncDue,
  DEFAULT_SYNC_INTERVAL,
  SYNC_INTERVALS,
  type AutoSync,
  CHAIN_SYMBOL,
  isChain,
  klineAt,
  parseBlockscout,
  parseEsplora,
  parseSolana,
  validAddress,
  validTxid,
  type CryptoAddress,
  type CryptoChain,
  type CryptoSale,
  type CryptoTx,
  type SolanaTx,
} from '../shared/crypto.ts';
import { uid } from '../shared/billing.ts';
import { t } from '../shared/i18n.ts';
import type { Env } from './env.ts';
import { HttpError, readJson } from './http.ts';
import { getKv, putKv } from './store.ts';

/** 一次同步最多发出的外部请求数，留出余量给其他子请求 */
const BUDGET = 40;
const ESPLORA: Record<'BTC' | 'LTC', string> = { BTC: 'https://mempool.space/api', LTC: 'https://litecoinspace.org/api' };
const BLOCKSCOUT = 'https://eth.blockscout.com/api/v2';
// Solana RPC：默认用官方公共节点。它拒绝带 CF-Worker 头的请求，所以部署在 Cloudflare 上时用不了，
// 要在 SOLANA_RPC_URL 填自己的 RPC（地址里可以带密钥，报错只显示主机名）。
// 公共节点对 getTransaction 按 IP 限流，批量请求里每笔单独计数，同时到达的大约只放行 5 笔，
// 所以每页 10 笔，被限流的那几笔稍等后单独补查
const SOLANA_PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
const solanaRpc = (env: Env) => env.SOLANA_RPC_URL?.trim() || SOLANA_PUBLIC_RPC;
const SOLANA_PAGE = 10;
const SOLANA_RETRIES = 4;
/** 批量请求里被限流的那一笔 */
const LIMITED = Symbol('limited');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// 行情接口：data-api.binance.vision 是币安的公开行情域名，不受 api.binance.com 的地区限制
const KLINES = 'https://data-api.binance.vision/api/v3/klines';
const TICKER = 'https://data-api.binance.vision/api/v3/ticker/price';
// 币安上线前的历史价格：Coinbase 公开 K 线，无需密钥（BTC 约 2015 年起，LTC、ETH 约 2016 年起）
const COINBASE = 'https://api.exchange.coinbase.com';
const HEADERS = { accept: 'application/json', 'user-agent': 'calends' };

type Rec = Omit<CryptoTx, 'price' | 'priceSrc' | 'note'>;
interface Page {
  recs: Rec[];
  /** 下一页游标；null 表示已到最早 */
  next: unknown;
  /** 这一页里已经存过的交易数；不给时按 recs 去库里查 */
  seen?: number;
}
interface StreamState {
  back: unknown;
  done: boolean;
}
type Cursor = Record<string, StreamState>;

/** 本次额度用完：已做的部分照常保存，前端接着调用 */
class OutOfBudget extends Error {}
/** 上游限流：保存进度后告诉前端等多久再来 */
class RateLimited extends Error {
  readonly host: string;
  constructor(host: string) {
    super(host);
    this.host = host;
  }
}
/** 额度用完与限流都只是「这次先到这」，其他错误照常抛出 */
const pause = (e: unknown) => e instanceof OutOfBudget || e instanceof RateLimited;

class Budget {
  used = 0;
  readonly limit: number;
  constructor(limit = BUDGET) {
    this.limit = limit;
  }
  get left() {
    return this.limit - this.used;
  }
  /** GET JSON；missingOk 时 404 返回 null（按交易 ID 查询时表示「没有这笔」） */
  async json(url: string, missingOk = false): Promise<unknown> {
    if (this.used >= this.limit) throw new OutOfBudget();
    this.used++;
    const res = await fetch(url, { headers: HEADERS });
    if (missingOk && res.status === 404) return null;
    if (res.status === 429) throw new RateLimited(new URL(url).host);
    if (!res.ok) throw new HttpError(502, t('server.crypto.upstream', { status: res.status, host: new URL(url).host }));
    return res.json();
  }
  /**
   * JSON-RPC 2.0：多笔时发批量请求，单笔被限流时该位置返回 LIMITED；整次被限流时抛出，其他错误照常抛出。
   * 服务商不接受批量（返回单个错误对象而不是数组）时改为逐笔请求，每笔都计入额度。
   */
  async rpc<T>(url: string, calls: Array<{ method: string; params: unknown[] }>): Promise<Array<T | typeof LIMITED>> {
    const host = new URL(url).host;
    const one = (r: RpcReply<T> | undefined): T | typeof LIMITED => {
      if (r?.error?.code === 429) return LIMITED;
      if (r?.error) throw new HttpError(502, t('server.crypto.upstream', { status: r.error.code ?? 'error', host }));
      return r?.result as T;
    };
    if (calls.length === 1) {
      const d = await this.post(url, { jsonrpc: '2.0', id: 0, ...calls[0] });
      return [one((Array.isArray(d) ? d[0] : d) as RpcReply<T>)];
    }
    const items = await this.post(
      url,
      calls.map((c, id) => ({ jsonrpc: '2.0', id, ...c })),
    );
    if (!Array.isArray(items)) {
      const out: Array<T | typeof LIMITED> = [];
      for (const c of calls) out.push(...(await this.rpc<T>(url, [c])));
      return out;
    }
    return calls.map((_, id) => one((items as Array<RpcReply<T>>).find((x) => x.id === id)));
  }
  /** 发一次 JSON-RPC 请求，返回解析后的响应体；带 JSON 错误体的 4xx（如不支持批量）也交给调用方判断 */
  private async post(url: string, body: unknown): Promise<unknown> {
    if (this.used >= this.limit) throw new OutOfBudget();
    this.used++;
    const host = new URL(url).host;
    const res = await fetch(url, { method: 'POST', headers: { ...HEADERS, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (res.status === 429) throw new RateLimited(host);
    // 官方公共节点对 Cloudflare Worker 一律返回 403：提示配置自己的 RPC，而不是「稍后再试」
    if (res.status === 401 || res.status === 403) throw new HttpError(502, t('server.crypto.rpcBlocked', { host, status: res.status }));
    const data: unknown = await res.json().catch(() => undefined);
    if (data && typeof data === 'object' && res.status < 500) return data;
    throw new HttpError(502, t('server.crypto.upstream', { status: res.status, host }));
  }
}

interface RpcReply<T> {
  id?: number;
  result?: T;
  error?: { code?: number };
}

/**
 * 批量查 Solana 交易详情（与签名一一对应，查不到的为 null）。被限流的几笔稍等后单独补查；
 * 补查几次仍被限流就抛 RateLimited，调用方不能只拿到一部分。
 */
async function solanaTxs(b: Budget, rpc: string, signatures: string[]): Promise<Array<SolanaTx | null>> {
  const txs: Array<SolanaTx | null | typeof LIMITED> = signatures.map(() => LIMITED);
  for (let attempt = 0; ; attempt++) {
    const todo = txs.flatMap((x, i) => (x === LIMITED ? [i] : []));
    if (!todo.length) return txs as Array<SolanaTx | null>;
    if (attempt > SOLANA_RETRIES) throw new RateLimited(new URL(rpc).host);
    if (attempt > 0) await sleep(2000 * attempt);
    const got = await b.rpc<SolanaTx | null>(
      rpc,
      todo.map((i) => ({
        method: 'getTransaction',
        params: [signatures[i], { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 0 }],
      })),
    );
    todo.forEach((i, k) => (txs[i] = got[k] ?? null));
  }
}

/** 一条地址的数据流：比特币系一条，ETH 普通交易和内部交易各一条 */
function streams(env: Env, chain: CryptoChain, address: string, b: Budget): Record<string, (cursor: unknown) => Promise<Page>> {
  if (chain === 'SOL') {
    const rpc = solanaRpc(env);
    return {
      tx: async (cursor) => {
        const opts = { limit: SOLANA_PAGE, commitment: 'finalized', ...(cursor ? { before: String(cursor) } : {}) };
        const [sigs] = await b.rpc<Array<{ signature: string }>>(rpc, [{ method: 'getSignaturesForAddress', params: [address, opts] }]);
        if (sigs === LIMITED) throw new RateLimited(new URL(rpc).host);
        if (!sigs?.length) return { recs: [], next: null };
        // 已经存过的交易不再查详情：定时同步时最新一页通常全是旧交易，只花一次签名列表的请求
        const stored = await storedIds(
          env,
          'SOL',
          address,
          sigs.map((x) => x.signature),
        );
        const todo = sigs.filter((x) => !stored.has(x.signature));
        const txs = todo.length
          ? await solanaTxs(
              b,
              rpc,
              todo.map((x) => x.signature),
            )
          : [];
        // 已确认的交易查不到说明节点缺数据：整页报错，不能跳过后把游标往前推
        if (txs.some((x) => !x)) throw new HttpError(502, t('server.crypto.upstream', { status: 'null', host: new URL(rpc).host }));
        const recs = parseSolana(
          address,
          todo.map((x, i) => ({ signature: x.signature, tx: txs[i] as SolanaTx })),
        );
        return { recs, next: sigs.length >= SOLANA_PAGE ? sigs[sigs.length - 1].signature : null, seen: stored.size };
      },
    };
  }
  if (chain === 'ETH') {
    const page = (path: string, kind: 'tx' | 'internal') => async (cursor: unknown) => {
      const qs = cursor && typeof cursor === 'object' ? `?${new URLSearchParams(Object.entries(cursor).map(([k, v]) => [k, String(v)]))}` : '';
      const j = (await b.json(`${BLOCKSCOUT}/addresses/${address}/${path}${qs}`)) as { items?: unknown[]; next_page_params?: unknown };
      return { recs: parseBlockscout(address, kind, (j.items ?? []) as never), next: j.next_page_params ?? null };
    };
    return { tx: page('transactions', 'tx'), internal: page('internal-transactions', 'internal') };
  }
  return {
    tx: async (cursor) => {
      const items = (await b.json(`${ESPLORA[chain]}/address/${address}/txs/chain${cursor ? `/${String(cursor)}` : ''}`)) as Array<{ txid: string }>;
      return { recs: parseEsplora(chain, address, items as never), next: items.length >= 25 ? items[items.length - 1].txid : null };
    },
  };
}

const rowToTx = (r: Record<string, unknown>): CryptoTx => ({
  chain: r.chain as CryptoChain,
  address: r.address as string,
  txid: r.txid as string,
  ts: r.ts as number,
  dir: r.dir as 'in' | 'out',
  amount: r.amount as string,
  fee: r.fee as string,
  counterparties: JSON.parse((r.counterparties as string) || '[]') as string[],
  price: (r.price as string | null) ?? null,
  priceSrc: (r.price_src as string | null) ?? null,
  note: (r.note as string) ?? '',
});

async function insertRecs(env: Env, recs: Rec[]): Promise<number> {
  if (!recs.length) return 0;
  const sql = `INSERT INTO crypto_txs (chain, address, txid, dir, ts, amount, fee, counterparties) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (chain, address, txid, dir) DO NOTHING`;
  const res = await env.DB.batch(
    recs.map((r) => env.DB.prepare(sql).bind(r.chain, r.address, r.txid, r.dir, r.ts, r.amount, r.fee, JSON.stringify(r.counterparties.slice(0, 50)))),
  );
  return res.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}

/** 这些交易 ID 里哪些已经存过（任一方向） */
async function storedIds(env: Env, chain: string, address: string, ids: string[]): Promise<Set<string>> {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return new Set();
  const rows = await env.DB.prepare(`SELECT DISTINCT txid FROM crypto_txs WHERE chain = ? AND address = ? AND txid IN (${uniq.map(() => '?').join(',')})`)
    .bind(chain, address, ...uniq)
    .all<{ txid: string }>();
  return new Set(rows.results.map((r) => r.txid));
}

async function known(env: Env, chain: string, address: string, recs: Rec[]): Promise<number> {
  return (
    await storedIds(
      env,
      chain,
      address,
      recs.map((r) => r.txid),
    )
  ).size;
}

/** Coinbase K 线 [秒, 低, 高, 开, 收, 量]（新的在前）→ klineAt 用的 [毫秒, 开盘价]（旧的在前） */
const coinbaseCandles = (rows: unknown): Array<[number, string]> =>
  Array.isArray(rows) ? (rows as number[][]).map((c): [number, string] => [c[0] * 1000, String(c[3])]).sort((a, c) => a[0] - c[0]) : [];

/**
 * 补价格：按时间排序，一次取 1000 根币安 1 分钟 K 线覆盖附近的多笔。
 * 币安上线（2017 年）前的交易回退到 Coinbase：先取 300 根 1 分钟线（附近几笔共用），这一分钟没成交再看小时线。
 */
async function fillPrices(env: Env, chain: CryptoChain, b: Budget): Promise<number> {
  const rows = (
    await env.DB.prepare('SELECT address, txid, dir, ts FROM crypto_txs WHERE chain = ? AND price IS NULL AND price_src IS NULL ORDER BY ts LIMIT 500')
      .bind(chain)
      .all<{ address: string; txid: string; dir: string; ts: number }>()
  ).results;
  const product = `${COINBASE}/products/${chain}-USD/candles`;
  const iso = (ms: number) => new Date(ms).toISOString();
  let cb: { from: number; to: number; candles: Array<[number, string]> } | undefined;
  let filled = 0;
  let i = 0;
  while (i < rows.length && b.left > 0) {
    const start = Math.floor(rows[i].ts / 60) * 60_000 - 10 * 60_000;
    const klines = (await b.json(`${KLINES}?symbol=${CHAIN_SYMBOL[chain]}&interval=1m&startTime=${start}&limit=1000`)) as Array<[number, string]>;
    const end = klines.length ? klines[klines.length - 1][0] : start;
    const updates: D1PreparedStatement[] = [];
    let j = i;
    for (; j < rows.length && (j === i || rows[j].ts * 1000 <= end); j++) {
      const r = rows[j];
      let price = klines.length ? klineAt(klines, r.ts) : null;
      let src = price ? 'binance-1m' : null;
      if (!price) {
        const minute = Math.floor(r.ts / 60) * 60_000;
        if (!cb || minute < cb.from || minute > cb.to) {
          if (b.left < 2) break;
          const from = minute - 10 * 60_000;
          const to = from + 299 * 60_000;
          cb = { from: from + 10 * 60_000, to, candles: coinbaseCandles(await b.json(`${product}?granularity=60&start=${iso(from)}&end=${iso(to)}`)) };
        }
        price = klineAt(cb.candles, r.ts);
        if (price) src = 'coinbase-1m';
        else {
          if (b.left < 1) break;
          const hours = coinbaseCandles(await b.json(`${product}?granularity=3600&start=${iso(minute - 3 * 3_600_000)}&end=${iso(minute)}`));
          const last = hours.filter((h) => h[0] <= minute).pop();
          if (last) [price, src] = [last[1], 'coinbase-1h'];
        }
      }
      // 两个来源都查不到时记为 unavailable，不再反复重试，由用户手动填写
      updates.push(
        env.DB.prepare('UPDATE crypto_txs SET price = ?, price_src = ? WHERE chain = ? AND address = ? AND txid = ? AND dir = ?').bind(
          price,
          src ?? 'unavailable',
          chain,
          r.address,
          r.txid,
          r.dir,
        ),
      );
      if (price) filled++;
    }
    if (updates.length) await env.DB.batch(updates);
    i = j;
  }
  return filled;
}

async function getAddress(env: Env, chain: CryptoChain, address: string) {
  const row = await env.DB.prepare('SELECT * FROM crypto_addresses WHERE chain = ? AND address = ?').bind(chain, address).first<Record<string, unknown>>();
  if (!row) throw new HttpError(404, t('server.crypto.noAddress'));
  return row;
}

/**
 * 同步一条地址：先看最新几页有没有新交易（遇到已存过的就停），再接着往前补没拉完的历史，最后补价格。
 * 历史拉完后不会再从头翻，所以重复调用只拉增量。返回 pending 时前端再调一次；limit 是本次最多的外部请求数。
 */
async function sync(env: Env, chain: CryptoChain, address: string, limit = BUDGET) {
  const row = await getAddress(env, chain, address);
  const cursor: Cursor = row.cursor ? (JSON.parse(row.cursor as string) as Cursor) : {};
  const b = new Budget(limit);
  // 留几个请求给最后的补价格
  const reserve = Math.min(5, Math.floor(limit / 4));
  let added = 0;
  let skipped = false;
  let failure: unknown;
  let limited: string | undefined;
  try {
    for (const [name, fetchPage] of Object.entries(streams(env, chain, address, b))) {
      const st = (cursor[name] ??= { back: null, done: false });
      if (b.left <= reserve) {
        skipped = true;
        continue;
      }
      // 头部：从最新一页往前翻，遇到已经存过的交易就停
      let next: unknown = null;
      for (;;) {
        const page = await fetchPage(next);
        const seen = page.seen ?? (await known(env, chain, address, page.recs));
        added += await insertRecs(env, page.recs);
        if (page.next == null) {
          // 从最新一页连续翻到了最早一页：历史已全部拿到
          st.done = true;
          st.back = null;
          break;
        }
        if (seen > 0) {
          if (!st.done && st.back == null) st.back = page.next;
          break;
        }
        next = page.next;
        // 额度不够把新交易翻完：下次从这里接着往前补，已存的交易会被跳过
        if (b.left <= reserve) {
          st.back = page.next;
          st.done = false;
          break;
        }
      }
      // 历史：从上次停下的地方接着往前翻
      while (!st.done && st.back != null && b.left > reserve) {
        const page = await fetchPage(st.back);
        added += await insertRecs(env, page.recs);
        st.back = page.next ?? null;
        if (st.back == null) st.done = true;
      }
    }
  } catch (e) {
    // 先把已翻到的位置存下来再抛错，下次不用从头翻
    if (!pause(e)) failure = e;
    if (e instanceof RateLimited) limited = e.host;
  }
  const complete = Object.values(cursor).length > 0 && Object.values(cursor).every((s) => s.done);
  await env.DB.prepare('UPDATE crypto_addresses SET cursor = ?, complete = ?, synced_at = ? WHERE chain = ? AND address = ?')
    .bind(JSON.stringify(cursor), complete ? 1 : 0, Math.floor(Date.now() / 1000), chain, address)
    .run();
  if (failure) throw failure;
  let priced = 0;
  // 区块浏览器限流不影响查价（行情走另一个域名）
  if (b.left > 0) {
    try {
      priced = await fillPrices(env, chain, b);
    } catch (e) {
      if (!pause(e)) throw e;
      if (e instanceof RateLimited) limited = e.host;
    }
  }
  const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM crypto_txs WHERE chain = ? AND price IS NULL AND price_src IS NULL')
    .bind(chain)
    .first<{ n: number }>();
  return {
    added,
    priced,
    unpriced: left?.n ?? 0,
    complete,
    pending: !!limited || skipped || !complete || (left?.n ?? 0) > 0,
    /** 本次发出的外部请求数 */
    used: b.used,
    // 被限流时建议前端等待的秒数
    ...(limited ? { retryAfter: 20, limitedBy: limited } : {}),
  };
}

/** 定时同步每轮的外部请求上限：Cloudflare 免费套餐每次调用最多 50 个子请求，要给提醒和备份留余量 */
const AUTO_BUDGET = 20;
/** 定时同步时每个地址的请求上限，让多个地址轮流前进 */
const AUTO_PER_ADDRESS = 8;

/** 自动同步设置与上次运行时间：kv 里的独立键，不推进 kv.rev，也不进备份 */
const AUTO_KEY = 'cryptoAutoSync';
async function getAutoSync(env: Env): Promise<AutoSync> {
  const v = await getKv<Partial<AutoSync>>(env, AUTO_KEY);
  const interval = (SYNC_INTERVALS as readonly number[]).includes(v?.interval as number) ? (v!.interval as AutoSync['interval']) : DEFAULT_SYNC_INTERVAL;
  return { interval, ...(typeof v?.lastRun === 'number' ? { lastRun: v.lastRun } : {}) };
}

/** 定时任务每一轮都调用：没到设置的间隔就直接返回，到了再同步 */
export async function scheduledCrypto(env: Env, now: number): Promise<string[]> {
  const cfg = await getAutoSync(env);
  if (!autoSyncDue(cfg, now)) return [];
  // 先记下开始时间：这一轮中途出错也算跑过，不会每刻钟重试
  await putKv(env, AUTO_KEY, { ...cfg, lastRun: now });
  return scheduledCryptoSync(env);
}

/**
 * 定时增量同步：按上次同步时间从旧到新轮流处理地址，每个地址走与手动同步相同的增量逻辑。
 * 单个地址出错或被限流只记日志，不影响其他地址；用完本轮额度就停，下一轮接着从最久没同步的开始。
 */
export async function scheduledCryptoSync(env: Env): Promise<string[]> {
  const rows = (
    await env.DB.prepare('SELECT chain, address FROM crypto_addresses ORDER BY synced_at IS NOT NULL, synced_at, created_at').all<{
      chain: string;
      address: string;
    }>()
  ).results;
  const log: string[] = [];
  let left = AUTO_BUDGET;
  for (const r of rows) {
    if (left < 3 || !isChain(r.chain)) continue;
    const limit = Math.min(AUTO_PER_ADDRESS, left);
    try {
      const res = await sync(env, r.chain, r.address, limit);
      left -= res.used;
      if (res.added || res.priced) log.push(`${r.chain}:${r.address.slice(0, 8)} +${res.added} priced ${res.priced}`);
    } catch (e) {
      // 出错时不知道用了多少，按上限扣
      left -= limit;
      log.push(`${r.chain}:${r.address.slice(0, 8)} ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return log;
}

async function currentPrices(): Promise<Partial<Record<CryptoChain, number>>> {
  const out: Partial<Record<CryptoChain, number>> = {};
  await Promise.all(
    (Object.keys(CHAIN_SYMBOL) as CryptoChain[]).map(async (c) => {
      try {
        const res = await fetch(`${TICKER}?symbol=${CHAIN_SYMBOL[c]}`, { headers: HEADERS });
        const j = (await res.json()) as { price?: string };
        const p = Number(j.price);
        if (res.ok && p > 0) out[c] = p;
      } catch {
        /* 现价拿不到时不显示未实现盈亏，而不是当作 0 */
      }
    }),
  );
  return out;
}

/** 地址、全部流水、卖出和现价；网页接口和 AI 工具共用 */
export async function loadCrypto(env: Env) {
  const [a, tx, s] = await env.DB.batch([
    env.DB.prepare('SELECT chain, address, label, complete, synced_at FROM crypto_addresses ORDER BY chain, created_at'),
    env.DB.prepare('SELECT * FROM crypto_txs ORDER BY ts DESC'),
    env.DB.prepare('SELECT * FROM crypto_sales ORDER BY ts DESC'),
  ]);
  const addresses: CryptoAddress[] = (a.results as Array<Record<string, unknown>>).map((r) => ({
    chain: r.chain as CryptoChain,
    address: r.address as string,
    label: r.label as string,
    complete: !!r.complete,
    syncedAt: (r.synced_at as number | null) ?? null,
  }));
  const sales = (s.results as unknown as CryptoSale[]).map((r) => ({ ...r }));
  return { addresses, txs: (tx.results as Array<Record<string, unknown>>).map(rowToTx), sales, prices: await currentPrices() };
}

const decimal = (v: unknown, field: string, allowZero = true): string => {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  const n = Number(s);
  if (!/^\d+(\.\d+)?$/.test(s) || !Number.isFinite(n) || (!allowZero && n <= 0)) throw new HttpError(400, t('server.crypto.badNumber', { field }));
  return s;
};
const chainOf = (v: unknown): CryptoChain => {
  if (!isChain(v)) throw new HttpError(400, t('server.crypto.badChain'));
  return v;
};
const tsOf = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, t('server.crypto.badTime'));
  return n;
};
const text = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function saleFrom(b: Record<string, unknown>, id: string): CryptoSale {
  return {
    id,
    chain: chainOf(b.chain),
    ts: tsOf(b.ts),
    amount: decimal(b.amount, 'amount', false),
    price: decimal(b.price, 'price'),
    fee: decimal(b.fee ?? '0', 'fee'),
    note: text(b.note),
  };
}

// ---------------------------------------------------------------- 备份
/**
 * 完整备份里的链上收款部分（备份 v6 起）。卖出记录、手填的价格和备注只存在这里，链上流水虽然能重新同步，
 * 也一并带上：恢复后不用重新拉历史、重新查价，历史价格也和原来一致。地址带上同步游标和状态，恢复后接着增量同步。
 * 自动同步频率是运行配置，和其他运行配置一样不进备份；K 线价格缓存可以重建，也不带。
 */
export interface CryptoBackup {
  addresses: Array<{
    chain: CryptoChain;
    address: string;
    label: string;
    cursor: string | null;
    complete: boolean;
    syncedAt: number | null;
    createdAt: string;
  }>;
  txs: CryptoTx[];
  sales: CryptoSale[];
}

export async function exportCrypto(env: Env): Promise<CryptoBackup> {
  const [a, tx, s] = await env.DB.batch([
    env.DB.prepare('SELECT chain, address, label, cursor, complete, synced_at, created_at FROM crypto_addresses ORDER BY chain, created_at, address'),
    env.DB.prepare('SELECT * FROM crypto_txs ORDER BY chain, address, ts, txid, dir'),
    env.DB.prepare('SELECT id, chain, ts, amount, price, fee, note FROM crypto_sales ORDER BY ts, id'),
  ]);
  return {
    addresses: (a.results as Array<Record<string, unknown>>).map((r) => ({
      chain: r.chain as CryptoChain,
      address: r.address as string,
      label: (r.label as string) ?? '',
      cursor: (r.cursor as string | null) ?? null,
      complete: !!r.complete,
      syncedAt: (r.synced_at as number | null) ?? null,
      createdAt: r.created_at as string,
    })),
    txs: (tx.results as Array<Record<string, unknown>>).map(rowToTx),
    sales: s.results as unknown as CryptoSale[],
  };
}

/**
 * 读取备份里的链上收款部分。任何一条不合法就整份拒绝，而不是悄悄丢掉几笔：
 * 恢复是整体替换，少一笔收款或卖出，成本和盈亏就会算错。地址格式不按当前规则复查，免得规则收紧后旧备份恢复不了
 */
export function parseCryptoBackup(raw: unknown): CryptoBackup {
  const b = raw as Partial<CryptoBackup>;
  const fail = () => new Error(t('server.crypto.badBackup'));
  if (!b || typeof b !== 'object' || !Array.isArray(b.addresses) || !Array.isArray(b.txs) || !Array.isArray(b.sales)) throw fail();
  const str = (v: unknown, max = 200): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
  const dec = (v: unknown): v is string => typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) && Number.isFinite(Number(v));
  const ts = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
  const note = (v: unknown) => (typeof v === 'string' ? v.slice(0, 200) : '');
  const owned = new Set<string>();
  const addresses = b.addresses.map((a) => {
    if (!a || !isChain(a.chain) || !str(a.address) || owned.has(`${a.chain}:${a.address}`)) throw fail();
    if (a.cursor != null && typeof a.cursor !== 'string') throw fail();
    if (a.syncedAt != null && !ts(a.syncedAt)) throw fail();
    owned.add(`${a.chain}:${a.address}`);
    return {
      chain: a.chain,
      address: a.address,
      label: typeof a.label === 'string' ? a.label.slice(0, 60) : '',
      cursor: a.cursor ?? null,
      complete: !!a.complete,
      syncedAt: a.syncedAt ?? null,
      createdAt: typeof a.createdAt === 'string' && a.createdAt ? a.createdAt : new Date().toISOString().slice(0, 19).replace('T', ' '),
    };
  });
  const seen = new Set<string>();
  const txs = b.txs.map((x) => {
    const key = x && `${x.chain}:${x.address}:${x.txid}:${x.dir}`;
    if (
      !x ||
      !isChain(x.chain) ||
      !owned.has(`${x.chain}:${x.address}`) ||
      !str(x.txid, 200) ||
      (x.dir !== 'in' && x.dir !== 'out') ||
      seen.has(key) ||
      !ts(x.ts) ||
      !dec(x.amount) ||
      !dec(x.fee) ||
      !Array.isArray(x.counterparties) ||
      !x.counterparties.every((c) => typeof c === 'string') ||
      (x.price != null && !dec(x.price)) ||
      (x.priceSrc != null && typeof x.priceSrc !== 'string')
    )
      throw fail();
    seen.add(key);
    return { ...x, counterparties: x.counterparties.slice(0, 50), price: x.price ?? null, priceSrc: x.priceSrc ?? null, note: note(x.note) };
  });
  const ids = new Set<string>();
  const sales = b.sales.map((x) => {
    if (!x || !str(x.id, 64) || ids.has(x.id) || !isChain(x.chain) || !ts(x.ts) || !dec(x.amount) || Number(x.amount) <= 0 || !dec(x.price) || !dec(x.fee))
      throw fail();
    ids.add(x.id);
    return { id: x.id, chain: x.chain, ts: x.ts, amount: x.amount, price: x.price, fee: x.fee, note: note(x.note) };
  });
  return { addresses, txs, sales };
}

/** 恢复语句：整体替换三张表，和账本在同一个事务里执行，失败时原数据不变 */
export function restoreCryptoStmts(env: Env, b: CryptoBackup): D1PreparedStatement[] {
  return [
    env.DB.prepare('DELETE FROM crypto_txs'),
    env.DB.prepare('DELETE FROM crypto_sales'),
    env.DB.prepare('DELETE FROM crypto_addresses'),
    ...b.addresses.map((a) =>
      env.DB.prepare('INSERT INTO crypto_addresses (chain, address, label, cursor, complete, synced_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
        a.chain,
        a.address,
        a.label,
        a.cursor,
        a.complete ? 1 : 0,
        a.syncedAt,
        a.createdAt,
      ),
    ),
    ...b.txs.map((x) =>
      env.DB.prepare(
        'INSERT INTO crypto_txs (chain, address, txid, dir, ts, amount, fee, counterparties, price, price_src, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(x.chain, x.address, x.txid, x.dir, x.ts, x.amount, x.fee, JSON.stringify(x.counterparties), x.price, x.priceSrc, x.note),
    ),
    ...b.sales.map((x) =>
      env.DB.prepare('INSERT INTO crypto_sales (id, chain, ts, amount, price, fee, note) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
        x.id,
        x.chain,
        x.ts,
        x.amount,
        x.price,
        x.fee,
        x.note,
      ),
    ),
  ];
}

/**
 * 按交易签名补一笔：只查这一笔，不翻地址历史，适合公共 RPC 限流严重的 SOL。
 * 入库方式与同步相同（同一笔不会重复），之后顺带补价格。
 */
/**
 * 按交易 ID 查一笔，解析出本地址在这笔里的流水；查不到或还没确认时返回 null。
 * 比特币系查 Esplora 的 /tx，ETH 查 Blockscout 的交易和它的内部转账，SOL 查 RPC 的 getTransaction。
 */
async function lookupTx(env: Env, b: Budget, chain: CryptoChain, address: string, txid: string): Promise<Rec[] | null> {
  if (chain === 'SOL') {
    const [tx] = await solanaTxs(b, solanaRpc(env), [txid]);
    return tx ? parseSolana(address, [{ signature: txid, tx }]) : null;
  }
  if (chain === 'ETH') {
    const tx = (await b.json(`${BLOCKSCOUT}/transactions/${txid}`, true)) as { hash?: string; timestamp?: string | null } | null;
    // 还在内存池里的交易没有时间戳
    if (!tx?.hash || !tx.timestamp) return null;
    const recs = parseBlockscout(address, 'tx', [tx as never]);
    let qs = '';
    for (;;) {
      const j = (await b.json(`${BLOCKSCOUT}/transactions/${tx.hash}/internal-transactions${qs}`)) as {
        items?: unknown[];
        next_page_params?: Record<string, unknown> | null;
      };
      recs.push(...parseBlockscout(address, 'internal', (j.items ?? []) as never));
      if (!j.next_page_params) break;
      qs = `?${new URLSearchParams(Object.entries(j.next_page_params).map(([k, v]) => [k, String(v)]))}`;
    }
    return recs;
  }
  const tx = (await b.json(`${ESPLORA[chain]}/tx/${txid.toLowerCase()}`, true)) as { status?: { confirmed?: boolean } } | null;
  if (!tx?.status?.confirmed) return null;
  return parseEsplora(chain, address, [tx as never]);
}

/**
 * 按交易 ID 补一笔：只查这一笔，不翻地址历史。适合限流严重的 SOL，也适合只想记某几笔的情况。
 * 入库方式与同步相同（同一笔不会重复），之后顺带补价格。
 */
async function addByTxid(env: Env, chain: CryptoChain, address: string, txid: string) {
  if (!validTxid(chain, txid)) throw new HttpError(400, t('server.crypto.badTxid'));
  await getAddress(env, chain, address);
  const b = new Budget();
  let recs: Rec[] | null;
  try {
    recs = await lookupTx(env, b, chain, address, txid.trim());
  } catch (e) {
    if (e instanceof RateLimited) throw new HttpError(429, t('server.crypto.limited', { host: e.host }));
    // 内部转账分页太多、额度用完：不能只记一部分
    if (e instanceof OutOfBudget) throw new HttpError(502, t('server.crypto.upstream', { status: 'budget', host: new URL(BLOCKSCOUT).host }));
    throw e;
  }
  // 查不到：交易 ID 不对，或交易还没确认
  if (!recs) throw new HttpError(404, t('server.crypto.txNotFound'));
  if (!recs.length) throw new HttpError(422, t('server.crypto.txUnrelated'));
  const added = await insertRecs(env, recs);
  let priced = 0;
  try {
    priced = await fillPrices(env, chain, b);
  } catch {
    // 交易已入库；查价失败（限流或行情接口出错）只是这笔暂缺价格，列表里会标出，下次同步或再加一笔时会补
  }
  return { added, existed: recs.length - added, priced };
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

/** /api/crypto/*：只在登录后由 worker/index.ts 调用；不匹配时返回 undefined */
export async function cryptoApi(req: Request, env: Env, path: string): Promise<Response | undefined> {
  const method = req.method;
  if (path === '/api/crypto' && method === 'GET') return json({ ...(await loadCrypto(env)), autoSync: await getAutoSync(env) });

  if (path === '/api/crypto/auto-sync' && method === 'PUT') {
    const b = await readJson<Record<string, unknown>>(req);
    if (!(SYNC_INTERVALS as readonly unknown[]).includes(b.interval)) throw new HttpError(400, t('server.crypto.badInterval'));
    const next = { ...(await getAutoSync(env)), interval: b.interval as AutoSync['interval'] };
    await putKv(env, AUTO_KEY, next);
    return json(next);
  }

  if (path === '/api/crypto/addresses') {
    const b = await readJson<Record<string, unknown>>(req);
    const chain = chainOf(b.chain);
    const address = text(b.address, 120);
    if (method === 'POST') {
      if (!validAddress(chain, address)) throw new HttpError(400, t('server.crypto.badAddress'));
      const dup = (await env.DB.prepare('SELECT address FROM crypto_addresses WHERE chain = ?').bind(chain).all<{ address: string }>()).results.some(
        (r) => addressKey(chain, r.address) === addressKey(chain, address),
      );
      if (dup) throw new HttpError(409, t('server.crypto.duplicate'));
      await env.DB.prepare('INSERT INTO crypto_addresses (chain, address, label) VALUES (?, ?, ?)').bind(chain, address, text(b.label, 60)).run();
      return json({ ok: true }, 201);
    }
    await getAddress(env, chain, address);
    if (method === 'PATCH') {
      await env.DB.prepare('UPDATE crypto_addresses SET label = ? WHERE chain = ? AND address = ?').bind(text(b.label, 60), chain, address).run();
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM crypto_txs WHERE chain = ? AND address = ?').bind(chain, address),
        env.DB.prepare('DELETE FROM crypto_addresses WHERE chain = ? AND address = ?').bind(chain, address),
      ]);
      return json({ ok: true });
    }
  }

  if (path === '/api/crypto/sync' && method === 'POST') {
    const b = await readJson<Record<string, unknown>>(req);
    return json(await sync(env, chainOf(b.chain), text(b.address, 120)));
  }

  if (path === '/api/crypto/txs' && method === 'POST') {
    const b = await readJson<Record<string, unknown>>(req);
    return json(await addByTxid(env, chainOf(b.chain), text(b.address, 120), text(b.txid, 200)), 201);
  }

  if (path === '/api/crypto/txs' && method === 'PATCH') {
    const b = await readJson<Record<string, unknown>>(req);
    const chain = chainOf(b.chain);
    const key = [chain, text(b.address, 120), text(b.txid, 200), b.dir === 'out' ? 'out' : 'in'];
    const sets: string[] = [];
    const vals: unknown[] = [];
    if ('price' in b) {
      // 清空价格：重新交给同步去查
      if (b.price === null || b.price === '') sets.push('price = NULL, price_src = NULL');
      else {
        sets.push("price = ?, price_src = 'manual'");
        vals.push(decimal(b.price, 'price'));
      }
    }
    if ('note' in b) {
      sets.push('note = ?');
      vals.push(text(b.note));
    }
    if (!sets.length) throw new HttpError(400, t('server.invalidJson'));
    const r = await env.DB.prepare(`UPDATE crypto_txs SET ${sets.join(', ')} WHERE chain = ? AND address = ? AND txid = ? AND dir = ?`)
      .bind(...vals, ...key)
      .run();
    if (!r.meta.changes) throw new HttpError(404, t('server.crypto.noTx'));
    return json({ ok: true });
  }

  if (path === '/api/crypto/sales' && method === 'POST') {
    const s = saleFrom(await readJson<Record<string, unknown>>(req), uid());
    await env.DB.prepare('INSERT INTO crypto_sales (id, chain, ts, amount, price, fee, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(s.id, s.chain, s.ts, s.amount, s.price, s.fee, s.note)
      .run();
    return json(s, 201);
  }
  const sm = path.match(/^\/api\/crypto\/sales\/([\w-]+)$/);
  if (sm && method === 'PATCH') {
    const s = saleFrom(await readJson<Record<string, unknown>>(req), sm[1]);
    const r = await env.DB.prepare('UPDATE crypto_sales SET chain = ?, ts = ?, amount = ?, price = ?, fee = ?, note = ? WHERE id = ?')
      .bind(s.chain, s.ts, s.amount, s.price, s.fee, s.note, s.id)
      .run();
    if (!r.meta.changes) throw new HttpError(404, t('server.crypto.noSale'));
    return json(s);
  }
  if (sm && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM crypto_sales WHERE id = ?').bind(sm[1]).run();
    return json({ ok: true });
  }
  return undefined;
}
