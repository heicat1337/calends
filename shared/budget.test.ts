import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addMonth,
  aggregate,
  allotment,
  allottedThrough,
  matchCategory,
  monthSpan,
  setAmountFrom,
  summarizeBudget,
  summarizeCategory,
  validAmount,
  validAmounts,
  dayInMonth,
  fixedDue,
  type BudgetCategory,
} from './budget.ts';

const food: BudgetCategory = { id: 'food', name: 'Food', currency: 'CNY', amounts: [{ from: '2026-10', amount: 1500 }], icon: '', sort: 0 };

test('month arithmetic crosses year boundaries', () => {
  assert.equal(addMonth('2026-12', 1), '2027-01');
  assert.equal(addMonth('2027-01', -1), '2026-12');
  assert.equal(addMonth('2026-05', -17), '2024-12');
  assert.equal(monthSpan('2026-10', '2026-12'), 3);
  assert.equal(monthSpan('2026-12', '2026-10'), 0);
});

test('unspent allowance carries over and overspending reduces the balance', () => {
  const flows = aggregate(
    [
      { categoryId: 'food', date: '2026-10-05', amount: 1000 },
      { categoryId: 'food', date: '2026-11-20', amount: 1700 },
      { categoryId: 'food', date: '2026-12-01', amount: 35.5 },
    ],
    [],
  );
  const oct = summarizeCategory(food, flows, '2026-10');
  assert.deepEqual([oct.allotted, oct.spent, oct.monthLeft, oct.carryIn, oct.balance], [1500, 1000, 500, 0, 500]);
  // 11 月超支 200：本月剩余为负，累计结余从 500 扣到 300
  const nov = summarizeCategory(food, flows, '2026-11');
  assert.deepEqual([nov.monthLeft, nov.carryIn, nov.balance], [-200, 500, 300]);
  const dec = summarizeCategory(food, flows, '2026-12');
  assert.deepEqual([dec.spent, dec.monthLeft, dec.carryIn, dec.balance], [35.5, 1464.5, 300, 1764.5]);
});

test('transfers lower the balance but not this month’s remaining allowance', () => {
  const flows = aggregate([{ categoryId: 'food', date: '2026-11-03', amount: 500 }], [{ categoryId: 'food', date: '2026-11-30', amount: 2000 }]);
  const nov = summarizeCategory(food, flows, '2026-11');
  assert.deepEqual([nov.monthLeft, nov.transferred, nov.balance], [1000, 2000, 500]);
  // 转回（负数）把钱放回信封
  const back = aggregate([], [{ categoryId: 'food', date: '2026-12-02', amount: -100 }]);
  assert.equal(summarizeCategory(food, [...flows, ...back], '2026-12').balance, 500 + 1500 + 100);
});

test('allowance history applies from its month on; earlier months keep the old amount', () => {
  const c: BudgetCategory = { ...food, amounts: setAmountFrom(food.amounts, '2026-12', 1800) };
  assert.deepEqual(c.amounts, [
    { from: '2026-10', amount: 1500 },
    { from: '2026-12', amount: 1800 },
  ]);
  assert.equal(allotment(c, '2026-11'), 1500);
  assert.equal(allotment(c, '2027-03'), 1800);
  assert.equal(allottedThrough(c, '2027-01'), 1500 * 2 + 1800 * 2);
  // 同月再设一次是覆盖，不会重复
  assert.equal(setAmountFrom(c.amounts, '2026-12', 1600).length, 2);
  // 和当时生效的额度相同就不新增一项；改回前一项的金额时两项合并
  assert.deepEqual(setAmountFrom(food.amounts, '2027-02', 1500), food.amounts);
  assert.deepEqual(setAmountFrom(c.amounts, '2026-12', 1500), food.amounts);
  // 把开始月份提前：成为新的第一项
  assert.deepEqual(setAmountFrom(food.amounts, '2026-08', 1500), [{ from: '2026-08', amount: 1500 }]);
});

