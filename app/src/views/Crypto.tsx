import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SYNC_INTERVALS,
  type AutoSync,
  type SyncInterval,
  addressKey,
  CHAIN_DECIMALS,
  CRYPTO_CHAINS,
  isChain,
  isInternal,
  summarize,
  detectChain,
  validAddress,
  validTxid,
  type ChainSummary,
  type SaleResult,
  type CostMethod,
  type CryptoAddress,
  type CryptoChain,
  type CryptoSale,
  type CryptoTx,
} from '../../../shared/crypto.ts';
import { money } from '../../../shared/format.ts';
import { intlLocale, t } from '../../../shared/i18n.ts';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { Icon } from '../components/icons.tsx';
import { Seg } from '../components/inputs.tsx';
import { LoadFailed, Sheet } from '../components/overlays.tsx';
import { Cell, Group, Metric, MetricCards, Toolbar } from '../components/ui.tsx';
import { api, copyText, run, toast } from '../store.ts';
import { DatePicker } from '../components/DatePicker.tsx';

interface CryptoData {
  addresses: CryptoAddress[];
  txs: CryptoTx[];
  sales: CryptoSale[];
  prices: Partial<Record<CryptoChain, number>>;
  autoSync: AutoSync;
}
interface SyncResult {
  added: number;
  priced: number;
  unpriced: number;
  complete: boolean;
  pending: boolean;
  /** 上游限流：等这么多秒再继续 */
  retryAfter?: number;
  limitedBy?: string;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const USD = 'USD';
const usd = (n: number) => (Number.isFinite(n) ? money(n, USD) : '—');
const signed = (n: number | null) => (n == null || !Number.isFinite(n) ? '—' : `${n > 0 ? '+' : ''}${money(n, USD)}`);
const tone = (n: number | null) => (n == null || !Number.isFinite(n) || n === 0 ? undefined : { color: n > 0 ? 'var(--green)' : 'var(--red)' });
const coin = (n: number | string, chain: CryptoChain) =>
  `${Number(n).toLocaleString(intlLocale(), { maximumFractionDigits: chain === 'ETH' ? 6 : chain === 'SOL' ? 9 : 8 })} ${chain}`;
const when = (ts: number) => new Date(ts * 1000).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });
/** 交易按月分组时，行里只写几号几点，月份在分组标题里 */
const dayTime = (ts: number) => new Date(ts * 1000).toLocaleString(intlLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const monthOf = (ts: number) => toLocalParts(ts)[0].slice(0, 7);
const monthLabel = (month: string) => new Date(`${month}-01T00:00:00`).toLocaleDateString(intlLocale(), { year: 'numeric', month: 'long' });
/** 交易已按时间倒序，相邻同月的归到一组 */
function months(list: CryptoTx[]): Array<[string, CryptoTx[]]> {
  const out: Array<[string, CryptoTx[]]> = [];
  for (const x of list) {
    const m = monthOf(x.ts);
    if (out.at(-1)?.[0] === m) out.at(-1)![1].push(x);
    else out.push([m, [x]]);
  }
  return out;
}
const short = (s: string) => (s.length > 18 ? `${s.slice(0, 8)}…${s.slice(-6)}` : s);
/** Unix 秒 ↔ 本地日期「YYYY-MM-DD」与时刻「HH:MM」（按浏览器时区） */
const toLocalParts = (ts: number): [string, string] => {
  const d = new Date(ts * 1000);
  const iso = new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString();
  return [iso.slice(0, 10), iso.slice(11, 16)];
};
const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const fromLocalParts = (date: string, time: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [, h, min] = time.match(HHMM) ?? ['', '0', '0'];
  return Math.floor(new Date(y, m - 1, d, Number(h), Number(min)).getTime() / 1000);
};
const CORE_KEY = 'calends:crypto-core';
type CoreTargets = Partial<Record<CryptoChain, string>>;
/** 各链的底仓目标（长期持有、不打算卖的数量）只存在本机，与成本方法一样不进同步偏好 */
function useLocalCore(): [CoreTargets, (chain: CryptoChain, v: string | null) => void] {
  const [core, setCore] = useState<CoreTargets>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(CORE_KEY) ?? '{}') as Record<string, unknown>;
      return Object.fromEntries(Object.entries(raw).filter(([c, v]) => isChain(c) && typeof v === 'string' && Number(v) > 0)) as CoreTargets;
    } catch {
      return {};
    }
  });
  return [
    core,
    (chain, v) => {
      const next = { ...core };
      if (v == null) delete next[chain];
      else next[chain] = v;
      setCore(next);
      try {
        localStorage.setItem(CORE_KEY, JSON.stringify(next));
      } catch {
        /* 隐私模式 */
      }
    },
  ];
}
/**
 * 只存在本机的选择（成本方法、当前页签、交易筛选）：不进同步偏好，免得改动 MCP 的偏好清单。
 * 读到不认识的值（旧版本或手改）就用默认值
 */
function useLocalChoice<T extends string>(key: string, allowed: readonly T[], fallback: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return allowed.includes(raw as T) ? (raw as T) : fallback;
    } catch {
      return fallback;
    }
  });
  return [
    v,
    (next) => {
      setV(next);
      try {
        localStorage.setItem(key, next);
      } catch {
        /* 隐私模式 */
      }
    },
  ];
}

