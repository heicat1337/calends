-- 日常预算：按类别每月放一笔额度，花费从里面扣，没花完的累计下来，攒下的钱用转出记录拿走。
-- amounts 是额度历史 JSON：[{ "from": "YYYY-MM", "amount": 1500 }]，第一项的月份就是开始月份。
CREATE TABLE budget_categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  currency TEXT NOT NULL,
  amounts TEXT NOT NULL,
  end_month TEXT,
  icon TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- 花费：金额为类别币种，退款为负
CREATE TABLE budget_entries (
  id TEXT PRIMARY KEY,
  category_id TEXT NOT NULL,
  date TEXT NOT NULL,
  amount REAL NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'web',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX budget_entries_cat_date ON budget_entries (category_id, date);
CREATE INDEX budget_entries_date ON budget_entries (date);
-- 转出：把信封里攒下的钱拿去小荷包、投资等；金额为类别币种，转回为负
CREATE TABLE budget_transfers (
  id TEXT PRIMARY KEY,
  category_id TEXT NOT NULL,
  date TEXT NOT NULL,
  amount REAL NOT NULL,
  dest TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX budget_transfers_cat_date ON budget_transfers (category_id, date);
