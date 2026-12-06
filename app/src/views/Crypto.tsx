import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SYNC_INTERVALS,
  type AutoSync,
  type SyncInterval,
  CHAIN_DECIMALS,
  CRYPTO_CHAINS,
  isChain,
  summarize,
  validAddress,
  validTxid,
  type ChainSummary,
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
import { Seg, Toggle } from '../components/inputs.tsx';
import { LoadFailed, Sheet } from '../components/overlays.tsx';
import { Cell, Group, Metric, MetricCards, Toolbar } from '../components/ui.tsx';
import { api, run, toast } from '../store.ts';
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
const METHOD_KEY = 'calends:crypto-method';
/** 成本方法只存在本机：不进同步偏好，免得改动 MCP 的偏好清单 */
function useLocalMethod(): [CostMethod, (v: CostMethod) => void] {
  const [m, setM] = useState<CostMethod>(() => {
    try {
      return localStorage.getItem(METHOD_KEY) === 'avg' ? 'avg' : 'fifo';
    } catch {
      return 'fifo';
    }
  });
  return [
    m,
    (v) => {
      setM(v);
      try {
        localStorage.setItem(METHOD_KEY, v);
      } catch {
        /* 隐私模式 */
      }
    },
  ];
}

/** 链上收款：BTC/LTC/ETH/SOL 地址收款按上链时价记成本，记录卖出后算盈亏（美元计价） */
export function Crypto() {
  const [data, setData] = useState<CryptoData>();
  const [failed, setFailed] = useState(false);
  const [method, setMethod] = useLocalMethod();
  const [core, setCore] = useLocalCore();
  const [coreOpen, setCoreOpen] = useState<CryptoChain>();
  const [autoOpen, setAutoOpen] = useState(false);
  const [syncing, setSyncing] = useState<string>();
  const [addOpen, setAddOpen] = useState(false);
  const [lookup, setLookup] = useState<CryptoAddress>();
  const [sale, setSale] = useState<CryptoSale | 'new'>();
  const [tx, setTx] = useState<CryptoTx>();
  const [showAll, setShowAll] = useState(false);
  const [limit, setLimit] = useState(100);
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
    for (const a of data?.addresses ?? []) if (!stop.current) await syncOne(a);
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
  const own = useMemo(() => new Set((data?.addresses ?? []).map((a) => `${a.chain}:${a.address.toLowerCase()}`)), [data]);
  const lotKeys = useMemo(() => new Set(summaries.flatMap((s) => s.lots.map((l) => `${l.tx.chain}:${l.tx.address}:${l.tx.txid}`))), [summaries]);
  const rows = (data?.txs ?? []).filter((x) => showAll || (x.dir === 'in' && lotKeys.has(`${x.chain}:${x.address}:${x.txid}`)));

  if (failed && !data) return <LoadFailed onRetry={() => void load()} />;
  return (
    <>
      <Toolbar title={t('crypto.title')} sub={t('crypto.sub')} onAdd={() => setAddOpen(true)} addLabel={t('crypto.addAddress')}>
        <button className="btn d-only" disabled={!!syncing || !data?.addresses.length} onClick={() => void syncAll()}>
          <Icon name="download" /> {syncing ? t('crypto.syncing') : t('crypto.syncAll')}
        </button>
        <button className="btn primary d-only" onClick={() => setAddOpen(true)}>
          <Icon name="plus" /> {t('crypto.addAddress')}
        </button>
      </Toolbar>
      <div className="page fade-in stack">
        {!data ? null : (
          <>
            <MetricCards>
              <Metric label={t('crypto.m.cost')} value={usd(total((s) => s.cost) ?? NaN)} />
              <Metric label={t('crypto.m.realized')} value={signed(total((s) => s.realized))} valueStyle={tone(total((s) => s.realized))} />
              <Metric label={t('crypto.m.value')} value={usd(total((s) => (s.current == null ? null : s.holding * s.current)) ?? NaN)} />
              <Metric label={t('crypto.m.unrealized')} value={signed(total((s) => s.unrealized))} valueStyle={tone(total((s) => s.unrealized))} />
            </MetricCards>

            <Seg
              value={method}
              onChange={setMethod}
              options={[
                ['fifo', t('crypto.method.fifo')],
                ['avg', t('crypto.method.avg')],
              ]}
            />

            {summaries.map((s) => (
              <Group key={s.chain} title={s.chain} foot={s.missingPrice ? t('crypto.missingPrice', { count: s.missingPrice }) : undefined}>
                <Cell
                  label={t('crypto.s.received')}
                  sub={`${t('crypto.s.receivedSub', { count: s.lots.length })} / ${t('crypto.s.receivedCost', { cost: usd(s.cost), price: usd(s.received > 0 ? s.cost / s.received : NaN) })}`}
                >
                  {coin(s.received, s.chain)}
                </Cell>
                <Cell label={t('crypto.s.sold')} sub={s.sales.length ? t('crypto.s.soldSub', { amount: usd(s.proceeds) }) : undefined}>
                  {coin(s.sold, s.chain)}
                </Cell>
                <Cell label={t('crypto.s.realized')}>
                  <b style={tone(s.realized)}>{signed(s.realized)}</b>
                </Cell>
                <Cell label={t('crypto.s.holding')}>{coin(s.holding, s.chain)}</Cell>
                <CoreCell chain={s.chain} holding={s.holding} target={core[s.chain]} onClick={() => setCoreOpen(s.chain)} />
                {/* 持仓成本随卖出变化（按所选的先进先出或平均成本扣除）；累计收款成本在上面「累计收款」里 */}
                <Cell label={t('crypto.s.cost')} sub={s.holdingAvg == null ? undefined : t('crypto.s.avg', { price: usd(s.holdingAvg) })}>
                  {usd(s.holdingCost)}
                </Cell>
                {s.diluted != null && (
                  <Cell label={t('crypto.s.diluted')} sub={t('crypto.s.dilutedSub')}>
                    {s.diluted <= 0 ? t('crypto.s.recovered') : usd(s.diluted)}
                  </Cell>
                )}
                <Cell label={t('crypto.s.current')} sub={s.current == null ? undefined : t('crypto.s.value', { value: usd(s.holding * s.current) })}>
                  {s.current == null ? t('crypto.s.noPrice') : usd(s.current)}
                </Cell>
                <Cell label={t('crypto.s.unrealized')}>
                  <b style={tone(s.unrealized)}>{signed(s.unrealized)}</b>
                </Cell>
                <Cell label={t('crypto.s.sentOut')} sub={t('crypto.s.sentOutSub')}>
                  {coin(s.sentOut, s.chain)}
                </Cell>
                {s.sales
                  .filter((r) => r.short > 0)
                  .map((r) => (
                    <Cell key={r.sale.id} label={<span style={{ color: 'var(--orange)' }}>{t('crypto.short', { amount: coin(r.short, s.chain) })}</span>}>
                      {when(r.sale.ts)}
                    </Cell>
                  ))}
              </Group>
            ))}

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
                  <AddressRow
                    key={key}
                    a={a}
                    busy={syncing === key}
                    disabled={!!syncing}
                    onSync={() => void syncOne(a)}
                    onLookup={() => setLookup(a)}
                    onDelete={() =>
                      void run(async () => {
                        await api('/api/crypto/addresses', { method: 'DELETE', body: JSON.stringify({ chain: a.chain, address: a.address }) });
                        await load();
                      }, t('crypto.deleted'))
                    }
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

            <Group
              title={t('crypto.txs', { count: rows.length })}
              action={<Toggle checked={showAll} onChange={setShowAll} label={t('crypto.showAll')} />}
              foot={t('crypto.txsFoot')}
            >
              {rows.length === 0 && <Cell label={t('crypto.noTxs')} />}
              {rows.slice(0, limit).map((x) => {
                const internal = x.counterparties.length > 0 && x.counterparties.every((c) => own.has(`${x.chain}:${c.toLowerCase()}`));
                const price = x.price == null ? null : Number(x.price);
                const kind =
                  x.dir === 'in'
                    ? internal
                      ? t('crypto.kind.internalIn')
                      : t('crypto.kind.in')
                    : internal
                      ? t('crypto.kind.internalOut')
                      : t('crypto.kind.out');
                return (
                  <Cell
                    key={`${x.address}:${x.txid}:${x.dir}`}
                    label={`${x.dir === 'in' ? '+' : '−'}${coin(x.amount, x.chain)}`}
                    sub={[when(x.ts), kind, short(x.txid), x.note].filter(Boolean).join(' / ')}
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
              {rows.length > limit && <Cell label={t('crypto.more', { count: rows.length - limit })} onClick={() => setLimit(limit + 200)} />}
            </Group>
          </>
        )}
      </div>
      {addOpen && <AddAddressSheet onClose={() => setAddOpen(false)} onSaved={load} />}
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
      {sale && <SaleSheet sale={sale === 'new' ? undefined : sale} chains={summaries.map((s) => s.chain)} onClose={() => setSale(undefined)} onSaved={load} />}
      {tx && <TxSheet tx={tx} onClose={() => setTx(undefined)} onSaved={load} />}
    </>
  );
}

function AddressRow({
  a,
  busy,
  disabled,
  onSync,
  onLookup,
  onDelete,
}: {
  a: CryptoAddress;
  busy: boolean;
  disabled: boolean;
  onSync: () => void;
  /** 按交易 ID 添加 */
  onLookup?: () => void;
  onDelete: () => void;
}) {
  const status = busy
    ? t('crypto.syncing')
    : a.syncedAt
      ? `${a.complete ? t('crypto.complete') : t('crypto.partial')} / ${when(a.syncedAt)}`
      : t('crypto.neverSynced');
  return (
    <div className="cell crypto-address">
      <span className="cell-l">
        {a.chain} / {a.label || short(a.address)}
        <small style={{ wordBreak: 'break-all' }}>
          {a.address} / {status}
        </small>
      </span>
      <span className="cell-r" style={{ gap: 8, display: 'flex' }}>
        {onLookup && (
          <button className="btn sm" disabled={disabled} onClick={onLookup}>
            <Icon name="plus" /> {t('crypto.addTx')}
          </button>
        )}
        <button className="btn sm" disabled={disabled} onClick={onSync}>
          <Icon name="download" /> {t('crypto.sync')}
        </button>
        <ConfirmButton onConfirm={onDelete} disabled={disabled} hint={t('crypto.deleteHint')}>
          {t('crypto.delete')}
        </ConfirmButton>
      </span>
    </div>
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
            <input autoFocus value={address} spellCheck={false} onChange={(e) => setAddress(e.target.value)} />
          </Cell>
          <Cell label={t('crypto.label')}>
            <input value={label} placeholder={t('crypto.labelPh')} onChange={(e) => setLabel(e.target.value)} />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}

function SaleSheet({ sale, chains, onClose, onSaved }: { sale?: CryptoSale; chains: CryptoChain[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const [chain, setChain] = useState<CryptoChain>(sale?.chain ?? chains[0] ?? 'LTC');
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
        <Seg value={chain} onChange={setChain} options={CRYPTO_CHAINS.map((c) => [c, c])} />
        <Group foot={ok ? t('crypto.saleTotal', { total: usd(Number(amount) * Number(price) - Number(fee || 0)) }) : t('crypto.saleHint')}>
          <Cell label={t('crypto.saleDate')}>
            <DatePicker value={date} onChange={(v) => v && setDate(v)} />
          </Cell>
          <Cell label={t('crypto.saleTime')}>
            <input className="num" inputMode="numeric" value={time} placeholder="14:30" onChange={(e) => setTime(e.target.value)} />
          </Cell>
          <Cell label={t('crypto.saleAmount', { chain })}>
            <input className="num" inputMode="decimal" autoFocus value={amount} placeholder="0" onChange={(e) => setAmount(e.target.value)} />
          </Cell>
          <Cell label={t('crypto.salePrice')}>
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
          <Cell label={t('crypto.tx')}>
            <a href={explorer} target="_blank" rel="noreferrer" style={{ wordBreak: 'break-all' }}>
              {short(tx.txid)}
            </a>
          </Cell>
          {Number(tx.fee) > 0 && <Cell label={t('crypto.networkFee')}>{coin(tx.fee, tx.chain)}</Cell>}
          <Cell label={t('crypto.priceSource')}>{tx.priceSrc ? t(`crypto.src.${tx.priceSrc}`) : '—'}</Cell>
        </Group>
        <Group foot={t('crypto.priceHint')}>
          <Cell label={t('crypto.unitPrice')}>
            <input className="num" inputMode="decimal" value={price} placeholder={t('crypto.priceAuto')} onChange={(e) => setPrice(e.target.value)} />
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