const TABS = ['hold', 'txs', 'sales', 'addr'] as const;
type Tab = (typeof TABS)[number];
const TX_FILTERS = ['in', 'all', 'missing'] as const;
type TxFilter = (typeof TX_FILTERS)[number];
const TX_CHAINS = ['all', ...CRYPTO_CHAINS] as const;
const txKey = (x: CryptoTx) => `${x.chain}:${x.address}:${x.txid}`;
const PAGE = 50;

/**
 * 链上收款：BTC/LTC/ETH/SOL 地址收款按上链时价记成本，记录卖出后算盈亏（美元计价）。
 * 持仓、交易、卖出、地址分成四页，各链只把持仓、市值和盈亏放在最前面，缺价格的收款可以一键筛出来补
 */
export function Crypto() {
  const [data, setData] = useState<CryptoData>();
  const [failed, setFailed] = useState(false);
  const [method, setMethod] = useLocalChoice<CostMethod>('calends:crypto-method', ['fifo', 'avg'], 'fifo');
  const [core, setCore] = useLocalCore();
  // 当前页签和交易筛选记在本机，刷新后回到上次看的地方
  const [tab, setTab] = useLocalChoice<Tab>('calends:crypto-tab', TABS, 'hold');
  const [txFilter, setTxFilter] = useLocalChoice<TxFilter>('calends:crypto-tx-filter', TX_FILTERS, 'in');
  const [savedChain, setTxChain] = useLocalChoice<CryptoChain | 'all'>('calends:crypto-tx-chain', TX_CHAINS, 'all');
  const [limit, setLimit] = useState(PAGE);
  const [coreOpen, setCoreOpen] = useState<CryptoChain>();
  const [autoOpen, setAutoOpen] = useState(false);
  const [syncing, setSyncing] = useState<string>();
  const [progress, setProgress] = useState<[number, number]>();
  const [addOpen, setAddOpen] = useState(false);
  const [addressOpen, setAddressOpen] = useState<CryptoAddress>();
  const [lookup, setLookup] = useState<CryptoAddress>();
  const [sale, setSale] = useState<CryptoSale | 'new'>();
  const [tx, setTx] = useState<CryptoTx>();
  const stop = useRef(false);

  const load = useCallback(async () => {
    try {
      setData(await api<CryptoData>('/api/crypto'));
      setFailed(false);
    } catch (e) {
      setFailed(true);
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  }, []);
  useEffect(() => {
    void load();
    return () => {
      stop.current = true;
    };
  }, [load]);

  /** 一条地址的同步分多次请求完成：每次服务端只做一小段（受子请求数限制），返回 pending 就接着来 */
  const syncOne = async (a: CryptoAddress) => {
    const key = `${a.chain}:${a.address}`;
    setSyncing(key);
    let added = 0;
    let priced = 0;
    try {
      let waits = 0;
      for (let i = 0; i < 500 && !stop.current; i++) {
        const r = await api<SyncResult>('/api/crypto/sync', { method: 'POST', body: JSON.stringify({ chain: a.chain, address: a.address }) });
        added += r.added;
        priced += r.priced;
        if (!r.pending) break;
        if (r.retryAfter) {
          // 连续被限流太多次就先停下，已拉到的数据都已保存，稍后再点同步会接着来
          if (++waits > 6) {
            toast(t('crypto.rateLimited', { host: r.limitedBy ?? '' }), 'error');
            break;
          }
          toast(t('crypto.waiting', { host: r.limitedBy ?? '', seconds: r.retryAfter }), { kind: 'info', id: 'crypto-wait' });
          await sleep(r.retryAfter * 1000);
          continue;
        }
        waits = 0;
        // 进度：中途刷新一次列表，让用户看到数据在进来
        if (i % 3 === 2) await load();
      }
      toast(t('crypto.synced', { label: a.label || short(a.address), added, priced }));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setSyncing(undefined);
      await load();
    }
  };
  const syncAll = async () => {
    const list = data?.addresses ?? [];
    try {
      for (const [i, a] of list.entries()) {
        if (stop.current) break;
        setProgress([i + 1, list.length]);
        await syncOne(a);
      }
    } finally {
      setProgress(undefined);
    }
  };

  const summaries = useMemo(() => {
    if (!data) return [];
    return CRYPTO_CHAINS.filter((c) => data.addresses.some((a) => a.chain === c) || data.sales.some((s) => s.chain === c)).map((c) =>
      summarize(
        c,
        data.txs,
        data.sales,
        data.addresses.filter((a) => a.chain === c).map((a) => a.address),
        method,
        data.prices[c] ?? null,
      ),
    );
  }, [data, method]);

  const total = (f: (s: ChainSummary) => number | null) => summaries.reduce<number | null>((n, s) => (n == null || f(s) == null ? null : n + f(s)!), 0);
  // 自有地址互转的判断和成本计算用同一套规则（shared/crypto.ts 的 addressKey、isInternal），列表和盈亏不会对不上
  const own = useMemo(() => {
    const m = new Map<CryptoChain, Set<string>>();
    for (const a of data?.addresses ?? []) m.set(a.chain, (m.get(a.chain) ?? new Set()).add(addressKey(a.chain, a.address)));
    return m;
  }, [data]);
  const isOwn = (x: CryptoTx) => isInternal(x, own.get(x.chain) ?? new Set());
  const lots = useMemo(() => summaries.flatMap((s) => s.lots), [summaries]);
  const lotKeys = useMemo(() => new Set(lots.map((l) => txKey(l.tx))), [lots]);
  const missingKeys = useMemo(() => new Set(lots.filter((l) => l.price == null).map((l) => txKey(l.tx))), [lots]);
  const missing = missingKeys.size;
  const txChains = CRYPTO_CHAINS.filter((c) => data?.txs.some((x) => x.chain === c));
  // 记住的币种已经没有交易（删了地址）或只剩一种币时，按全部显示，免得列表空着又看不到筛选
  const txChain = savedChain !== 'all' && txChains.length > 1 && txChains.includes(savedChain) ? savedChain : 'all';
  const rows = (data?.txs ?? []).filter(
    (x) =>
      (txChain === 'all' || x.chain === txChain) &&
      (txFilter === 'all' || (txFilter === 'missing' ? missingKeys.has(txKey(x)) : x.dir === 'in' && lotKeys.has(txKey(x)))),
  );

  /** 从持仓页的汇总跳到对应的明细：交易页按链或缺价格筛好 */
  const showTxs = (filter: TxFilter, chain: CryptoChain | 'all' = 'all') => {
    setTxFilter(filter);
    setTxChain(chain);
    setLimit(PAGE);
    setTab('txs');
  };
  const add = tab === 'sales' ? () => setSale('new') : () => setAddOpen(true);
  const addLabel = tab === 'sales' ? t('crypto.addSale') : t('crypto.addAddress');
  const missingNote = (s: ChainSummary) => <span style={{ color: 'var(--orange)' }}>{t('crypto.missingNote', { count: s.missingPrice })}</span>;

  if (failed && !data) return <LoadFailed onRetry={() => void load()} />;
  return (
    <>
      <Toolbar title={t('crypto.title')} sub={t('crypto.sub')} onAdd={add} addLabel={addLabel}>
        {data && (
          <Seg
            small
            value={tab}
            onChange={setTab}
            options={[
              ['hold', t('crypto.tab.hold')],
              ['txs', t('crypto.tab.txs')],
              ['sales', `${t('crypto.tab.sales')} ${data.sales.length}`],
              ['addr', `${t('crypto.tab.addr')} ${data.addresses.length}`],
            ]}
          />
        )}
        <button className="btn" disabled={!!syncing || !data?.addresses.length} onClick={() => void syncAll()}>
          <Icon name="download" />{' '}
          {syncing ? (progress && progress[1] > 1 ? `${t('crypto.syncing')} ${progress[0]}/${progress[1]}` : t('crypto.syncing')) : t('crypto.syncAll')}
        </button>
        <button className="btn primary d-only" onClick={add}>
          <Icon name="plus" /> {addLabel}
        </button>
      </Toolbar>
      <div className="page fade-in stack">
        {!data ? null : tab === 'hold' ? (
          <>
            <MetricCards>
              <Metric label={t('crypto.m.value')} value={usd(total((s) => (s.current == null ? null : s.holding * s.current)) ?? NaN)} />
              <Metric label={t('crypto.m.unrealized')} value={signed(total((s) => s.unrealized))} valueStyle={tone(total((s) => s.unrealized))} />
              <Metric label={t('crypto.m.realized')} value={signed(total((s) => s.realized))} valueStyle={tone(total((s) => s.realized))} />
              <Metric label={t('crypto.m.cost')} value={usd(total((s) => s.cost) ?? NaN)} />
            </MetricCards>

            {missing > 0 && (
              <Group>
                <Cell
                  label={<span style={{ color: 'var(--orange)' }}>{t('crypto.missingPrice', { count: missing })}</span>}
                  onClick={() => showTxs('missing')}
                />
              </Group>
            )}

            {summaries.length === 0 && (
              <Group foot={t('crypto.addressHint')}>
                <Cell label={t('crypto.noAddresses')} onClick={() => setAddOpen(true)}>
                  {t('crypto.addAddress')}
                </Cell>
              </Group>
            )}

            {summaries.map((s) => (
              <Group key={s.chain} title={s.chain}>
                <div className="crypto-chain-head">
                  <MetricCards inline>
                    <Metric
                      label={t('crypto.s.holding')}
                      value={coin(s.holding, s.chain)}
                      note={s.current == null ? undefined : t('crypto.s.value', { value: usd(s.holding * s.current) })}
                    />
                    <Metric
                      label={t('crypto.s.unrealized')}
                      value={signed(s.unrealized)}
                      valueStyle={tone(s.unrealized)}
                      note={`${t('crypto.s.current')} ${s.current == null ? t('crypto.s.noPrice') : usd(s.current)}`}
                    />
                    <Metric
                      label={t('crypto.s.cost')}
                      value={usd(s.holdingCost)}
                      note={s.holdingAvg == null ? undefined : t('crypto.s.avg', { price: usd(s.holdingAvg) })}
                    />
                    {/* 回本价：剩余持仓都按这个价卖出时总盈亏为 0，与成本方法无关 */}
                    <Metric
                      label={t('crypto.s.diluted')}
                      value={s.diluted == null ? '—' : s.diluted <= 0 ? t('crypto.s.recovered') : usd(s.diluted)}
                      note={s.diluted == null ? undefined : t('crypto.s.dilutedShort')}
                    />
                  </MetricCards>
                </div>
                {/* 累计收款成本不随卖出变化，持仓成本在上面按所选方法扣减 */}
                <Cell
                  label={t('crypto.s.received')}
                  sub={
                    s.missingPrice > 0
                      ? missingNote(s)
                      : `${t('crypto.s.receivedSub', { count: s.lots.length })} / ${t('crypto.s.receivedCost', { cost: usd(s.cost), price: usd(s.received > 0 ? s.cost / s.received : NaN) })}`
                  }
                  onClick={() => showTxs(s.missingPrice > 0 ? 'missing' : 'in', s.chain)}
                >
                  {coin(s.received, s.chain)}
                </Cell>
                <Cell
                  label={t('crypto.s.realized')}
                  sub={s.sales.length ? `${t('crypto.s.sold')} ${coin(s.sold, s.chain)} / ${t('crypto.s.soldSub', { amount: usd(s.proceeds) })}` : undefined}
                  onClick={() => setTab('sales')}
                >
                  <b style={tone(s.realized)}>{signed(s.realized)}</b>
                </Cell>
                <CoreCell chain={s.chain} holding={s.holding} target={core[s.chain]} onClick={() => setCoreOpen(s.chain)} />
                {s.sentOut > 0 && (
                  <Cell label={t('crypto.s.sentOut')} sub={t('crypto.s.sentOutSub')} onClick={() => showTxs('all', s.chain)}>
                    {coin(s.sentOut, s.chain)}
                  </Cell>
                )}
                {s.sales
                  .filter((r) => r.short > 0)
                  .map((r) => (
                    <Cell
                      key={r.sale.id}
                      label={<span style={{ color: 'var(--orange)' }}>{t('crypto.short', { amount: coin(r.short, s.chain) })}</span>}
                      onClick={() => setSale(r.sale)}
                    >
                      {when(r.sale.ts)}
                    </Cell>
                  ))}
              </Group>
            ))}

            {summaries.length > 0 && (
              <Group foot={t('crypto.method.hint')}>
                <Cell label={t('crypto.method.label')}>
                  <Seg
                    small
                    value={method}
                    onChange={setMethod}
                    options={[
                      ['fifo', t('crypto.method.fifo')],
                      ['avg', t('crypto.method.avg')],
                    ]}
                  />
                </Cell>
              </Group>
            )}
          </>
        ) : tab === 'txs' ? (
          <>
            <div className="crypto-filters">
              <Seg
                small
                value={txFilter}
                onChange={(v) => {
                  setTxFilter(v);
                  setLimit(PAGE);
                }}
                options={[
                  ['in', t('crypto.filter.in')],
                  ['all', t('crypto.filter.all')],
                  ['missing', missing ? `${t('crypto.filter.missing')} ${missing}` : t('crypto.filter.missing')],
                ]}
              />
              {txChains.length > 1 && (
                <Seg
                  small
                  value={txChain}
                  onChange={(v) => {
                    setTxChain(v);
                    setLimit(PAGE);
                  }}
                  options={[['all', t('crypto.allChains')] as [CryptoChain | 'all', string], ...txChains.map((c) => [c, c] as [CryptoChain, string])]}
                />
              )}
              <span className="crypto-count">{t('crypto.txs', { count: rows.length })}</span>
            </div>
            {rows.length === 0 && (
              <Group>
                <Cell label={t('crypto.noTxs')} />
              </Group>
            )}
            {/* 按月分组：月份右侧是这个月外部收款的美元合计，有缺价格的收款时不给不完整的合计，改为提示几笔缺价格 */}
            {months(rows.slice(0, limit)).map(([month, list], i, all) => {
              const income = rows.filter((x) => monthOf(x.ts) === month && x.dir === 'in' && !isOwn(x));
              const unpriced = income.filter((x) => x.price == null).length;
              const sum = income.reduce((n, x) => n + Number(x.amount) * Number(x.price), 0);
              return (
                <Group
                  key={month}
                  title={monthLabel(month)}
                  action={
                    income.length === 0 ? undefined : unpriced ? (
                      <small style={{ color: 'var(--orange)' }}>{t('crypto.missingNote', { count: unpriced })}</small>
                    ) : (
                      <small>{t('crypto.monthIn', { amount: usd(sum) })}</small>
                    )
                  }
                  foot={i === all.length - 1 && rows.length <= limit ? (txFilter === 'missing' ? t('crypto.priceHint') : t('crypto.txsFoot')) : undefined}
                >
                  {list.map((x) => {
                    const internal = isOwn(x);
                    const price = x.price == null ? null : Number(x.price);
                    // 普通收款不再重复标「收款」，只给转出和自有地址互转标出类型
                    const kind =
                      x.dir === 'in' ? (internal ? t('crypto.kind.internalIn') : '') : internal ? t('crypto.kind.internalOut') : t('crypto.kind.out');
                    return (
                      <Cell
                        key={`${x.address}:${x.txid}:${x.dir}`}
                        label={
                          <span
                            style={x.dir === 'in' && !internal ? { color: 'var(--green)' } : undefined}
                          >{`${x.dir === 'in' ? '+' : '−'}${coin(x.amount, x.chain)}`}</span>
                        }
                        sub={[dayTime(x.ts), kind, x.note].filter(Boolean).join(' / ')}
                        onClick={() => setTx(x)}
                      >
                        {price == null ? (
                          <span style={{ color: 'var(--orange)' }}>{t('crypto.noPriceShort')}</span>
                        ) : (
                          <span>
                            {usd(Number(x.amount) * price)}
                            <small style={{ display: 'block', opacity: 0.6 }}>@ {usd(price)}</small>
                          </span>
                        )}
                      </Cell>
                    );
                  })}
                </Group>
              );
            })}
            {rows.length > limit && (
              <Group>
                <Cell label={t('crypto.more', { count: rows.length - limit })} onClick={() => setLimit(limit + 200)} />
              </Group>
            )}
          </>
        ) : tab === 'sales' ? (
          <Group
            title={t('crypto.sales', { count: data.sales.length })}
            action={
              <button className="btn sm" onClick={() => setSale('new')}>
                <Icon name="plus" /> {t('crypto.addSale')}
              </button>
            }
            foot={t('crypto.salesFoot')}
          >
            {data.sales.length === 0 && <Cell label={t('crypto.noSales')} />}
            {data.sales.map((x) => {
              const r = summaries.find((s) => s.chain === x.chain)?.sales.find((y) => y.sale.id === x.id);
              return (
                <Cell
                  key={x.id}
                  label={`${coin(x.amount, x.chain)} @ ${usd(Number(x.price))}`}
                  sub={[when(x.ts), r ? t('crypto.s.soldSub', { amount: usd(r.proceeds) }) : '', x.note].filter(Boolean).join(' / ')}
                  onClick={() => setSale(x)}
                >
                  <b style={tone(r?.pnl ?? null)}>{signed(r?.pnl ?? null)}</b>
                </Cell>
              );
            })}
          </Group>
        ) : (
          <Group
            title={t('crypto.addresses', { count: data.addresses.length })}
            action={
              <button className="btn sm" onClick={() => setAddOpen(true)}>
                <Icon name="plus" /> {t('crypto.addAddress')}
              </button>
            }
            foot={t('crypto.addressesFoot')}
          >
            {data.addresses.length === 0 && <Cell label={t('crypto.noAddresses')} />}
            {data.addresses.map((a) => {
              const key = `${a.chain}:${a.address}`;
              return (
                <Cell
                  key={key}
                  label={`${a.chain} / ${a.label || short(a.address)}`}
                  sub={`${a.label ? `${short(a.address)} / ` : ''}${addressStatus(a, syncing === key)}`}
                  onClick={() => setAddressOpen(a)}
                />
              );
            })}
            {data.addresses.length > 0 && (
              <Cell
                label={t('crypto.auto.label')}
                sub={data.autoSync.lastRun ? t('crypto.auto.last', { time: when(Math.floor(data.autoSync.lastRun / 1000)) }) : t('crypto.auto.never')}
                onClick={() => setAutoOpen(true)}
              >
                {t(`crypto.auto.i${data.autoSync.interval}`)}
              </Cell>
            )}
          </Group>
        )}
      </div>
      {addOpen && <AddAddressSheet onClose={() => setAddOpen(false)} onSaved={load} />}
      {addressOpen && (
        <AddressSheet
          a={addressOpen}
          busy={syncing === `${addressOpen.chain}:${addressOpen.address}`}
          disabled={!!syncing}
          onClose={() => setAddressOpen(undefined)}
          onSync={() => void syncOne(addressOpen)}
          onLookup={() => {
            setLookup(addressOpen);
            setAddressOpen(undefined);
          }}
          onDelete={() =>
            void run(async () => {
              await api('/api/crypto/addresses', { method: 'DELETE', body: JSON.stringify({ chain: addressOpen.chain, address: addressOpen.address }) });
              setAddressOpen(undefined);
              await load();
            }, t('crypto.deleted'))
          }
        />
      )}
      {autoOpen && data && (
        <AutoSyncSheet
          value={data.autoSync.interval}
          onClose={() => setAutoOpen(false)}
          onSaved={async () => {
            await load();
            setAutoOpen(false);
          }}
        />
      )}
      {coreOpen && (
        <CoreSheet
          chain={coreOpen}
          value={core[coreOpen]}
          onClose={() => setCoreOpen(undefined)}
          onSave={(v) => {
            setCore(coreOpen, v);
            setCoreOpen(undefined);
          }}
        />
      )}
      {lookup && <TxidSheet a={lookup} onClose={() => setLookup(undefined)} onSaved={load} />}
      {sale && data && (
        <SaleSheet
          sale={sale === 'new' ? undefined : sale}
          chains={summaries.map((s) => s.chain)}
          // 新记一笔卖出时默认选当前还有持仓的第一条链
          defaultChain={summaries.find((s) => s.holding > 0)?.chain}
          preview={(draft) => {
            const others = data.sales.filter((x) => x.id !== draft.id);
            const addrs = data.addresses.filter((a) => a.chain === draft.chain).map((a) => a.address);
            const current = data.prices[draft.chain] ?? null;
            const before = summarize(draft.chain, data.txs, others, addrs, method, current);
            const after = summarize(draft.chain, data.txs, [...others, draft], addrs, method, current);
            return { holding: before.holding, current, result: after.sales.find((r) => r.sale.id === draft.id) };
          }}
          onClose={() => setSale(undefined)}
          onSaved={load}
        />
      )}
      {tx && <TxSheet tx={tx} onClose={() => setTx(undefined)} onSaved={load} />}
    </>
  );
}

const addressStatus = (a: CryptoAddress, busy: boolean) =>
  busy ? t('crypto.syncing') : a.syncedAt ? `${a.complete ? t('crypto.complete') : t('crypto.partial')} / ${when(a.syncedAt)}` : t('crypto.neverSynced');

/** 一个地址的详情：完整地址可复制，同步、按交易添加和删除都收在这里，列表行只显示名字和同步状态 */
function AddressSheet({
  a,
  busy,
  disabled,
  onClose,
  onSync,
  onLookup,
  onDelete,
}: {
  a: CryptoAddress;
  busy: boolean;
  disabled: boolean;
  onClose: () => void;
  onSync: () => void;
  onLookup: () => void;
  onDelete: () => void;
}) {
  return (
    <Sheet
      narrow
      title={`${a.chain} / ${a.label || short(a.address)}`}
      onClose={onClose}
      foot={
        <>
          <ConfirmButton onConfirm={onDelete} disabled={disabled} hint={t('crypto.deleteHint')}>
            {t('crypto.delete')}
          </ConfirmButton>
          <span className="grow" />
          <button className="btn" disabled={disabled} onClick={onLookup}>
            <Icon name="plus" /> {t('crypto.addTx')}
          </button>
          <button className="btn primary" disabled={disabled} onClick={onSync}>
            <Icon name="download" /> {busy ? t('crypto.syncing') : t('crypto.sync')}
          </button>
        </>
      }
    >
      <Group>
        <Cell label={t('crypto.address')} sub={<span style={{ wordBreak: 'break-all' }}>{a.address}</span>}>
          <button className="btn sm" onClick={() => void copyText(a.address, t('crypto.copied'))}>
            <Icon name="copy" /> {t('crypto.copy')}
          </button>
        </Cell>
        <Cell label={t('crypto.status')}>{addressStatus(a, busy)}</Cell>
      </Group>
    </Sheet>
  );
}

/** 自动同步频率：存在服务端，定时任务按它决定这一轮要不要拉新交易 */
function AutoSyncSheet({ value, onClose, onSaved }: { value: SyncInterval; onClose: () => void; onSaved: () => Promise<void> }) {
  const choose = (interval: SyncInterval) =>
    run(async () => {
      await api('/api/crypto/auto-sync', { method: 'PUT', body: JSON.stringify({ interval }) });
      await onSaved();
    }, t('crypto.auto.saved'));
  return (
    <Sheet narrow title={t('crypto.auto.title')} onClose={onClose}>
      <Group foot={t('crypto.auto.hint')}>
        {SYNC_INTERVALS.map((i) => (
          <button key={i} className="cell tap" onClick={() => void choose(i)}>
            <span className="cell-l">{t(`crypto.auto.i${i}`)}</span>
            <span className="cell-r">{i === value && <Icon name="check" />}</span>
          </button>
        ))}
      </Group>
    </Sheet>
  );
}

/** 底仓目标：剩余持仓超出的部分显示为可用于做 T 的数量，不足时显示还差多少 */
function CoreCell({ chain, holding, target, onClick }: { chain: CryptoChain; holding: number; target?: string; onClick: () => void }) {
  const goal = target == null ? null : Number(target);
  let sub: string | undefined;
  if (goal != null) {
    const diff = holding - goal;
    // 按最小单位比较，避免浮点误差把「正好」显示成极小的超出或不足
    const eps = 10 ** -CHAIN_DECIMALS[chain];
    sub =
      diff > eps
        ? t('crypto.core.over', { amount: coin(diff, chain) })
        : diff < -eps
          ? t('crypto.core.under', { amount: coin(-diff, chain) })
          : t('crypto.core.exact');
  }
  return (
    <Cell label={t('crypto.core.label')} sub={sub} onClick={onClick}>
      {goal == null ? t('crypto.core.unset') : coin(goal, chain)}
    </Cell>
  );
}

function CoreSheet({ chain, value, onClose, onSave }: { chain: CryptoChain; value?: string; onClose: () => void; onSave: (v: string | null) => void }) {
  const [amount, setAmount] = useState(value ?? '');
  const ok = /^\d+(\.\d+)?$/.test(amount.trim()) && Number(amount) > 0;
  return (
    <Sheet
      narrow
      title={t('crypto.core.title', { chain })}
      onClose={onClose}
      foot={
        <>
          {value != null && (
            <button className="btn" onClick={() => onSave(null)}>
              {t('crypto.core.clear')}
            </button>
          )}
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('crypto.cancel')}
          </button>
          <button className="btn primary" disabled={!ok} onClick={() => onSave(amount.trim())}>
            {t('crypto.save')}
          </button>
        </>
      }
    >
      <Group foot={t('crypto.core.hint')}>
        <Cell label={t('crypto.core.amount', { chain })}>
          <input autoFocus inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Cell>
      </Group>
    </Sheet>
  );
}

