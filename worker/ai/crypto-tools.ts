// 链上收款的 AI 工具：只读查询持仓、成本、盈亏、某段时间的收款、流水和卖出。没有写入工具：
// 地址、同步和卖出仍在链上收款页里操作。成本与盈亏和网页用同一个 summarize()，缺价格时给 null 并标 incomplete，不当成 0。
import { todayIn } from '../../shared/billing.ts';
import {
  addressKey,
  CRYPTO_CHAINS,
  isChain,
  isInternal,
  summarize,
  type ChainSummary,
  type CostMethod,
  type CryptoChain,
  type CryptoTx,
} from '../../shared/crypto.ts';
import { objectSchema as obj } from '../../shared/tool-schema.ts';
import { loadCrypto } from '../crypto.ts';
import { getSettings } from '../store.ts';
import type { Tool } from './tool-kit.ts';
import { round } from './tool-views.ts';

const DAY = '^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$';
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

/** 美元金额：算不出来（缺价格、缺现价）时是 null，不是 0 */
const usd = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : round(n));
/** 币的数量：去掉浮点尾巴，保留到 9 位小数（SOL 的最小单位） */
const qty = (n: number) => Math.round(n * 1e9) / 1e9;
const sum = (xs: Array<number | null>) => xs.reduce<number | null>((n, x) => (n == null || x == null ? null : n + x), 0);

function chainView(s: ChainSummary, complete: boolean) {
  const value = s.current == null ? null : s.holding * s.current;
  return {
    chain: s.chain,
    holding: qty(s.holding),
    current_price: usd(s.current),
    market_value: usd(value),
    holding_cost: usd(s.holdingCost),
    holding_avg_price: usd(s.holdingAvg),
    unrealized_pnl: usd(s.unrealized),
    realized_pnl: usd(s.realized),
    // 回本价：剩余持仓都按这个价卖出时总盈亏为 0；已经回本时是 null，看 recovered
    break_even_price: s.diluted == null || s.diluted <= 0 ? null : usd(s.diluted),
    recovered: s.diluted != null && s.diluted <= 0,
    received: qty(s.received),
    received_cost: usd(s.cost),
    receipts: s.lots.length,
    sold: qty(s.sold),
    sale_proceeds: usd(s.proceeds),
    sent_out: qty(s.sentOut),
    missing_price: s.missingPrice,
    /** 有收款缺价格时，成本和盈亏相关字段是 null */
    incomplete: s.missingPrice > 0 || s.current == null,
    history_complete: complete,
  };
}

