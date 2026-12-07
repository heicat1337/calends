import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addMonth,
  allotment,
  monthOf,
  roundTo,
  startMonth,
  summarizeBudget,
  type BudgetCategory,
  type BudgetEntry,
  type BudgetFlow,
  type BudgetSettings,
  type BudgetTransfer,
  type CategorySummary,
} from '../../../shared/budget.ts';
import { cnDate, cnDateFull, currencyDecimals, money, monthLabel } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { DatePicker } from '../components/DatePicker.tsx';
import { Icon } from '../components/icons.tsx';
import { MoneyInput, Toggle } from '../components/inputs.tsx';
import { LoadFailed, Sheet } from '../components/overlays.tsx';
import { CurrencySelect, Picker } from '../components/Picker.tsx';
import { Cell, Group, IconButton, Metric, MetricCards, Toolbar } from '../components/ui.tsx';
import { api, run, toast } from '../store.ts';
import type { Channel } from '../../../shared/types.ts';
import { BudgetQuick } from './BudgetQuick.tsx';

export interface BudgetData {
  month: string;
  categories: BudgetCategory[];
  flows: BudgetFlow[];
  entries: BudgetEntry[];
  transfers: BudgetTransfer[];
  settings: BudgetSettings;
}

const tone = (n: number) => (n < 0 ? { color: 'var(--red)' } : undefined);
export const catLabel = (c: BudgetCategory) => [c.icon, c.name].filter(Boolean).join(' ');
/** 金额输入：空或不是数字时为 undefined */
const parse = (v: string) => (v.trim() === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
/** 月份下拉：开始月份往前两年、往后一年 */
const monthOptions = (around: string, keep?: string) => {
  const list = Array.from({ length: 37 }, (_, i) => addMonth(around, 12 - i));
  if (keep && !list.includes(keep)) list.push(keep);
  return list.sort((a, b) => b.localeCompare(a)).map((m) => ({ value: m, label: monthLabel(m, { long: true }) }));
};

const LAST_KEY = 'calends:budget-last';
/** 新记一笔默认用上次记账的类别（只存在本机）；那个类别没了就用第一个 */
function lastCategory(categories: BudgetCategory[]): string {
  try {
    const id = localStorage.getItem(LAST_KEY);
    if (id && categories.some((c) => c.id === id)) return id;
  } catch {
    /* 隐私模式 */
  }
  return categories[0].id;
}
function rememberCategory(id: string) {
  try {
    localStorage.setItem(LAST_KEY, id);
  } catch {
    /* 隐私模式 */
  }
}

/** 日常预算：每个类别每月一笔额度，没花完的累计，超支从累计里扣，攒下的钱用转出记录拿走 */
export function Budget({ today, baseCurrency, channels }: { today: string; baseCurrency: string; channels: Channel[] }) {
  const current = monthOf(today);
  const [month, setMonth] = useState(current);
  const [data, setData] = useState<BudgetData>();
  const [failed, setFailed] = useState(false);
  const [entry, setEntry] = useState<BudgetEntry | 'new'>();
  const [transfer, setTransfer] = useState<BudgetTransfer | 'new'>();
  const [category, setCategory] = useState<BudgetCategory | 'new'>();
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const d = await api<BudgetData>(`/api/budget?month=${month}`);
      // 快速切换月份时只采用最后一次请求的结果
      if (mine !== seq.current) return;
      setData(d);
      setFailed(false);
    } catch (e) {
      if (mine !== seq.current) return;
      setFailed(true);
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  }, [month]);
  useEffect(() => {
    void load();
  }, [load]);

  // 换月时旧数据仍可见但不对应当前月份，只在月份一致时用
  const shown = data?.month === month ? data : undefined;
  const summary = useMemo(() => (shown ? summarizeBudget(shown.categories, shown.flows, month) : undefined), [shown, month]);
  const names = useMemo(() => new Map((shown?.categories ?? []).map((c) => [c.id, c])), [shown]);
  const single = summary?.totals.length === 1 ? summary.totals[0] : undefined;
  const hasCats = !!shown?.categories.length;

  const addEntry = () => (hasCats ? setEntry('new') : setCategory('new'));

  if (failed && !data) return <LoadFailed onRetry={() => void load()} />;
  return (
    <>
      <Toolbar title={t('budget.title')} sub={t('budget.sub')} onAdd={addEntry} addLabel={t('budget.add')}>
        <IconButton aria-label={t('budget.prevMonth')} onClick={() => setMonth(addMonth(month, -1))}>
          <Icon name="left" />
        </IconButton>
        <button className="btn" disabled={month === current} onClick={() => setMonth(current)}>
          {monthLabel(month, { long: true })}
        </button>
        <IconButton aria-label={t('budget.nextMonth')} onClick={() => setMonth(addMonth(month, 1))}>
          <Icon name="right" />
        </IconButton>
        <button className="btn d-only" disabled={!hasCats} onClick={() => setTransfer('new')}>
          <Icon name="swap" /> {t('budget.moveOut')}
        </button>
        <button className="btn primary d-only" onClick={addEntry}>
          <Icon name="plus" /> {t('budget.add')}
        </button>
      </Toolbar>
      <div className="page fade-in stack">
        {!shown || !summary ? null : (
          <>
            {single && (
              <MetricCards>
                <Metric label={t('budget.m.allotted')} value={money(single.allotted, single.currency)} />
                <Metric label={t('budget.m.spent')} value={money(single.spent, single.currency)} />
                <Metric label={t('budget.m.left')} value={money(single.monthLeft, single.currency)} valueStyle={tone(single.monthLeft)} />
                <Metric
                  label={t('budget.m.balance')}
                  value={money(single.balance, single.currency)}
                  valueStyle={tone(single.balance)}
                  note={single.transferred ? t('budget.m.moved', { amount: money(single.transferred, single.currency) }) : undefined}
                />
              </MetricCards>
            )}

            <Group
              title={t('budget.categories')}
              action={
                <button className="btn sm" onClick={() => setCategory('new')}>
                  <Icon name="plus" /> {t('budget.addCategory')}
                </button>
              }
              foot={summary.totals.length > 1 ? summary.totals.map((x) => t('budget.totalLine', totalParams(x))).join(' / ') : t('budget.categoriesFoot')}
            >
              {summary.rows.length === 0 && <Cell label={t('budget.noCategories')} onClick={() => setCategory('new')} />}
              {summary.rows.map((r) => (
                <CategoryRow key={r.category.id} r={r} onClick={() => setCategory(r.category)} />
              ))}
            </Group>

            <Group
              title={t('budget.entries', { count: shown.entries.length })}
              action={
                hasCats ? (
                  <button className="btn sm" onClick={() => setEntry('new')}>
                    <Icon name="plus" /> {t('budget.add')}
                  </button>
                ) : undefined
              }
            >
              {shown.entries.length === 0 && <Cell label={t('budget.noEntries')} />}
              {shown.entries.map((e) => {
                const c = names.get(e.categoryId);
                return (
                  <Cell
                    key={e.id}
                    label={e.note || (c ? catLabel(c) : '—')}
                    sub={[cnDate(e.date, true), e.note && c ? catLabel(c) : '', e.source !== 'web' ? t(`budget.source.${e.source}`) : '']
                      .filter(Boolean)
                      .join(' / ')}
                    onClick={() => setEntry(e)}
                  >
                    <span style={e.amount < 0 ? { color: 'var(--green)' } : undefined}>{c ? money(-e.amount, c.currency, { sign: true }) : e.amount}</span>
                  </Cell>
                );
              })}
            </Group>

            <Group
              title={t('budget.transfers', { count: shown.transfers.length })}
              action={
                hasCats ? (
                  <button className="btn sm" onClick={() => setTransfer('new')}>
                    <Icon name="swap" /> {t('budget.moveOut')}
                  </button>
                ) : undefined
              }
              foot={t('budget.transfersFoot')}
            >
              {shown.transfers.length === 0 && <Cell label={t('budget.noTransfers')} />}
              {shown.transfers.map((x) => {
                const c = names.get(x.categoryId);
                return (
                  <Cell
                    key={x.id}
                    label={x.dest ? t('budget.movedTo', { dest: x.dest }) : t('budget.movedOut')}
                    sub={[cnDateFull(x.date), c ? catLabel(c) : '', x.note].filter(Boolean).join(' / ')}
                    onClick={() => setTransfer(x)}
                  >
                    {c ? money(x.amount, c.currency) : x.amount}
                  </Cell>
                );
              })}
            </Group>

            <Group foot={t('budget.digestFoot')}>
              <Cell label={t('budget.digest')}>
                <SettingToggle settings={shown.settings} name="monthlyDigest" onSaved={load} />
              </Cell>
            </Group>
            <Group foot={t('budget.overspendFoot')}>
              <Cell label={t('budget.overspend')}>
                <SettingToggle settings={shown.settings} name="overspendAlert" onSaved={load} />
              </Cell>
            </Group>
            <Group foot={t('budget.aiParseFoot')}>
              <Cell label={t('budget.aiParse')}>
                <SettingToggle settings={shown.settings} name="aiParse" onSaved={load} />
              </Cell>
            </Group>

            <BudgetQuick settings={shown.settings} channels={channels} onSaved={load} />
          </>
        )}
      </div>
      {entry && shown && (
        <EntrySheet
          entry={entry === 'new' ? undefined : entry}
          categories={shown.categories}
          today={today}
          month={month}
          onClose={() => setEntry(undefined)}
          onSaved={load}
        />
      )}
      {transfer && shown && (
        <TransferSheet
          transfer={transfer === 'new' ? undefined : transfer}
          summary={summary?.rows ?? []}
          today={today}
          onClose={() => setTransfer(undefined)}
          onSaved={load}
        />
      )}
      {category && (
        <CategorySheet
          category={category === 'new' ? undefined : category}
          month={current}
          baseCurrency={baseCurrency}
          onClose={() => setCategory(undefined)}
          onSaved={load}
        />
      )}
    </>
  );
}