/** 按交易 ID 添加一笔：服务端只查这一笔，金额、时间和价格自动填写 */
function TxidSheet({ a, onClose, onSaved }: { a: CryptoAddress; onClose: () => void; onSaved: () => Promise<void> }) {
  const [txid, setTxid] = useState('');
  const [busy, setBusy] = useState(false);
  const ok = validTxid(a.chain, txid);
  const save = async () => {
    setBusy(true);
    try {
      const r = await api<{ added: number; existed: number; priced: number }>('/api/crypto/txs', {
        method: 'POST',
        body: JSON.stringify({ chain: a.chain, address: a.address, txid: txid.trim() }),
      });
      toast(r.added ? t('crypto.txAdded', { priced: r.priced }) : t('crypto.txExists'));
      await onSaved();
      onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      narrow
      title={t('crypto.addTxTitle')}
      onClose={onClose}
      foot={
        <>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('crypto.cancel')}
          </button>
          <button className="btn primary" disabled={!ok || busy} onClick={() => void save()}>
            {busy ? t('crypto.lookingUp') : t('crypto.lookup')}
          </button>
        </>
      }
    >
      <Group foot={txid && !ok ? t('crypto.badTxid', { chain: a.chain }) : t(a.chain === 'SOL' ? 'crypto.txidHintSol' : 'crypto.txidHint')}>
        <Cell label={t('crypto.address')}>
          {a.chain} / {a.label || short(a.address)}
        </Cell>
        <Cell label={t('crypto.txid')}>
          <input autoFocus value={txid} spellCheck={false} onChange={(e) => setTxid(e.target.value)} />
        </Cell>
      </Group>
    </Sheet>
  );
}

