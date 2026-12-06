-- 链上收款：登记的 BTC/LTC/ETH 地址、从链上拉到的流水（含上链时的美元单价）、手动记的卖出，以及 K 线价格缓存。
CREATE TABLE crypto_addresses (
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  cursor TEXT,
  complete INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (chain, address)
);
CREATE TABLE crypto_txs (
  chain TEXT NOT NULL,
  address TEXT NOT NULL,
  txid TEXT NOT NULL,
  dir TEXT NOT NULL,
  ts INTEGER NOT NULL,
  amount TEXT NOT NULL,
  fee TEXT NOT NULL DEFAULT '0',
  counterparties TEXT NOT NULL DEFAULT '[]',
  price TEXT,
  price_src TEXT,
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (chain, address, txid, dir)
);
CREATE INDEX crypto_txs_ts ON crypto_txs (chain, ts);
CREATE TABLE crypto_sales (
  id TEXT PRIMARY KEY,
  chain TEXT NOT NULL,
  ts INTEGER NOT NULL,
  amount TEXT NOT NULL,
  price TEXT NOT NULL,
  fee TEXT NOT NULL DEFAULT '0',
  note TEXT NOT NULL DEFAULT ''
);