const totalParams = (x: { currency: string; spent: number; monthLeft: number; balance: number }) => ({
  currency: x.currency,
  spent: money(x.spent, x.currency),
  left: money(x.monthLeft, x.currency),
  balance: money(x.balance, x.currency),
});

/** 预算设置里的一个开关；没存过的按开处理（提醒、AI 解析缺省都开） */
function SettingToggle({
  settings,
  name,
  onSaved,
}: {
  settings: BudgetSettings;
  name: 'monthlyDigest' | 'overspendAlert' | 'aiParse';
  onSaved: () => Promise<void>;
}) {
  return (
    <Toggle
      checked={settings[name] !== false}
      onChange={(v) =>
        void run(async () => {
          await api('/api/budget/settings', { method: 'PUT', body: JSON.stringify({ [name]: v }) });
          await onSaved();
        })
      }
    />
  );
}

export function CategoryRow({ r, onClick }: { r: CategorySummary; onClick: () => void }) {
  const ccy = r.category.currency;
  const used = r.allotted > 0 ? Math.min(1, Math.max(0, r.spent / r.allotted)) : r.spent > 0 ? 1 : 0;
  const sub = [
    r.active
      ? t('budget.row.spent', { spent: money(r.spent, ccy), allotted: money(r.allotted, ccy) })
      : t('budget.row.inactive', { spent: money(r.spent, ccy) }),
    t('budget.row.balance', { balance: money(r.balance, ccy) }),
  ].join(' / ');
  return (
    <Cell
      label={
        <span style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, width: '100%' }}>
          <span>{catLabel(r.category)}</span>
          <span className="budget-bar" aria-hidden="true">
            <span style={{ width: `${used * 100}%`, background: r.monthLeft < 0 ? 'var(--red)' : undefined }} />
          </span>
        </span>
      }
      sub={sub}
      onClick={onClick}
    >
      <span style={{ textAlign: 'right' }}>
        <b style={tone(r.monthLeft)}>{money(r.monthLeft, ccy)}</b>
        <small style={{ display: 'block', opacity: 0.6 }}>{t('budget.row.left')}</small>
      </span>
    </Cell>
  );
}

