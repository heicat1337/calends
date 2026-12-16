// 链上收款：把 BTC/LTC/ETH/SOL 地址收到的原生币按上链时的美元价记成本，再用卖出记录算已实现/未实现盈亏。
// 这里只放纯计算（解析链上接口返回、成本匹配），浏览器和 Worker 共用；抓取与存储在 worker/crypto.ts。

export const CRYPTO_CHAINS = ['BTC', 'LTC', 'ETH', 'SOL'] as const;
export type CryptoChain = (typeof CRYPTO_CHAINS)[number];
export type CostMethod = 'fifo' | 'avg';

/** 各链最小单位的小数位：聪、利特、wei、lamport */
export const CHAIN_DECIMALS: Record<CryptoChain, number> = { BTC: 8, LTC: 8, ETH: 18, SOL: 9 };
/** 价格交易对（USDT 计价，按 1:1 视作美元） */
export const CHAIN_SYMBOL: Record<CryptoChain, string> = { BTC: 'BTCUSDT', LTC: 'LTCUSDT', ETH: 'ETHUSDT', SOL: 'SOLUSDT' };

/** 自动同步频率可选值（分钟）；0 表示关闭。定时任务每 15 分钟检查一次，所以最短 15 分钟 */
export const SYNC_INTERVALS = [0, 15, 30, 60, 180, 360, 720, 1440] as const;
export type SyncInterval = (typeof SYNC_INTERVALS)[number];
export const DEFAULT_SYNC_INTERVAL: SyncInterval = 60;
export interface AutoSync {
  interval: SyncInterval;
  /** 上次自动同步开始的时间（毫秒）；从没运行过时没有 */
  lastRun?: number;
}
/**
 * 这一轮定时任务是否该自动同步：关闭时不跑；从没跑过就跑；否则距上次满一个间隔才跑。
 * 留 1 分钟余量，免得定时器早触发几秒就错过这一轮、拖到下一刻钟。
 */
export function autoSyncDue(cfg: AutoSync, now: number): boolean {
  if (!cfg.interval) return false;
  if (cfg.lastRun == null || cfg.lastRun > now) return true;
  return now - cfg.lastRun >= cfg.interval * 60_000 - 60_000;
}

export const isChain = (v: unknown): v is CryptoChain => typeof v === 'string' && (CRYPTO_CHAINS as readonly string[]).includes(v);

/** 地址格式粗检：只挡住明显贴错链的情况，真正是否存在以链上接口为准 */
export function validAddress(chain: CryptoChain, address: string): boolean {
  const a = address.trim();
  if (chain === 'ETH') return /^0x[0-9a-fA-F]{40}$/.test(a);
  // Solana 地址是 32 字节公钥的 base58，32–44 个字符
  if (chain === 'SOL') return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
  if (chain === 'BTC') return /^(bc1[02-9ac-hj-np-z]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a);
  return /^(ltc1[02-9ac-hj-np-z]{11,87}|[LM3][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a);
}

/**
 * 按地址格式猜是哪条链，用于粘贴地址时自动切换。格式能同时对上几条链时（如 3 开头的 BTC/LTC 地址，
 * 或长度落在 Solana 范围里的 base58），优先保留当前选择，否则按 ETH、BTC、LTC、SOL 的顺序取第一条；都对不上返回 null
 */
export function detectChain(address: string, current?: CryptoChain): CryptoChain | null {
  const fits = (['ETH', 'BTC', 'LTC', 'SOL'] as const).filter((c) => validAddress(c, address));
  if (current && fits.includes(current)) return current;
  return fits[0] ?? null;
}

/** 按交易添加时的交易 ID 格式粗检：SOL 是 64 字节签名的 base58（约 87–88 个字符），比特币系是 64 位十六进制，ETH 是 0x 加 64 位十六进制 */
export function validTxid(chain: CryptoChain, txid: string): boolean {
  const s = txid.trim();
  if (chain === 'SOL') return /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s);
  if (chain === 'ETH') return /^0x[0-9a-fA-F]{64}$/.test(s);
  return /^[0-9a-fA-F]{64}$/.test(s);
}

/** 同一地址比较：ETH 不分大小写，比特币系的 base58 区分大小写、bech32 统一小写；SOL 是 base58，区分大小写 */
export const addressKey = (chain: CryptoChain, a: string) =>
  chain === 'ETH' || ((chain === 'BTC' || chain === 'LTC') && /^(bc1|ltc1)/i.test(a)) ? a.toLowerCase() : a;

