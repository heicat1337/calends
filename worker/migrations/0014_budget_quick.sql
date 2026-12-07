-- 一句话记账：类别关键词，以及等待确认的草稿（来自 Telegram 或快捷指令，确认后才写入 budget_entries）
ALTER TABLE budget_categories ADD COLUMN keywords TEXT NOT NULL DEFAULT '';
CREATE TABLE budget_drafts (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