export function EntrySheet({
  entry,
  categories,
  today,
  month,
  onClose,
  onSaved,
}: {
  entry?: BudgetEntry;
  categories: BudgetCategory[];
  today: string;
  month: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [categoryId, setCategoryId] = useState(entry?.categoryId ?? lastCategory(categories));
  // 看的是别的月份时，新记的一笔默认落在那个月的 1 日，免得记到本月去
  const [date, setDate] = useState(entry?.date ?? (monthOf(today) === month ? today : `${month}-01`));
  const [amount, setAmount] = useState(entry ? String(entry.amount) : '');
  const [note, setNote] = useState(entry?.note ?? '');
  const cat = categories.find((c) => c.id === categoryId) ?? categories[0];
  const n = parse(amount);
  const ok = n != null && n !== 0 && roundTo(n, cat.currency) === n && !!date;
  const save = () =>
    run(
      async () => {
        const body = JSON.stringify({ category: categoryId, amount: n, date, note });
        await api(entry ? `/api/budget/entries/${entry.id}` : '/api/budget/entries', { method: entry ? 'PATCH' : 'POST', body });
        if (!entry) rememberCategory(categoryId);
        await onSaved();
        onClose();
      },
      entry ? t('budget.saved') : t('budget.added'),
    );
  const remove = () =>
    run(async () => {
      await api(`/api/budget/entries/${entry!.id}`, { method: 'DELETE' });
      await onSaved();
      onClose();
    }, t('budget.deleted'));
  return (
    <Sheet
      narrow
      title={entry ? t('budget.editEntry') : t('budget.add')}
      onClose={onClose}
      foot={
        <>
          {entry && (
            <ConfirmButton onConfirm={() => void remove()} hint={t('budget.deleteEntryHint')}>
              {t('budget.delete')}
            </ConfirmButton>
          )}
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('budget.cancel')}
          </button>
          <button className="btn primary" disabled={!ok} onClick={() => void save()}>
            {t('budget.save')}
          </button>
        </>
      }
    >
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) void save();
        }}
      >
        <Group foot={t('budget.entryHint')}>
          <Cell label={t('budget.amount', { currency: cat.currency })}>
            <MoneyInput
              ccy={cat.currency}
              className="num"
              autoFocus
              value={amount}
              placeholder={currencyDecimals(cat.currency) ? '0.00' : '0'}
              onChange={(e) => setAmount((e.target as HTMLInputElement).value)}
            />
          </Cell>
          <Cell label={t('budget.category')}>
            <Picker
              value={categoryId}
              onChange={setCategoryId}
              ariaLabel={t('budget.category')}
              options={categories.map((c) => ({ value: c.id, label: catLabel(c), hint: c.currency }))}
            />
          </Cell>
          <Cell label={t('budget.date')}>
            <DatePicker value={date} onChange={(v) => v && setDate(v)} />
          </Cell>
          <Cell label={t('budget.note')}>
            <input value={note} maxLength={200} placeholder={t('budget.notePh')} onChange={(e) => setNote(e.target.value)} />
          </Cell>
        </Group>
        <button type="submit" hidden />
      </form>
    </Sheet>
  );
}

