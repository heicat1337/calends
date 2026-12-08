-- 推送到 Toki 的记录：每件事（续费、试用到期）一行，推成功后不再推；失败的下一轮再试，最多 5 次
CREATE TABLE toki_pushes (
  key TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  pushed_at TEXT NOT NULL DEFAULT (datetime('now'))
);