function AddAddressSheet({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const [chain, setChain] = useState<CryptoChain>('LTC');
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState('');
  const ok = validAddress(chain, address);
  const save = () =>
    run(async () => {
      await api('/api/crypto/addresses', { method: 'POST', body: JSON.stringify({ chain, address: address.trim(), label }) });
      await onSaved();
      onClose();
    }, t('crypto.added'));
  return (
    <Sheet
      narrow
      title={t('crypto.addAddress')}
      onClose={onClose}
      foot={
        <>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('crypto.cancel')}
          </button>
          <button className="btn primary" disabled={!ok} onClick={() => void save()}>
            {t('crypto.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Seg value={chain} onChange={setChain} options={CRYPTO_CHAINS.map((c) => [c, c])} />
        <Group foot={address && !ok ? t('crypto.badAddress', { chain }) : t('crypto.addressHint')}>
          <Cell label={t('crypto.address')}>
            <input
              autoFocus
              value={address}
              spellCheck={false}
              onChange={(e) => {
                setAddress(e.target.value);
                // 粘贴的地址能认出是哪条链就直接切过去，不用先选链再粘贴
                const detected = detectChain(e.target.value, chain);
                if (detected) setChain(detected);
              }}
            />
          </Cell>
          <Cell label={t('crypto.label')}>
            <input value={label} placeholder={t('crypto.labelPh')} onChange={(e) => setLabel(e.target.value)} />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}

interface SalePreview {
  /** 不含这笔卖出时的当前持仓 */
  holding: number;
  current: number | null;
  /** 加上这笔卖出后按所选成本方法算出的结果 */
  result?: SaleResult;
}

/**
 * 记录或编辑一笔卖出。只列出有地址或卖出记录的链；填数量和单价时就按所选成本方法预览盈亏，
 * 卖出数量超过当时可用的持仓会立刻提示，不用等保存后回持仓页才看到
 */
function SaleSheet({
  sale,
  chains,
  defaultChain,
  preview,
  onClose,
  onSaved,
}: {
  sale?: CryptoSale;
  chains: CryptoChain[];
  defaultChain?: CryptoChain;
  preview: (draft: CryptoSale) => SalePreview;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [chain, setChain] = useState<CryptoChain>(sale?.chain ?? defaultChain ?? chains[0] ?? 'LTC');
  const options = chains.includes(chain) ? chains : [...chains, chain];
  const [[date0, time0]] = useState(() => toLocalParts(sale?.ts ?? Math.floor(Date.now() / 1000)));
  const [date, setDate] = useState(date0);
  const [time, setTime] = useState(time0);
  const [amount, setAmount] = useState(sale?.amount ?? '');
  const [price, setPrice] = useState(sale?.price ?? '');
  const [fee, setFee] = useState(sale?.fee ?? '0');
  const [note, setNote] = useState(sale?.note ?? '');
  const n = (v: string) => /^\d+(\.\d+)?$/.test(v.trim());
  const ok = n(amount) && Number(amount) > 0 && n(price) && (fee.trim() === '' || n(fee)) && !!date && HHMM.test(time);
  const body = () => JSON.stringify({ chain, ts: fromLocalParts(date, time), amount: amount.trim(), price: price.trim(), fee: fee.trim() || '0', note });
  const draft: CryptoSale = {
    id: sale?.id ?? '__draft__',
    chain,
    ts: date && HHMM.test(time) ? fromLocalParts(date, time) : fromLocalParts(date0, time0),
    amount: n(amount) ? amount.trim() : '0',
    price: n(price) ? price.trim() : '0',
    fee: n(fee) ? fee.trim() : '0',
    note,
  };
  const p = preview(draft);
  const pnl = ok ? (p.result?.pnl ?? null) : null;
  const foot = !ok ? (
    t('crypto.saleHint')
  ) : (
    <>
      {t('crypto.saleTotal', { total: usd(Number(amount) * Number(price) - Number(fee || 0)) })}
      {pnl != null && (
        <>
          {' / '}
          {/* 匹配到缺价格的收款时成本是 NaN：说明原因，不显示成 0 也不悄悄省略 */}
          {Number.isFinite(pnl) ? (
            <span style={tone(pnl)}>{t('crypto.salePnl', { pnl: signed(pnl) })}</span>
          ) : (
            <span style={{ color: 'var(--orange)' }}>{t('crypto.salePnlMissing')}</span>
          )}
        </>
      )}
    </>
  );
  const save = () =>
    run(
      async () => {
        await api(sale ? `/api/crypto/sales/${sale.id}` : '/api/crypto/sales', { method: sale ? 'PATCH' : 'POST', body: body() });
        await onSaved();
        onClose();
      },
      sale ? t('crypto.saleSaved') : t('crypto.saleAdded'),
    );
  const remove = () =>
    run(async () => {
      await api(`/api/crypto/sales/${sale!.id}`, { method: 'DELETE' });
      await onSaved();
      onClose();
    }, t('crypto.deleted'));
  return (
    <Sheet
      narrow
      title={sale ? t('crypto.editSale') : t('crypto.addSale')}
      onClose={onClose}
      foot={
        <>
          {sale && (
            <ConfirmButton onConfirm={() => void remove()} hint={t('crypto.deleteSaleHint')}>
              {t('crypto.delete')}
            </ConfirmButton>
          )}
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('crypto.cancel')}
          </button>
          <button className="btn primary" disabled={!ok} onClick={() => void save()}>
            {t('crypto.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        {options.length > 1 && <Seg value={chain} onChange={setChain} options={options.map((c) => [c, c])} />}
        <Group foot={foot}>
          <Cell label={t('crypto.saleDate')}>
            <DatePicker value={date} onChange={(v) => v && setDate(v)} />
          </Cell>
          <Cell label={t('crypto.saleTime')}>
            <input className="num" inputMode="numeric" value={time} placeholder="14:30" onChange={(e) => setTime(e.target.value)} />
          </Cell>
          <Cell
            label={t('crypto.saleAmount', { chain })}
            sub={
              // 卖出早于收款或多于当时持仓时，这笔卖出会有一部分匹配不到收款，填的时候就提示
              ok && p.result && p.result.short > 0 ? (
                <span style={{ color: 'var(--orange)' }}>{t('crypto.short', { amount: coin(p.result.short, chain) })}</span>
              ) : (
                t('crypto.saleHolding', { amount: coin(p.holding, chain) })
              )
            }
          >
            <input className="num" inputMode="decimal" autoFocus value={amount} placeholder="0" onChange={(e) => setAmount(e.target.value)} />
          </Cell>
          <Cell
            label={t('crypto.salePrice')}
            sub={
              p.current == null ? undefined : (
                <button type="button" className="crypto-fill" onClick={() => setPrice(String(Math.round(p.current! * 100) / 100))}>
                  {t('crypto.useCurrent', { price: usd(p.current) })}
                </button>
              )
            }
          >
            <input className="num" inputMode="decimal" value={price} placeholder="0.00" onChange={(e) => setPrice(e.target.value)} />
          </Cell>
          <Cell label={t('crypto.saleFee')}>
            <input className="num" inputMode="decimal" value={fee} placeholder="0" onChange={(e) => setFee(e.target.value)} />
          </Cell>
          <Cell label={t('crypto.note')}>
            <input value={note} placeholder={t('crypto.notePh')} onChange={(e) => setNote(e.target.value)} />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}

function TxSheet({ tx, onClose, onSaved }: { tx: CryptoTx; onClose: () => void; onSaved: () => Promise<void> }) {
  const [price, setPrice] = useState(tx.price ?? '');
  const [note, setNote] = useState(tx.note);
  const valid = price.trim() === '' || /^\d+(\.\d+)?$/.test(price.trim());
  const save = () =>
    run(async () => {
      const patch: Record<string, unknown> = { chain: tx.chain, address: tx.address, txid: tx.txid, dir: tx.dir, note };
      if (price.trim() !== (tx.price ?? '')) patch.price = price.trim() || null;
      await api('/api/crypto/txs', { method: 'PATCH', body: JSON.stringify(patch) });
      await onSaved();
      onClose();
    }, t('crypto.txSaved'));
  const explorer =
    tx.chain === 'ETH'
      ? `https://eth.blockscout.com/tx/${tx.txid.split('#')[0]}`
      : tx.chain === 'SOL'
        ? `https://explorer.solana.com/tx/${tx.txid}`
        : `https://${tx.chain === 'BTC' ? 'mempool.space' : 'litecoinspace.org'}/tx/${tx.txid}`;
  return (
    <Sheet
      narrow
      title={`${tx.dir === 'in' ? '+' : '−'}${coin(tx.amount, tx.chain)}`}
      onClose={onClose}
      foot={
        <>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('crypto.cancel')}
          </button>
          <button className="btn primary" disabled={!valid} onClick={() => void save()}>
            {t('crypto.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group>
          <Cell label={t('crypto.time')}>{when(tx.ts)}</Cell>
          <Cell label={t('crypto.address')}>
            <span style={{ wordBreak: 'break-all' }}>{tx.address}</span>
          </Cell>
          <Cell
            label={t('crypto.tx')}
            sub={
              <a href={explorer} target="_blank" rel="noreferrer" style={{ wordBreak: 'break-all' }}>
                {short(tx.txid)}
              </a>
            }
          >
            <button className="btn sm" onClick={() => void copyText(tx.txid.split('#')[0], t('crypto.copied'))}>
              <Icon name="copy" /> {t('crypto.copy')}
            </button>
          </Cell>
          {Number(tx.fee) > 0 && <Cell label={t('crypto.networkFee')}>{coin(tx.fee, tx.chain)}</Cell>}
          <Cell label={t('crypto.priceSource')}>{tx.priceSrc ? t(`crypto.src.${tx.priceSrc}`) : '—'}</Cell>
        </Group>
        <Group foot={t('crypto.priceHint')}>
          <Cell label={t('crypto.unitPrice')}>
            <input
              className="num"
              inputMode="decimal"
              // 缺价格时点开就是来补价格的，直接把光标放进单价
              autoFocus={tx.price == null}
              value={price}
              placeholder={t('crypto.priceAuto')}
              onChange={(e) => setPrice(e.target.value)}
            />
          </Cell>
          <Cell label={t('crypto.value')}>{price.trim() && valid ? usd(Number(tx.amount) * Number(price)) : '—'}</Cell>
          <Cell label={t('crypto.note')}>
            <input value={note} placeholder={t('crypto.notePh')} onChange={(e) => setNote(e.target.value)} />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}