function TransferSheet({
  transfer,
  summary,
  today,
  onClose,
  onSaved,
}: {
  transfer?: BudgetTransfer;
  summary: CategorySummary[];
  today: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const categories = summary.map((r) => r.category);
  const [categoryId, setCategoryId] = useState(transfer?.categoryId ?? (summary.find((r) => r.balance > 0) ?? summary[0]).category.id);
  const [date, setDate] = useState(transfer?.date ?? today);
  const [amount, setAmount] = useState(transfer ? String(transfer.amount) : '');
  const [dest, setDest] = useState(transfer?.dest ?? '');
  const [note, setNote] = useState(transfer?.note ?? '');
  const row = summary.find((r) => r.category.id === categoryId) ?? summary[0];
  const cat = row.category;
  const n = parse(amount);
  const ok = n != null && n !== 0 && roundTo(n, cat.currency) === n && !!date;
  const save = () =>
    run(
      async () => {
        const body = JSON.stringify({ category: categoryId, amount: n, date, dest, note });
        await api(transfer ? `/api/budget/transfers/${transfer.id}` : '/api/budget/transfers', { method: transfer ? 'PATCH' : 'POST', body });
        await onSaved();
        onClose();
      },
      transfer ? t('budget.saved') : t('budget.moved'),
    );
  const remove = () =>
    run(async () => {
      await api(`/api/budget/transfers/${transfer!.id}`, { method: 'DELETE' });
      await onSaved();
      onClose();
    }, t('budget.deleted'));
  return (
    <Sheet
      narrow
      title={transfer ? t('budget.editTransfer') : t('budget.moveOut')}
      onClose={onClose}
      foot={
        <>
          {transfer && (
            <ConfirmButton onConfirm={() => void remove()} hint={t('budget.deleteTransferHint')}>
              {t('budget.delete')}
            </ConfirmButton>
          )}
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('budget.cancel')}
          </button>
          <button className="btn primary" disabled={!ok} onClick={() => void save()}>
            {t('budget.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group foot={transfer ? t('budget.transferHint') : t('budget.available', { balance: money(row.balance, cat.currency) })}>
          <Cell label={t('budget.category')}>
            <Picker
              value={categoryId}
              onChange={setCategoryId}
              ariaLabel={t('budget.category')}
              options={categories.map((c) => ({ value: c.id, label: catLabel(c), hint: c.currency }))}
            />
          </Cell>
          <Cell label={t('budget.amount', { currency: cat.currency })}>
            <MoneyInput
              ccy={cat.currency}
              className="num"
              autoFocus
              value={amount}
              placeholder={currencyDecimals(cat.currency) ? '0.00' : '0'}
              onChange={(e) => setAmount((e.target as HTMLInputElement).value)}
            />
          </Cell>
          <Cell label={t('budget.dest')}>
            <input value={dest} maxLength={60} placeholder={t('budget.destPh')} onChange={(e) => setDest(e.target.value)} />
          </Cell>
          <Cell label={t('budget.date')}>
            <DatePicker value={date} onChange={(v) => v && setDate(v)} />
          </Cell>
          <Cell label={t('budget.note')}>
            <input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}

function CategorySheet({
  category,
  month,
  baseCurrency,
  onClose,
  onSaved,
}: {
  category?: BudgetCategory;
  month: string;
  baseCurrency: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [name, setName] = useState(category?.name ?? '');
  const [icon, setIcon] = useState(category?.icon ?? '');
  const [keywords, setKeywords] = useState(category?.keywords ?? '');
  const [currency, setCurrency] = useState(category?.currency ?? baseCurrency);
  const [amount, setAmount] = useState(category ? String(allotment(category, month) || category.amounts.at(-1)!.amount) : '');
  const [from, setFrom] = useState(month);
  const [fixedOn, setFixedOn] = useState(!!category?.fixed);
  const [fixedAmount, setFixedAmount] = useState(category?.fixed ? String(category.fixed.amount) : '');
  const [fixedDay, setFixedDay] = useState(category?.fixed?.day ?? 1);
  const [fixedNote, setFixedNote] = useState(category?.fixed?.note ?? '');
  const fixedN = parse(fixedAmount);
  const fixedOk = !fixedOn || (fixedN != null && fixedN > 0 && roundTo(fixedN, currency) === fixedN);
  const [ended, setEnded] = useState(!!category?.endMonth);
  const [endMonth, setEndMonth] = useState(category?.endMonth ?? addMonth(month, -1));
  const n = parse(amount);
  const ok = !!name.trim() && n != null && n >= 0 && roundTo(n, currency) === n && fixedOk;
  const start = category ? startMonth(category)! : from;
  const save = () =>
    run(
      async () => {
        const body = JSON.stringify({
          name,
          icon,
          keywords,
          currency,
          amount: n,
          from,
          endMonth: ended ? endMonth : null,
          fixed: fixedOn ? { amount: fixedN, day: fixedDay, note: fixedNote } : null,
        });
        await api(category ? `/api/budget/categories/${category.id}` : '/api/budget/categories', { method: category ? 'PATCH' : 'POST', body });
        await onSaved();
        onClose();
      },
      category ? t('budget.saved') : t('budget.categoryAdded'),
    );
  const remove = () =>
    run(async () => {
      await api(`/api/budget/categories/${category!.id}`, { method: 'DELETE' });
      await onSaved();
      onClose();
    }, t('budget.deleted'));
  return (
    <Sheet
      narrow
      title={category ? t('budget.editCategory') : t('budget.addCategory')}
      onClose={onClose}
      foot={
        <>
          {category && (
            <ConfirmButton onConfirm={() => void remove()} hint={t('budget.deleteCategoryHint')}>
              {t('budget.delete')}
            </ConfirmButton>
          )}
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('budget.cancel')}
          </button>
          <button className="btn primary" disabled={!ok} onClick={() => void save()}>
            {t('budget.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group>
          <Cell label={t('budget.name')}>
            <input autoFocus={!category} value={name} maxLength={40} placeholder={t('budget.namePh')} onChange={(e) => setName(e.target.value)} />
          </Cell>
          <Cell label={t('budget.icon')}>
            <input value={icon} maxLength={16} placeholder="🍜" onChange={(e) => setIcon(e.target.value)} />
          </Cell>
          <Cell label={t('budget.currency')}>
            {/* 有流水后改币种会被服务端拒绝：历史金额不能换单位 */}
            <CurrencySelect value={currency} onChange={setCurrency} />
          </Cell>
        </Group>
        <Group foot={t('budget.keywordsFoot')}>
          <Cell label={t('budget.keywords')}>
            <input value={keywords} maxLength={200} placeholder={t('budget.keywordsPh')} onChange={(e) => setKeywords(e.target.value)} />
          </Cell>
        </Group>
        <Group foot={category ? t('budget.amountFootEdit', { start: monthLabel(start, { long: true }) }) : t('budget.amountFoot')}>
          <Cell label={t('budget.monthly', { currency })}>
            <MoneyInput ccy={currency} className="num" value={amount} placeholder="0" onChange={(e) => setAmount((e.target as HTMLInputElement).value)} />
          </Cell>
          <Cell label={category ? t('budget.effectiveFrom') : t('budget.startFrom')}>
            <Picker value={from} onChange={setFrom} ariaLabel={t('budget.effectiveFrom')} options={monthOptions(month, from)} search={false} />
          </Cell>
        </Group>
        <Group
          foot={category?.fixed?.through ? t('budget.fixedFootDone', { month: monthLabel(category.fixed.through, { long: true }) }) : t('budget.fixedFoot')}
        >
          <Cell label={t('budget.fixed')}>
            <Toggle checked={fixedOn} onChange={setFixedOn} />
          </Cell>
          {fixedOn && (
            <>
              <Cell label={t('budget.fixedAmount', { currency })}>
                <MoneyInput
                  ccy={currency}
                  className="num"
                  value={fixedAmount}
                  placeholder="0"
                  onChange={(e) => setFixedAmount((e.target as HTMLInputElement).value)}
                />
              </Cell>
              <Cell label={t('budget.fixedDay')}>
                <Picker
                  value={fixedDay}
                  onChange={setFixedDay}
                  ariaLabel={t('budget.fixedDay')}
                  search={false}
                  options={Array.from({ length: 31 }, (_, i) => ({ value: i + 1, label: t('budget.dayOf', { day: i + 1 }) }))}
                />
              </Cell>
              <Cell label={t('budget.note')}>
                <input value={fixedNote} maxLength={200} placeholder={t('budget.fixedNotePh')} onChange={(e) => setFixedNote(e.target.value)} />
              </Cell>
            </>
          )}
        </Group>
        {category && category.amounts.length > 1 && (
          <Group title={t('budget.history')}>
            {[...category.amounts].reverse().map((a) => (
              <Cell key={a.from} label={t('budget.historyFrom', { month: monthLabel(a.from, { long: true }) })}>
                {money(a.amount, category.currency)}
              </Cell>
            ))}
          </Group>
        )}
        {category && (
          <Group foot={t('budget.endFoot')}>
            <Cell label={t('budget.end')}>
              <Toggle checked={ended} onChange={setEnded} />
            </Cell>
            {ended && (
              <Cell label={t('budget.endMonth')}>
                <Picker value={endMonth} onChange={setEndMonth} ariaLabel={t('budget.endMonth')} options={monthOptions(month, endMonth)} search={false} />
              </Cell>
            )}
          </Group>
        )}
      </div>
    </Sheet>
  );
}
