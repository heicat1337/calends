import { useCallback, useEffect, useMemo, useState } from 'react';
import { monthOf, summarizeBudget } from '../../../shared/budget.ts';
import { cnDate, money } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import { Icon } from '../components/icons.tsx';
import { CardTitle, Cell, Group, Metric, MetricCards } from '../components/ui.tsx';
import { go } from '../router.ts';
import { api } from '../store.ts';
import { catLabel, CategoryRow, EntrySheet, type BudgetData } from './Budget.tsx';

/** 概览顶上的「本月记账」：各类别还剩多少、本月几笔流水，能直接记一笔。数据读不到时整块不显示，不影响下面的订阅内容 */
export function BudgetBrief({ today }: { today: string }) {
  const month = monthOf(today);
  const [data, setData] = useState<BudgetData | null>();
  const [adding, setAdding] = useState(false);
  const load = useCallback(async () => {
    try {
      setData(await api<BudgetData>(`/api/budget?month=${month}`));
    } catch {
      setData(null);
    }
  }, [month]);
  useEffect(() => {
    void load();
    // Telegram、快捷指令记的账不经过这个页面：切回来时重读一次
    const onShow = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
  }, [load]);
  const summary = useMemo(() => (data ? summarizeBudget(data.categories, data.flows, month) : undefined), [data, month]);
  if (!data || !summary) return null;
  const names = new Map(data.categories.map((c) => [c.id, c]));
  const single = summary.totals.length === 1 ? summary.totals[0] : undefined;
  const rows = summary.rows.filter((r) => r.active || r.spent);
  const recent = data.entries.slice(0, 5);
  const tone = (n: number) => (n < 0 ? { color: 'var(--red)' } : undefined);

  return (
    <section className="card budget-brief">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8 }}>
        <CardTitle className="sec-title">{t('budget.brief.title')}</CardTitle>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn sm" onClick={() => go('budget')}>
            {t('budget.brief.all')}
          </button>
          {data.categories.length > 0 && (
            <button className="btn sm primary" onClick={() => setAdding(true)}>
              <Icon name="plus" /> {t('budget.add')}
            </button>
          )}
        </div>
      </div>
      {data.categories.length === 0 ? (
        <Group>
          <Cell label={t('budget.brief.empty')} onClick={() => go('budget')} />
        </Group>
      ) : (
        <div className="stack" style={{ gap: 12 }}>
          {single && (
            <MetricCards>
              <Metric label={t('budget.m.allotted')} value={money(single.allotted, single.currency)} />
              <Metric label={t('budget.m.spent')} value={money(single.spent, single.currency)} />
              <Metric label={t('budget.m.left')} value={money(single.monthLeft, single.currency)} valueStyle={tone(single.monthLeft)} />
              <Metric label={t('budget.m.balance')} value={money(single.balance, single.currency)} valueStyle={tone(single.balance)} />
            </MetricCards>
          )}
          <div className="grid g-2">
            <Group title={t('budget.categories')}>
              {rows.map((r) => (
                <CategoryRow key={r.category.id} r={r} onClick={() => go('budget')} />
              ))}
            </Group>
            <Group title={t('budget.brief.recent')}>
              {recent.length === 0 && <Cell label={t('budget.noEntries')} />}
              {recent.map((e) => {
                const c = names.get(e.categoryId);
                return (
                  <Cell
                    key={e.id}
                    label={e.note || (c ? catLabel(c) : '—')}
                    sub={[cnDate(e.date, true), e.note && c ? catLabel(c) : ''].filter(Boolean).join(' / ')}
                  >
                    <span style={e.amount < 0 ? { color: 'var(--green)' } : undefined}>{c ? money(-e.amount, c.currency, { sign: true }) : e.amount}</span>
                  </Cell>
                );
              })}
            </Group>
          </div>
        </div>
      )}
      {adding && <EntrySheet categories={data.categories} today={today} month={month} onClose={() => setAdding(false)} onSaved={load} />}
    </section>
  );
}
