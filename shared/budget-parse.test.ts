import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keywordList, parseQuick, parseQuickMany } from './budget-parse.ts';
import type { BudgetCategory } from './budget.ts';

const cat = (id: string, name: string, keywords = ''): BudgetCategory => ({
  id,
  name,
  currency: 'CNY',
  amounts: [{ from: '2026-10', amount: 100 }],
  icon: '',
  sort: 0,
  keywords,
});
const cats = [cat('food', '吃饭', '午饭, 晚饭、外卖 奶茶'), cat('toys', '小玩具', '乐高'), cat('tea', '茶叶', '茶')];
const today = '2026-12-07';

test('amount, note and keyword category', () => {
  assert.deepEqual(parseQuick('午饭 35', cats, [], today), { amount: 35, date: today, note: '午饭', categoryId: 'food', via: 'keyword' });
  assert.deepEqual(parseQuick('35 午饭', cats, [], today).amount, 35);
  assert.equal(parseQuick('午饭35.5元', cats, [], today).amount, 35.5);
  assert.equal(parseQuick('外卖 ¥1,280', cats, [], today).amount, 1280);
  assert.equal(parseQuick('午饭 ３５．５', cats, [], today).amount, 35.5);
});

test('longest keyword wins; the category name beats keywords and is removed from the note', () => {
  // 「奶茶」属于吃饭，不被茶叶的「茶」抢走
  assert.equal(parseQuick('奶茶 18', cats, [], today).categoryId, 'food');
  assert.deepEqual(parseQuick('小玩具 扭蛋 20', cats, [], today), { amount: 20, date: today, note: '扭蛋', categoryId: 'toys', via: 'name' });
});

test('relative dates, refunds and the marked amount', () => {
  assert.equal(parseQuick('昨天 午饭 35', cats, [], today).date, '2026-12-06');
  assert.equal(parseQuick('前天晚饭 40', cats, [], today).date, '2026-12-05');
  assert.equal(parseQuick('yesterday lunch 12', cats, [], today).date, '2026-12-06');
  assert.equal(parseQuick('退款 乐高 99', cats, [], today).amount, -99);
  assert.equal(parseQuick('乐高 -99', cats, [], today).amount, -99);
  // 「3 杯」不是金额，带「元」的才是
  assert.equal(parseQuick('奶茶 3 杯 45元', cats, [], today).amount, 45);
  // 中间隔着空格的减号不是负号
  assert.equal(parseQuick('午饭 - 35', cats, [], today).amount, 35);
});

test('history and single-category fallbacks; unknown stays unresolved', () => {
  const hints = [{ note: '打车', categoryId: 'toys' }];
  assert.deepEqual(parseQuick('打车 28', cats, hints, today), { amount: 28, date: today, note: '打车', categoryId: 'toys', via: 'history' });
  const r = parseQuick('打车 28', cats, [], today);
  assert.equal(r.categoryId, undefined);
  assert.equal(r.note, '打车');
  assert.equal(parseQuick('打车 28', [cat('only', '日常')], [], today).via, 'only');
  // 历史里的类别已经删了就不用
  assert.equal(parseQuick('打车 28', cats, [{ note: '打车', categoryId: 'gone' }], today).categoryId, undefined);
});

test('no number means no amount', () => {
  assert.equal(parseQuick('午饭', cats, [], today).amount, undefined);
  assert.deepEqual(keywordList(' a, b，c、d  e '), ['a', 'b', 'c', 'd', 'e']);
});

test('several expenses in one message', () => {
  const many = (s: string) => parseQuickMany(s, cats, [], today).map((x) => [x.note, x.amount, x.categoryId ?? null, x.date]);
  assert.deepEqual(many('瑞幸13 晚饭自助餐93'), [
    ['瑞幸', 13, null, today],
    ['晚饭自助餐', 93, 'food', today],
  ]);
  assert.deepEqual(many('昨天 午饭 35，外卖 28.5'), [
    ['午饭', 35, 'food', '2026-12-06'],
    ['外卖', 28.5, 'food', '2026-12-06'],
  ]);
  assert.deepEqual(many('乐高 99\n退款 奶茶 18'), [
    ['乐高', 99, 'toys', today],
    ['奶茶', -18, 'food', today],
  ]);
  // 数量和千分位不拆
  assert.deepEqual(many('奶茶 3 杯 45元'), [['奶茶 3 杯', 45, 'food', today]]);
  assert.deepEqual(many('3 杯奶茶 45'), [['3 杯奶茶', 45, 'food', today]]);
  assert.deepEqual(many('外卖 ¥1,280'), [['外卖', 1280, 'food', today]]);
  assert.deepEqual(many('35 午饭'), [['午饭', 35, 'food', today]]);
  assert.deepEqual(many('午饭 - 35'), [['午饭', 35, 'food', today]]);
  assert.deepEqual(many('午饭'), [['午饭', undefined, 'food', today]]);
  assert.equal(parseQuickMany(Array.from({ length: 15 }, (_, i) => `x${i + 1}`).join(' '), cats, [], today).length, 10);
});