export const get_crypto: Tool = {
  name: 'get_crypto',
  description:
    'Crypto receipts tracked from on-chain addresses (BTC, LTC, ETH, SOL), separate from subscriptions and the daily budget. Each external receipt is a cost lot priced in USD at its confirmation minute; recorded sales consume lots by FIFO (default) or average cost. Returns per-chain holding, current price, market value, holding cost and average, unrealized and realized P/L, break-even price, totals, and when from/to are given, receipts in that period (count, coin amount, USD value) plus the matching transactions and sales. All money is USD. A value that depends on a receipt without a price, or on an unavailable current price, is null with incomplete=true; never treat it as 0. Read only: addresses, sync and sales are managed on the Crypto page.',
  idempotent: true,
  inputSchema: obj({
    chain: { type: 'string', enum: [...CRYPTO_CHAINS], description: 'Only this chain; default all.' },
    from: { type: 'string', pattern: DAY, description: 'YYYY-MM-DD, inclusive, in the ledger time zone. Filters period receipts, transactions and sales.' },
    to: { type: 'string', pattern: DAY, description: 'YYYY-MM-DD, inclusive; default today.' },
    method: { type: 'string', enum: ['fifo', 'avg'], description: 'Cost method for holding cost and P/L; default fifo.' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Max transactions returned, newest first; default ${DEFAULT_LIMIT}.` },
  }),
  async run(a, ctx) {
    const [{ addresses, txs, sales, prices }, settings] = await Promise.all([loadCrypto(ctx.env), getSettings(ctx.env)]);
    const tz = settings.timezone;
    const today = todayIn(tz);
    const method: CostMethod = a.method === 'avg' ? 'avg' : 'fifo';
    const only = isChain(a.chain) ? a.chain : null;
    const from = typeof a.from === 'string' ? a.from : null;
    const to = typeof a.to === 'string' ? a.to : from ? today : null;
    const limit = Number.isInteger(a.limit) ? Math.min(MAX_LIMIT, Math.max(1, a.limit as number)) : DEFAULT_LIMIT;
    const day = (ts: number) => todayIn(tz, ts * 1000);
    const inPeriod = (ts: number) => (!from || day(ts) >= from) && (!to || day(ts) <= to);

    const chains = CRYPTO_CHAINS.filter((c) => (!only || c === only) && (addresses.some((x) => x.chain === c) || sales.some((s) => s.chain === c)));
    const own = new Map<CryptoChain, Set<string>>(chains.map((c) => [c, new Set(addresses.filter((x) => x.chain === c).map((x) => addressKey(c, x.address)))]));
    const summaries = chains.map((c) =>
      summarize(
        c,
        txs,
        sales,
        addresses.filter((x) => x.chain === c).map((x) => x.address),
        method,
        prices[c] ?? null,
      ),
    );
    const views = summaries.map((s) =>
      chainView(
        s,
        addresses.filter((x) => x.chain === s.chain).every((x) => x.complete),
      ),
    );
    const label = new Map(addresses.map((x) => [`${x.chain}:${x.address}`, x.label]));
    const kind = (x: CryptoTx) => {
      const internal = isInternal(x, own.get(x.chain) ?? new Set());
      return x.dir === 'in' ? (internal ? 'internal_in' : 'receipt') : internal ? 'internal_out' : 'send';
    };
    const shown = txs.filter((x) => chains.includes(x.chain) && inPeriod(x.ts)).sort((p, q) => q.ts - p.ts);
    const receipts = shown.filter((x) => kind(x) === 'receipt');
    const saleResults = new Map(summaries.flatMap((s) => s.sales.map((r) => [r.sale.id, r] as const)));

    return {
      today,
      timezone: tz,
      currency: 'USD',
      method,
      chains: views,
      totals: {
        market_value: usd(sum(views.map((v) => v.market_value))),
        unrealized_pnl: usd(sum(views.map((v) => v.unrealized_pnl))),
        realized_pnl: usd(sum(views.map((v) => v.realized_pnl))),
        holding_cost: usd(sum(views.map((v) => v.holding_cost))),
        received_cost: usd(sum(views.map((v) => v.received_cost))),
        missing_price: views.reduce((n, v) => n + v.missing_price, 0),
        incomplete: views.some((v) => v.incomplete),
      },
      ...(from
        ? {
            period: {
              from,
              to,
              receipts: chains.map((c) => {
                const mine = receipts.filter((x) => x.chain === c);
                const missing = mine.filter((x) => x.price == null).length;
                return {
                  chain: c,
                  count: mine.length,
                  amount: qty(mine.reduce((n, x) => n + Number(x.amount), 0)),
                  usd: missing ? null : usd(mine.reduce((n, x) => n + Number(x.amount) * Number(x.price), 0)),
                  missing_price: missing,
                };
              }),
            },
          }
        : {}),
      transactions_total: shown.length,
      transactions: shown.slice(0, limit).map((x) => ({
        chain: x.chain,
        date: day(x.ts),
        kind: kind(x),
        amount: Number(x.amount),
        price: x.price == null ? null : Number(x.price),
        usd: x.price == null ? null : usd(Number(x.amount) * Number(x.price)),
        price_source: x.priceSrc,
        address: label.get(`${x.chain}:${x.address}`) || x.address,
        ...(x.note ? { note: x.note } : {}),
        txid: x.txid,
      })),
      sales: sales
        .filter((s) => chains.includes(s.chain) && inPeriod(s.ts))
        .sort((p, q) => q.ts - p.ts)
        .map((s) => {
          const r = saleResults.get(s.id);
          return {
            id: s.id,
            chain: s.chain,
            date: day(s.ts),
            amount: Number(s.amount),
            price: Number(s.price),
            fee: Number(s.fee),
            proceeds: usd(r?.proceeds),
            pnl: usd(r?.pnl),
            ...(r && r.short > 0 ? { oversold: qty(r.short) } : {}),
            ...(s.note ? { note: s.note } : {}),
          };
        }),
      addresses: addresses
        .filter((x) => chains.includes(x.chain))
        .map((x) => ({
          chain: x.chain,
          label: x.label || null,
          address: x.address,
          history_complete: x.complete,
          synced: x.syncedAt ? new Date(x.syncedAt * 1000).toISOString() : null,
        })),
    };
  },
};

export const cryptoTools: Tool[] = [get_crypto];