test('before the start and after the end month no allowance is added, but expenses still count', () => {
  const ended: BudgetCategory = { ...food, endMonth: '2026-11' };
  const flows = aggregate(
    [
      { categoryId: 'food', date: '2026-09-15', amount: 100 },
      { categoryId: 'food', date: '2027-01-10', amount: 50 },
    ],
    [],
  );
  const sep = summarizeCategory(ended, flows, '2026-09');
  assert.deepEqual([sep.allotted, sep.balance, sep.active], [0, -100, false]);
  const jan = summarizeCategory(ended, flows, '2027-01');
  assert.deepEqual([jan.allotted, jan.carryIn, jan.balance, jan.active], [0, 2900, 2850, false]);
});

test('totals stay separate per currency instead of converting', () => {
  const trip: BudgetCategory = { id: 'trip', name: 'Trip', currency: 'JPY', amounts: [{ from: '2026-12', amount: 30000 }], icon: '✈️', sort: 1 };
  const { totals } = summarizeBudget([trip, food], aggregate([{ categoryId: 'trip', date: '2026-12-02', amount: 1200 }], []), '2026-12');
  assert.deepEqual(
    totals.map((x) => [x.currency, x.monthLeft]),
    [
      ['CNY', 1500],
      ['JPY', 28800],
    ],
  );
});

test('decimal sums do not drift', () => {
  const flows = aggregate(
    Array.from({ length: 10 }, (_, i) => ({ categoryId: 'food', date: `2026-10-${String(i + 1).padStart(2, '0')}`, amount: 0.1 })),
    [],
  );
  assert.equal(summarizeCategory(food, flows, '2026-10').spent, 1);
});

test('amount validation follows currency decimals', () => {
  assert.equal(validAmount(12.34, 'CNY'), true);
  assert.equal(validAmount(12.345, 'CNY'), false);
  assert.equal(validAmount(12.5, 'JPY'), false);
  assert.equal(validAmount(Number.NaN, 'CNY'), false);
  assert.equal(validAmounts([{ from: '2026-10', amount: 1 }], 'CNY'), true);
  assert.equal(validAmounts([], 'CNY'), false);
  assert.equal(
    validAmounts(
      [
        { from: '2026-10', amount: 1 },
        { from: '2026-10', amount: 2 },
      ],
      'CNY',
    ),
    false,
  );
  assert.equal(validAmounts([{ from: '2026-13', amount: 1 }], 'CNY'), false);
  assert.equal(validAmounts([{ from: '2026-10', amount: -1 }], 'CNY'), false);
});

test('category lookup: id, exact name, then a unique partial match', () => {
  const cats = [food, { ...food, id: 'toys', name: 'Toys' }, { ...food, id: 'fastfood', name: 'Fast food' }];
  assert.equal(matchCategory(cats, 'toys').found?.id, 'toys');
  assert.equal(matchCategory(cats, 'food').found?.id, 'food');
  assert.equal(matchCategory(cats, 'fast').found?.id, 'fastfood');
  assert.equal(matchCategory(cats, 'o').found, undefined);
  assert.equal(matchCategory(cats, '').candidates.length, 0);
});

test('fixed monthly expenses: due months up to today, month-end clamp, resume after the last recorded month', () => {
  const rent: BudgetCategory = { ...food, id: 'rent', fixed: { amount: 4000, day: 1, note: '房租', since: '2026-10' } };
  assert.deepEqual(fixedDue(rent, '2026-12-07'), [
    { month: '2026-10', date: '2026-10-01' },
    { month: '2026-11', date: '2026-11-01' },
    { month: '2026-12', date: '2026-12-01' },
  ]);
  // 记过 11 月：只剩 12 月；12 月的日子还没到就不记
  assert.deepEqual(fixedDue({ ...rent, fixed: { ...rent.fixed!, through: '2026-11' } }, '2026-12-07'), [{ month: '2026-12', date: '2026-12-01' }]);
  assert.deepEqual(fixedDue({ ...rent, fixed: { ...rent.fixed!, day: 15, through: '2026-11' } }, '2026-12-07'), []);
  // 31 号在小月记在月底
  assert.equal(dayInMonth('2027-02', 31), '2027-02-28');
  assert.equal(dayInMonth('2028-02', 31), '2028-02-29');
  // 类别停用后不再记
  assert.deepEqual(fixedDue({ ...rent, endMonth: '2026-10' }, '2026-12-07'), [{ month: '2026-10', date: '2026-10-01' }]);
  assert.deepEqual(fixedDue(food, '2026-12-07'), []);
});
