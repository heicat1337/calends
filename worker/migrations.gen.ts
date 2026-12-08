// 由 scripts/migrations.mjs 生成，请勿手改
export const MIGRATIONS: Array<{ name: string; statements: string[] }> = [
  {
    "name": "0001_init.sql",
    "statements": [
      "-- 单用户账本：订阅与支付方式以 JSON 文档存储，便于前端模型演进\nCREATE TABLE subscriptions (\n  id TEXT PRIMARY KEY,\n  data TEXT NOT NULL,\n  updated_at TEXT NOT NULL DEFAULT (datetime('now'))\n)",
      "CREATE TABLE methods (\n  id TEXT PRIMARY KEY,\n  data TEXT NOT NULL,\n  updated_at TEXT NOT NULL DEFAULT (datetime('now'))\n)",
      "-- settings / fx 等单值\nCREATE TABLE kv (\n  key TEXT PRIMARY KEY,\n  value TEXT NOT NULL,\n  updated_at TEXT NOT NULL DEFAULT (datetime('now'))\n)",
      "CREATE TABLE sessions (\n  token_hash TEXT PRIMARY KEY,\n  expires_at INTEGER NOT NULL,\n  created_at TEXT NOT NULL DEFAULT (datetime('now')),\n  user_agent TEXT\n)",
      "-- 先占位后发信，dedupe_key 保证同一提醒只发一次\nCREATE TABLE notify_log (\n  dedupe_key TEXT PRIMARY KEY,\n  kind TEXT NOT NULL,\n  subject TEXT NOT NULL,\n  status TEXT NOT NULL,\n  error TEXT,\n  sent_at TEXT NOT NULL DEFAULT (datetime('now'))\n)",
      "CREATE TABLE login_attempts (\n  ip TEXT PRIMARY KEY,\n  fails INTEGER NOT NULL,\n  window_start INTEGER NOT NULL\n)"
    ]
  },
  {
    "name": "0002_fx_daily.sql",
    "statements": [
      "-- 历史汇率：每个扣款日一行，USD 为基准（rates JSON 中 1 USD = x 外币）\nCREATE TABLE fx_daily (\n  date TEXT PRIMARY KEY,\n  rates TEXT NOT NULL,\n  source TEXT NOT NULL,\n  fetched_at TEXT NOT NULL DEFAULT (datetime('now'))\n);\n"
    ]
  },
  {
    "name": "0003_auth.sql",
    "statements": [
      "-- 登录：Passkey 凭据与一次性挑战（密码哈希存在 kv 的 auth 键里）\nCREATE TABLE passkeys (\n  id TEXT PRIMARY KEY,\n  public_key TEXT NOT NULL,\n  counter INTEGER NOT NULL DEFAULT 0,\n  transports TEXT,\n  name TEXT NOT NULL,\n  created_at TEXT NOT NULL DEFAULT (datetime('now')),\n  last_used_at TEXT\n)",
      "CREATE TABLE auth_challenges (\n  id TEXT PRIMARY KEY,\n  challenge TEXT NOT NULL,\n  kind TEXT NOT NULL,\n  expires_at INTEGER NOT NULL\n)"
    ]
  },
  {
    "name": "0004_session_devices.sql",
    "statements": [
      "-- 登录设备：记录来源，供设置页列出并单独移出\nALTER TABLE sessions ADD COLUMN ip TEXT",
      "ALTER TABLE sessions ADD COLUMN location TEXT",
      "ALTER TABLE sessions ADD COLUMN method TEXT",
      "ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER"
    ]
  },
  {
    "name": "0005_chats.sql",
    "statements": [
      "-- AI 助手的聊天记录：一行一个对话，data 存 { createdAt, turns, history }（图片不存，只留占位）\nCREATE TABLE IF NOT EXISTS chats (\n  id TEXT PRIMARY KEY,\n  data TEXT NOT NULL,\n  updated_at TEXT NOT NULL DEFAULT (datetime('now'))\n);\n"
    ]
  },
  {
    "name": "0006_notify_retry.sql",
    "statements": [
      "-- 保留失败提醒快照；首次发送后最多在之后整点补发三次。\nALTER TABLE notify_log ADD COLUMN digest TEXT",
      "ALTER TABLE notify_log ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE notify_log ADD COLUMN retry_at INTEGER",
      "CREATE INDEX notify_retry ON notify_log(status, retry_at)"
    ]
  },
  {
    "name": "0007_state_rev.sql",
    "statements": [
      "-- One ledger revision, shared by Cloudflare D1 and Docker SQLite.\nINSERT INTO kv (key, value) VALUES ('rev', '0') ON CONFLICT(key) DO NOTHING",
      "-- Triggers run inside the writer's transaction, including direct SQL and batch writes.\n-- The kv allow-list excludes rev, even when recursive_triggers is enabled.\nCREATE TRIGGER rev_subscriptions_insert AFTER INSERT ON subscriptions\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_subscriptions_update AFTER UPDATE ON subscriptions\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_subscriptions_delete AFTER DELETE ON subscriptions\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_methods_insert AFTER INSERT ON methods\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_methods_update AFTER UPDATE ON methods\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_methods_delete AFTER DELETE ON methods\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_fx_daily_insert AFTER INSERT ON fx_daily\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_fx_daily_update AFTER UPDATE ON fx_daily\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_fx_daily_delete AFTER DELETE ON fx_daily\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_kv_insert AFTER INSERT ON kv\nWHEN NEW.key IN ('settings', 'people', 'prefs', 'fx')\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_kv_update AFTER UPDATE ON kv\nWHEN NEW.key IN ('settings', 'people', 'prefs', 'fx') OR OLD.key IN ('settings', 'people', 'prefs', 'fx')\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_kv_delete AFTER DELETE ON kv\nWHEN OLD.key IN ('settings', 'people', 'prefs', 'fx')\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND"
    ]
  },
  {
    "name": "0008_session_name.sql",
    "statements": [
      "-- Owner-chosen device name; NULL falls back to the browser and OS parsed from user_agent.\nALTER TABLE sessions ADD COLUMN name TEXT"
    ]
  },
  {
    "name": "0009_files.sql",
    "statements": [
      "-- File center metadata. Content lives in object storage (R2 on Cloudflare, the data directory in Docker), keyed by sha256.\n-- A file is softly linked to a subscription by (sub_id, kind, date); sub_id NULL means unlinked.\nCREATE TABLE files (\n  id TEXT PRIMARY KEY,\n  sha256 TEXT NOT NULL,\n  name TEXT NOT NULL,\n  mime TEXT NOT NULL,\n  size INTEGER NOT NULL,\n  sub_id TEXT,\n  kind TEXT,\n  date TEXT,\n  -- JSON snapshot {name, kind, date} written when the linked subscription is deleted.\n  orphan TEXT,\n  thumb INTEGER NOT NULL DEFAULT 0,\n  created_at TEXT NOT NULL\n)",
      "CREATE INDEX files_sub ON files (sub_id)",
      "CREATE INDEX files_sha ON files (sha256)",
      "CREATE TRIGGER rev_files_insert AFTER INSERT ON files\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_files_update AFTER UPDATE ON files\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND",
      "CREATE TRIGGER rev_files_delete AFTER DELETE ON files\nBEGIN\n  UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev';\nEND"
    ]
  },
  {
    "name": "0010_file_pages.sql",
    "statements": [
      "-- Store PDF page count so multi-page documents can render stacked previews without re-reading the file.\nALTER TABLE files ADD COLUMN pages INTEGER;\n"
    ]
  },
  {
    "name": "0011_file_receipts.sql",
    "statements": [
      "-- Link collection receipt attachments directly to a shared-plan member receipt or proxy receipt id.\nALTER TABLE files ADD COLUMN receipt_id TEXT",
      "CREATE INDEX files_receipt ON files (sub_id, receipt_id)"
    ]
  },
  {
    "name": "0012_crypto.sql",
    "statements": [
      "-- 链上收款：登记的 BTC/LTC/ETH 地址、从链上拉到的流水（含上链时的美元单价）、手动记的卖出，以及 K 线价格缓存。\nCREATE TABLE crypto_addresses (\n  chain TEXT NOT NULL,\n  address TEXT NOT NULL,\n  label TEXT NOT NULL DEFAULT '',\n  cursor TEXT,\n  complete INTEGER NOT NULL DEFAULT 0,\n  synced_at INTEGER,\n  created_at TEXT NOT NULL DEFAULT (datetime('now')),\n  PRIMARY KEY (chain, address)\n)",
      "CREATE TABLE crypto_txs (\n  chain TEXT NOT NULL,\n  address TEXT NOT NULL,\n  txid TEXT NOT NULL,\n  dir TEXT NOT NULL,\n  ts INTEGER NOT NULL,\n  amount TEXT NOT NULL,\n  fee TEXT NOT NULL DEFAULT '0',\n  counterparties TEXT NOT NULL DEFAULT '[]',\n  price TEXT,\n  price_src TEXT,\n  note TEXT NOT NULL DEFAULT '',\n  PRIMARY KEY (chain, address, txid, dir)\n)",
      "CREATE INDEX crypto_txs_ts ON crypto_txs (chain, ts)",
      "CREATE TABLE crypto_sales (\n  id TEXT PRIMARY KEY,\n  chain TEXT NOT NULL,\n  ts INTEGER NOT NULL,\n  amount TEXT NOT NULL,\n  price TEXT NOT NULL,\n  fee TEXT NOT NULL DEFAULT '0',\n  note TEXT NOT NULL DEFAULT ''\n)"
    ]
  },
  {
    "name": "0013_budget.sql",
    "statements": [
      "-- 日常预算：按类别每月放一笔额度，花费从里面扣，没花完的累计下来，攒下的钱用转出记录拿走。\n-- amounts 是额度历史 JSON：[{ \"from\": \"YYYY-MM\", \"amount\": 1500 }]，第一项的月份就是开始月份。\nCREATE TABLE budget_categories (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL,\n  currency TEXT NOT NULL,\n  amounts TEXT NOT NULL,\n  end_month TEXT,\n  icon TEXT NOT NULL DEFAULT '',\n  sort INTEGER NOT NULL DEFAULT 0,\n  created_at TEXT NOT NULL DEFAULT (datetime('now'))\n)",
      "-- 花费：金额为类别币种，退款为负\nCREATE TABLE budget_entries (\n  id TEXT PRIMARY KEY,\n  category_id TEXT NOT NULL,\n  date TEXT NOT NULL,\n  amount REAL NOT NULL,\n  note TEXT NOT NULL DEFAULT '',\n  source TEXT NOT NULL DEFAULT 'web',\n  created_at TEXT NOT NULL DEFAULT (datetime('now'))\n)",
      "CREATE INDEX budget_entries_cat_date ON budget_entries (category_id, date)",
      "CREATE INDEX budget_entries_date ON budget_entries (date)",
      "-- 转出：把信封里攒下的钱拿去小荷包、投资等；金额为类别币种，转回为负\nCREATE TABLE budget_transfers (\n  id TEXT PRIMARY KEY,\n  category_id TEXT NOT NULL,\n  date TEXT NOT NULL,\n  amount REAL NOT NULL,\n  dest TEXT NOT NULL DEFAULT '',\n  note TEXT NOT NULL DEFAULT '',\n  created_at TEXT NOT NULL DEFAULT (datetime('now'))\n)",
      "CREATE INDEX budget_transfers_cat_date ON budget_transfers (category_id, date)"
    ]
  },
  {
    "name": "0014_budget_quick.sql",
    "statements": [
      "-- 一句话记账：类别关键词，以及等待确认的草稿（来自 Telegram 或快捷指令，确认后才写入 budget_entries）\nALTER TABLE budget_categories ADD COLUMN keywords TEXT NOT NULL DEFAULT ''",
      "CREATE TABLE budget_drafts (\n  id TEXT PRIMARY KEY,\n  data TEXT NOT NULL,\n  created_at INTEGER NOT NULL\n)"
    ]
  },
  {
    "name": "0015_budget_fixed.sql",
    "statements": [
      "-- 固定支出：类别每月几号自动记一笔（如房租）。JSON：{ amount, day, note, since, through }，through 是已经记过的最后一个月\nALTER TABLE budget_categories ADD COLUMN fixed TEXT;\n"
    ]
  },
  {
    "name": "0016_toki.sql",
    "statements": [
      "-- 推送到 Toki 的记录：每件事（续费、试用到期）一行，推成功后不再推；失败的下一轮再试，最多 5 次\nCREATE TABLE toki_pushes (\n  key TEXT PRIMARY KEY,\n  status TEXT NOT NULL,\n  attempts INTEGER NOT NULL DEFAULT 0,\n  error TEXT,\n  pushed_at TEXT NOT NULL DEFAULT (datetime('now'))\n);\n"
    ]
  }
];