/** 最小单位整数（字符串，可能超出安全整数）→ 十进制字符串，不经过浮点 */
export function fromUnits(raw: string | number | bigint, decimals: number): string {
  let v = BigInt(raw);
  const neg = v < 0n;
  if (neg) v = -v;
  const s = v.toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return `${neg ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
}

/** 一条链上流水：某地址在某笔交易里的净收入（in）或净转出（out） */
export interface CryptoTx {
  chain: CryptoChain;
  address: string;
  txid: string;
  /** 上链时间，Unix 秒 */
  ts: number;
  dir: 'in' | 'out';
  /** 十进制字符串；转出不含网络费 */
  amount: string;
  fee: string;
  /** 收入时为付款方地址，转出时为收款方地址；用于判断是不是自己地址之间互转 */
  counterparties: string[];
  /** 上链那一分钟的美元单价；查不到时为 null，不能当作 0 */
  price: string | null;
  priceSrc: string | null;
  note: string;
}

export interface CryptoSale {
  id: string;
  chain: CryptoChain;
  ts: number;
  amount: string;
  /** 卖出单价（美元） */
  price: string;
  /** 手续费（美元） */
  fee: string;
  note: string;
}

export interface CryptoAddress {
  chain: CryptoChain;
  address: string;
  label: string;
  /** 历史是否已全部拉完 */
  complete: boolean;
  syncedAt: number | null;
}

// ---------------------------------------------------------------- 解析：mempool.space / litecoinspace（Esplora 格式）
interface EsploraTx {
  txid: string;
  fee?: number;
  status?: { confirmed?: boolean; block_time?: number };
  vin: Array<{ prevout?: { scriptpubkey_address?: string; value?: number } | null }>;
  vout: Array<{ scriptpubkey_address?: string; value?: number }>;
}

export function parseEsplora(chain: CryptoChain, address: string, txs: EsploraTx[]): Omit<CryptoTx, 'price' | 'priceSrc' | 'note'>[] {
  const d = CHAIN_DECIMALS[chain];
  const out: Omit<CryptoTx, 'price' | 'priceSrc' | 'note'>[] = [];
  for (const t of txs) {
    if (!t.status?.confirmed || !t.status.block_time) continue;
    const ins = t.vin.map((v) => v.prevout ?? {});
    const sent = ins.filter((p) => p.scriptpubkey_address === address).reduce((s, p) => s + BigInt(p.value ?? 0), 0n);
    const recv = t.vout.filter((o) => o.scriptpubkey_address === address).reduce((s, o) => s + BigInt(o.value ?? 0), 0n);
    const senders = [...new Set(ins.map((p) => p.scriptpubkey_address).filter((x): x is string => !!x && x !== address))];
    const receivers = [...new Set(t.vout.map((o) => o.scriptpubkey_address).filter((x): x is string => !!x && x !== address))];
    const net = recv - sent;
    const base = { chain, address, txid: t.txid, ts: t.status.block_time };
    if (net > 0n) out.push({ ...base, dir: 'in', amount: fromUnits(net, d), fee: '0', counterparties: senders });
    else if (net < 0n) {
      // 只有本地址出钱时网络费才算在这里；多方合资的交易无法拆分，整笔转出视为转给对方
      const fee = BigInt(t.fee ?? 0);
      const solo = senders.length === 0;
      const moved = solo ? -net - fee : -net;
      out.push({ ...base, dir: 'out', amount: fromUnits(moved > 0n ? moved : 0n, d), fee: solo ? fromUnits(fee, d) : '0', counterparties: receivers });
    }
  }
  return out;
}

// ---------------------------------------------------------------- 解析：Blockscout v2
interface BlockscoutTx {
  hash?: string;
  transaction_hash?: string;
  index?: number;
  status?: string;
  result?: string;
  success?: boolean;
  timestamp: string;
  value?: string;
  fee?: { value?: string } | null;
  from?: { hash?: string } | null;
  to?: { hash?: string } | null;
}

export function parseBlockscout(address: string, kind: 'tx' | 'internal', items: BlockscoutTx[]): Omit<CryptoTx, 'price' | 'priceSrc' | 'note'>[] {
  const me = address.toLowerCase();
  const out: Omit<CryptoTx, 'price' | 'priceSrc' | 'note'>[] = [];
  for (const t of items) {
    if (kind === 'tx' ? t.status !== 'ok' : t.success === false) continue;
    const from = (t.from?.hash ?? '').toLowerCase();
    const to = (t.to?.hash ?? '').toLowerCase();
    const value = BigInt(t.value ?? '0');
    const ts = Math.floor(Date.parse(t.timestamp) / 1000);
    if (!Number.isFinite(ts)) continue;
    const txid = kind === 'tx' ? t.hash! : `${t.transaction_hash}#i${t.index ?? 0}`;
    const base = { chain: 'ETH' as const, address, txid, ts };
    if (to === me && from !== me && value > 0n) out.push({ ...base, dir: 'in', amount: fromUnits(value, 18), fee: '0', counterparties: from ? [from] : [] });
    else if (kind === 'tx' && from === me)
      // 合约调用等转出 0 ETH 的交易也记下网络费
      out.push({ ...base, dir: 'out', amount: fromUnits(value, 18), fee: fromUnits(t.fee?.value ?? '0', 18), counterparties: to ? [to] : [] });
    else if (kind === 'internal' && from === me && value > 0n)
      out.push({ ...base, dir: 'out', amount: fromUnits(value, 18), fee: '0', counterparties: to ? [to] : [] });
  }
  return out;
}

