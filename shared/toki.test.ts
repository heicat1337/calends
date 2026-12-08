import assert from 'node:assert/strict';
import { test } from 'node:test';
import { morningIso, pickTodoTool, todoArgs, tokiEvents } from './toki.ts';
import { DEFAULT_SETTINGS, type AppState, type Subscription } from './types.ts';

const sub = (over: Partial<Subscription>): Subscription => ({
  id: 'x',
  name: 'Fictional',
  price: 10,
  currency: 'USD',
  category: 'tools',
  tags: [],
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-15',
  status: 'active',
  ...over,
});
const state = (subs: Subscription[], remindDays = 3): AppState =>
  ({ subscriptions: subs, methods: [], settings: { ...DEFAULT_SETTINGS, timezone: 'UTC', remindDays }, fx: { base: 'USD', rates: {} } }) as unknown as AppState;

test('renewals and trial ends within three days, each with a stable key', () => {
  const s = state([
    sub({ id: 'music', name: 'Fictional Music' }),
    sub({ id: 'far', name: 'Far away', start: '2026-01-25' }),
    sub({ id: 'trial', name: 'Fictional Trial', status: 'trial', trialEnd: '2026-12-14', start: '2026-12-01' }),
  ]);
  const ev = tokiEvents(s, '2026-12-12');
  assert.deepEqual(
    ev.map((e) => [e.key, e.kind, e.date]),
    [
      ['trial:trial:2026-12-14', 'trial', '2026-12-14'],
      ['renew:music:2026-12-15', 'renew', '2026-12-15'],
    ],
  );
  // 第 4 天的不推；当天的推
  assert.equal(
    tokiEvents(s, '2026-12-11').some((e) => e.subId === 'music'),
    false,
  );
  assert.equal(
    tokiEvents(s, '2026-12-15').some((e) => e.key === 'renew:music:2026-12-15'),
    true,
  );
});

test('reminders turned off for a subscription or by default are not pushed', () => {
  assert.deepEqual(tokiEvents(state([sub({ id: 'm', remindDays: -1 })]), '2026-12-13'), []);
  assert.deepEqual(tokiEvents(state([sub({ id: 'm' })], -1), '2026-12-13'), []);
  assert.equal(tokiEvents(state([sub({ id: 'm', remindDays: 7 })], -1), '2026-12-13').length, 1);
  // 已停用的不推
  assert.deepEqual(tokiEvents(state([sub({ id: 'm', status: 'cancelled', end: '2026-11-30' })]), '2026-12-13'), []);
});

test('picks the create-todo tool and maps title, due and notes fields', () => {
  const tools = [
    { name: 'list_todos', inputSchema: { properties: { limit: { type: 'number' } } } },
    {
      name: 'create_todo',
      inputSchema: {
        properties: { title: { type: 'string' }, due_date: { type: 'string', format: 'date' }, notes: { type: 'string' } },
        required: ['title'],
      },
    },
  ];
  const m = pickTodoTool(tools)!;
  assert.deepEqual(m, { tool: 'create_todo', title: 'title', due: 'due_date', dueKind: 'date', notes: 'notes' });
  assert.deepEqual(todoArgs(m, 'T', 'N', '2026-12-15', 'Asia/Shanghai'), { title: 'T', due_date: '2026-12-15', notes: 'N' });
  // 日期时间字段：当地上午 9 点，带时区偏移
  const dt = pickTodoTool([
    { name: 'add_task', inputSchema: { properties: { content: { type: 'string' }, dueAt: { type: 'string', description: 'ISO 8601 datetime' } } } },
  ])!;
  assert.deepEqual(todoArgs(dt, 'T', 'N', '2026-12-15', 'Asia/Shanghai'), { content: 'T', dueAt: '2026-12-15T09:00:00+08:00' });
  // 有填不上的必填字段：不用
  assert.equal(pickTodoTool([{ name: 'create_todo', inputSchema: { properties: { title: {}, list_id: {} }, required: ['title', 'list_id'] } }]), undefined);
  // 没有创建待办的工具
  assert.equal(pickTodoTool([{ name: 'search_matters', inputSchema: { properties: { query: {} } } }]), undefined);
});

test('morning time keeps the local offset', () => {
  assert.equal(morningIso('2026-12-15', 'UTC'), '2026-12-15T09:00:00+00:00');
  assert.equal(morningIso('2026-07-01', 'America/New_York'), '2026-07-01T09:00:00-04:00');
  assert.equal(morningIso('2026-12-15', 'Asia/Kolkata'), '2026-12-15T09:00:00+05:30');
  assert.equal(morningIso('2026-12-15', 'Not/AZone'), '2026-12-15T09:00:00+00:00');
});