// ---------------------------------------------------------------- 解析：Solana JSON-RPC getTransaction（encoding: json）
export interface SolanaTx {
  blockTime?: number | null;
  meta?: {
    err?: unknown;
    fee?: number;
    preBalances?: Array<number | string>;
    postBalances?: Array<number | string>;
    loadedAddresses?: { writable?: string[]; readonly?: string[] } | null;
  } | null;
  transaction?: { message?: { accountKeys?: string[] } };
}

/**
 * 按账户余额前后差算本地址在这笔交易里的 SOL 净额，只看原生 SOL，不看 SPL 代币。
 * 余额顺序是静态账户在前、再是地址查找表加载的可写与只读账户；第一个账户付网络费。
 * 失败的交易也会扣付费方的网络费，所以照样记下。质押奖励不在交易里，不会出现。
 */
export function parseSolana(address: string, items: Array<{ signature: string; tx: SolanaTx }>): Omit<CryptoTx, 'price' | 'priceSrc' | 'note'>[] {
  const out: Omit<CryptoTx, 'price' | 'priceSrc' | 'note'>[] = [];
  for (const { signature, tx } of items) {
    const m = tx.meta;
    if (!m || !tx.blockTime) continue;
    const keys = [...(tx.transaction?.message?.accountKeys ?? []), ...(m.loadedAddresses?.writable ?? []), ...(m.loadedAddresses?.readonly ?? [])];
    const pre = m.preBalances ?? [];
    const post = m.postBalances ?? [];
    const delta = keys.map((_, i) => BigInt(post[i] ?? 0) - BigInt(pre[i] ?? 0));
    const idx = keys.indexOf(address);
    if (idx < 0 || delta[idx] === 0n) continue;
    const net = delta[idx];
    const others = (sign: 1 | -1) => [...new Set(keys.filter((k, i) => k !== address && (sign > 0 ? delta[i] > 0n : delta[i] < 0n)))];
    const base = { chain: 'SOL' as const, address, txid: signature, ts: tx.blockTime };
    if (net > 0n) out.push({ ...base, dir: 'in', amount: fromUnits(net, 9), fee: '0', counterparties: others(-1) });
    else {
      // 本地址付网络费时，转出数量不含网络费；只付了网络费（含失败交易）记为转出 0
      const payer = idx === 0;
      const paid = payer ? BigInt(m.fee ?? 0) : 0n;
      // 同一笔里还收到了 SOL 时，净支出可能少于网络费，网络费按净支出封顶
      const fee = paid < -net ? paid : -net;
      out.push({ ...base, dir: 'out', amount: fromUnits(-net - fee, 9), fee: fromUnits(fee, 9), counterparties: others(1) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- 成本与盈亏
export interface Lot {
  tx: CryptoTx;
  amount: number;
  price: number | null;
  cost: number | null;
  left: number;
}

export interface SaleResult {
  sale: CryptoSale;
  proceeds: number;
  /** 匹配到的成本；所匹配的收款里有缺价格的时为 NaN */
  cost: number;
  pnl: number;
  /** 卖出时可用持仓不足的数量（卖出早于收款或多于收款） */
  short: number;
}

export interface ChainSummary {
  chain: CryptoChain;
  method: CostMethod;
  lots: Lot[];
  sales: SaleResult[];
  received: number;
  /** 所有外部收款的成本；有收款缺价格时为 NaN */
  cost: number;
  missingPrice: number;
  sold: number;
  realized: number;
  holding: number;
  holdingCost: number;
  /** 剩余持仓的单位成本（按所选的先进先出或平均成本）；没有持仓时为 null，有收款缺价格时为 NaN */
  holdingAvg: number | null;
  /** 卖出所得合计（已扣卖出手续费） */
  proceeds: number;
  /**
   * 摊薄成本，也就是回本价：(累计收款成本 − 卖出所得) ÷ 剩余持仓。剩余持仓都按这个价卖掉时总盈亏为 0。
   * 没有持仓时为 null；卖出所得已超过累计成本时为 0 或负数（已经回本）；有收款缺价格时为 NaN
   */
  diluted: number | null;
  /** 链上转给外部的数量（不含网络费），用来和卖出记录对账 */
  sentOut: number;
  fees: number;
  current: number | null;
  unrealized: number | null;
}

/** 是否是自己地址之间的互转：对方地址全都是已登记的同链地址 */
export function isInternal(tx: CryptoTx, own: Set<string>): boolean {
  return tx.counterparties.length > 0 && tx.counterparties.every((c) => own.has(addressKey(tx.chain, c)));
}

const num = (s: string | null) => (s == null || s === '' ? null : Number(s));

/**
 * 计算一条链的成本与盈亏。成本 = 外部收款数量 × 收款时单价；自有地址互转不算收入。
 * 卖出按 FIFO（先收先卖）或移动平均扣成本，只能匹配卖出时间之前的收款。
 */
export function summarize(
  chain: CryptoChain,
  txs: CryptoTx[],
  sales: CryptoSale[],
  ownAddresses: string[],
  method: CostMethod,
  current: number | null,
): ChainSummary {
  const own = new Set(ownAddresses.map((a) => addressKey(chain, a)));
  const mine = txs.filter((t) => t.chain === chain);
  const lots: Lot[] = mine
    .filter((t) => t.dir === 'in' && !isInternal(t, own))
    .sort((a, b) => a.ts - b.ts || a.txid.localeCompare(b.txid))
    .map((tx) => {
      const amount = Number(tx.amount);
      const price = num(tx.price);
      return { tx, amount, price, cost: price == null ? null : amount * price, left: amount };
    });
  const lotCost = (l: Lot, qty: number) => (l.price == null ? NaN : qty * l.price);
  const results: SaleResult[] = [];
  for (const sale of [...sales].filter((s) => s.chain === chain).sort((a, b) => a.ts - b.ts)) {
    let need = Number(sale.amount);
    const proceeds = need * Number(sale.price) - Number(sale.fee || 0);
    const avail = lots.filter((l) => l.tx.ts <= sale.ts && l.left > 1e-12);
    let cost = 0;
    if (method === 'avg') {
      const qty = avail.reduce((s, l) => s + l.left, 0);
      const take = Math.min(need, qty);
      const tot = avail.reduce((s, l) => s + lotCost(l, l.left), 0);
      cost = qty > 0 ? (tot / qty) * take : 0;
      const ratio = qty > 0 ? (qty - take) / qty : 0;
      for (const l of avail) l.left *= ratio;
      need -= take;
    } else {
      for (const l of avail) {
        if (need <= 1e-12) break;
        const take = Math.min(need, l.left);
        l.left -= take;
        need -= take;
        cost += lotCost(l, take);
      }
    }
    results.push({ sale, proceeds, cost, pnl: proceeds - cost, short: need > 1e-12 ? need : 0 });
  }
  const received = lots.reduce((s, l) => s + l.amount, 0);
  const missingPrice = lots.filter((l) => l.price == null).length;
  const holding = lots.reduce((s, l) => s + l.left, 0);
  const holdingCost = lots.reduce((s, l) => s + (l.left > 1e-12 ? lotCost(l, l.left) : 0), 0);
  const outs = mine.filter((t) => t.dir === 'out');
  const cost = lots.reduce((s, l) => s + (l.cost ?? NaN), 0);
  const proceeds = results.reduce((s, r) => s + r.proceeds, 0);
  const hasHolding = holding > 1e-12;
  return {
    chain,
    method,
    lots,
    sales: results,
    received,
    cost,
    missingPrice,
    sold: results.reduce((s, r) => s + Number(r.sale.amount), 0),
    realized: results.reduce((s, r) => s + r.pnl, 0),
    holding,
    holdingCost,
    holdingAvg: hasHolding ? holdingCost / holding : null,
    proceeds,
    diluted: hasHolding ? (cost - proceeds) / holding : null,
    sentOut: outs.filter((t) => !isInternal(t, own)).reduce((s, t) => s + Number(t.amount), 0),
    fees: outs.reduce((s, t) => s + Number(t.fee), 0),
    current,
    unrealized: current == null ? null : holding * current - holdingCost,
  };
}

/** 从一组 K 线（[开盘时间毫秒, 开盘价, ...]）里取某时刻所在那一分钟的开盘价 */
export function klineAt(klines: Array<[number, string, ...unknown[]]>, ts: number): string | null {
  const minute = Math.floor(ts / 60) * 60_000;
  let best: [number, string, ...unknown[]] | undefined;
  for (const k of klines) if (k[0] <= minute && (!best || k[0] > best[0])) best = k;
  // 交易所停机或该分钟没有成交时会缺 K 线，最多向前借 10 分钟
  return best && minute - best[0] <= 10 * 60_000 ? best[1] : null;
}
