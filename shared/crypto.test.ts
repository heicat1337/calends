import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addressKey,
  autoSyncDue,
  fromUnits,
  klineAt,
  parseBlockscout,
  parseEsplora,
  parseSolana,
  summarize,
  validAddress,
  detectChain,
  validTxid,
  type CryptoSale,
  type CryptoTx,
} from './crypto.ts';

const tx = (p: Partial<CryptoTx>): CryptoTx => ({
  chain: 'LTC',
  address: 'Lme',
  txid: p.txid ?? `t${p.ts}`,
  ts: 0,
  dir: 'in',
  amount: '1',
  fee: '0',
  counterparties: ['Lpayer'],
  price: '100',
  priceSrc: 'test',
  note: '',
  ...p,
});
const sale = (p: Partial<CryptoSale>): CryptoSale => ({ id: 's', chain: 'LTC', ts: 1000, amount: '1', price: '150', fee: '0', note: '', ...p });

test('最小单位换算不经过浮点', () => {
  assert.equal(fromUnits('123456789', 8), '1.23456789');
  assert.equal(fromUnits(5, 8), '0.00000005');
  assert.equal(fromUnits('1000000000000000000', 18), '1');
  assert.equal(fromUnits('24763174300000', 18), '0.0000247631743');
  assert.equal(fromUnits(0, 8), '0');
});

test('地址格式粗检能挡住贴错链', () => {
  assert.ok(validAddress('ETH', '0xF801341c4C9eb2286Be84f1FEDc8915FC933F7aa'));
  assert.ok(validAddress('LTC', 'ltc1q2xu2xp2ezf0a5np73d2t8t0cq0wrnsnrhxz4mm'));
  assert.ok(validAddress('BTC', 'bc1pm9nukgee92dclkl8cc99d7qlcd0cfx0mwvwpftef65gutfcctaus77p46y'));
  assert.ok(!validAddress('BTC', 'ltc1q2xu2xp2ezf0a5np73d2t8t0cq0wrnsnrhxz4mm'));
  assert.ok(!validAddress('ETH', 'bc1qxyz'));
});

test('UTXO 交易按地址净额判断收入与转出，找零不算收入', () => {
  const recs = parseEsplora('BTC', 'me', [
    {
      txid: 'a',
      status: { confirmed: true, block_time: 10 },
      vin: [{ prevout: { scriptpubkey_address: 'x', value: 5000 } }],
      vout: [{ scriptpubkey_address: 'me', value: 3000 }],
    },
    {
      txid: 'b',
      fee: 100,
      status: { confirmed: true, block_time: 20 },
      vin: [{ prevout: { scriptpubkey_address: 'me', value: 3000 } }],
      vout: [
        { scriptpubkey_address: 'y', value: 1000 },
        { scriptpubkey_address: 'me', value: 1900 },
      ],
    },
    { txid: 'c', status: { confirmed: false }, vin: [], vout: [{ scriptpubkey_address: 'me', value: 1 }] },
  ]);
  assert.deepEqual(
    recs.map((r) => [r.txid, r.dir, r.amount, r.fee, r.counterparties]),
    [
      ['a', 'in', '0.00003', '0', ['x']],
      ['b', 'out', '0.00001', '0.000001', ['y']],
    ],
  );
});

test('ETH 普通交易与内部交易都算收入，失败的交易忽略', () => {
  const me = '0xAbC0000000000000000000000000000000000001';
  const t = parseBlockscout(me, 'tx', [
    { hash: 'h1', status: 'ok', timestamp: '2025-01-01T00:00:00Z', value: '1000000000000000000', from: { hash: '0x9' }, to: { hash: me } },
    { hash: 'h2', status: 'error', timestamp: '2025-01-01T00:00:00Z', value: '1', from: { hash: '0x9' }, to: { hash: me } },
    { hash: 'h3', status: 'ok', timestamp: '2025-01-02T00:00:00Z', value: '0', fee: { value: '21000' }, from: { hash: me.toLowerCase() }, to: { hash: '0x8' } },
  ]);
  const i = parseBlockscout(me, 'internal', [
    {
      transaction_hash: 'h4',
      index: 2,
      success: true,
      timestamp: '2025-01-03T00:00:00Z',
      value: '500000000000000000',
      from: { hash: '0x7' },
      to: { hash: me },
    },
  ]);
  assert.deepEqual(
    [...t, ...i].map((r) => [r.txid, r.dir, r.amount, r.fee]),
    [
      ['h1', 'in', '1', '0'],
      ['h3', 'out', '0', '0.000000000000021'],
      ['h4#i2', 'in', '0.5', '0'],
    ],
  );
});

test('FIFO：先收先卖，未卖部分按现价算未实现盈亏', () => {
  const txs = [tx({ ts: 1, amount: '1', price: '100' }), tx({ ts: 2, amount: '1', price: '200' })];
  const s = summarize('LTC', txs, [sale({ ts: 10, amount: '1.5', price: '300', fee: '5' })], ['Lme'], 'fifo', 400);
  assert.equal(s.cost, 300);
  assert.equal(s.sales[0].cost, 100 + 0.5 * 200);
  assert.equal(s.realized, 1.5 * 300 - 5 - 200);
  assert.equal(s.holding, 0.5);
  assert.equal(s.holdingCost, 100);
  assert.equal(s.unrealized, 0.5 * 400 - 100);
});

test('移动平均：按卖出时的平均成本扣减', () => {
  const txs = [tx({ ts: 1, amount: '1', price: '100' }), tx({ ts: 2, amount: '1', price: '200' })];
  const s = summarize('LTC', txs, [sale({ ts: 10, amount: '1', price: '300' })], ['Lme'], 'avg', null);
  assert.equal(s.sales[0].cost, 150);
  assert.equal(s.holdingCost, 150);
  assert.equal(s.unrealized, null);
});

test('自有地址之间互转不算收入，卖出不能用卖出之后才收到的币', () => {
  const txs = [tx({ ts: 1, amount: '1', counterparties: ['Lother'] }), tx({ ts: 5, amount: '2', price: '50' }), tx({ ts: 20, amount: '1' })];
  const s = summarize('LTC', txs, [sale({ ts: 10, amount: '3' })], ['Lme', 'Lother'], 'fifo', null);
  assert.equal(s.received, 3);
  assert.equal(s.sales[0].short, 1);
  assert.equal(s.holding, 1);
});

test('收款缺价格时成本是 NaN，不能悄悄变成 0', () => {
  const s = summarize('LTC', [tx({ ts: 1, price: null })], [sale({ ts: 10 })], ['Lme'], 'fifo', 100);
  assert.equal(s.missingPrice, 1);
  assert.ok(Number.isNaN(s.cost));
  assert.ok(Number.isNaN(s.realized));
});

test('K 线取该分钟开盘价，缺 K 线时最多向前借 10 分钟', () => {
  const k: Array<[number, string]> = [
    [60_000, '1'],
    [120_000, '2'],
  ];
  assert.equal(klineAt(k, 150), '2');
  assert.equal(klineAt(k, 61), '1');
  assert.equal(klineAt(k, 30), null);
  assert.equal(klineAt(k, 120 + 11 * 60), null);
});

test('SOL 地址：base58 公钥，区分大小写，不按 bech32 前缀转小写', () => {
  assert.ok(validAddress('SOL', '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'));
  assert.ok(!validAddress('SOL', '0xF801341c4C9eb2286Be84f1FEDc8915FC933F7aa'));
  assert.ok(!validAddress('SOL', '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWW0'));
  assert.ok(!validAddress('ETH', '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'));
  const a = 'bc1AbCdEfGhJkMnPqRsTuVwXyZ23456789abcdefghij';
  assert.ok(validAddress('SOL', a));
  assert.equal(addressKey('SOL', a), a);
  assert.equal(addressKey('BTC', 'BC1QABC'), 'bc1qabc');
});

test('SOL 交易按余额差记收入与转出，付费方的网络费单列', () => {
  const tx = (keys: string[], pre: number[], post: number[], fee = 5000, extra: Partial<{ writable: string[]; readonly: string[] }> = {}) => ({
    blockTime: 1_700_000_000,
    meta: { err: null, fee, preBalances: pre, postBalances: post, loadedAddresses: { writable: extra.writable ?? [], readonly: extra.readonly ?? [] } },
    transaction: { message: { accountKeys: keys } },
  });
  const recs = parseSolana('me', [
    // 别人付费转给我 1.5 SOL
    { signature: 'in1', tx: tx(['payer', 'me', 'sys'], [3e9, 1e9, 1], [3e9 - 1.5e9 - 5000, 2.5e9, 1]) },
    // 我付费转出 0.2 SOL
    { signature: 'out1', tx: tx(['me', 'bob', 'sys'], [2.5e9, 0, 1], [2.5e9 - 2e8 - 5000, 2e8, 1]) },
    // 只付了网络费（如失败交易）
    {
      signature: 'fee',
      tx: {
        ...tx(['me', 'prog'], [1e9, 1], [1e9 - 5000, 1]),
        meta: { ...tx(['me', 'prog'], [1e9, 1], [1e9 - 5000, 1]).meta, err: { InstructionError: [0, 'Custom'] } },
      },
    },
    // 我在地址查找表加载的账户里收到 SOL
    { signature: 'lut', tx: tx(['payer', 'sys'], [9e9, 1, 0], [9e9 - 1e8 - 5000, 1, 1e8], 5000, { writable: ['me'] }) },
    // 余额不变（只动了 SPL 代币）不记
    { signature: 'spl', tx: tx(['payer', 'me'], [1e9, 5e8], [1e9 - 5000, 5e8]) },
    // 没有时间的不记
    { signature: 'nt', tx: { ...tx(['payer', 'me'], [1e9, 0], [0, 1e9]), blockTime: null } },
  ]);
  assert.deepEqual(
    recs.map((r) => [r.txid, r.dir, r.amount, r.fee, r.counterparties.join(',')]),
    [
      ['in1', 'in', '1.5', '0', 'payer'],
      ['out1', 'out', '0.2', '0.000005', 'bob'],
      ['fee', 'out', '0', '0.000005', ''],
      ['lut', 'in', '0.1', '0', 'payer'],
    ],
  );
  assert.ok(recs.every((r) => r.chain === 'SOL' && r.ts === 1_700_000_000));
});

test('SOL 付费方同笔收到少量 SOL 时网络费按净支出封顶', () => {
  const [r] = parseSolana('me', [
    {
      signature: 'x',
      tx: {
        blockTime: 1,
        meta: { fee: 5000, preBalances: [1e9, 1e6], postBalances: [1e9 - 2000, 1e6 - 3000] },
        transaction: { message: { accountKeys: ['me', 'pool'] } },
      },
    },
  ]);
  assert.deepEqual([r.dir, r.amount, r.fee], ['out', '0', '0.000002']);
});

test('按交易添加：各链的交易 ID 格式', () => {
  const sig = '5aCqu8Q8tPkz6EdYqepB7V3QXneZthJsLRrMP2EZSUCB13A9wESu9RZbBZwauZBsibmofnM9pBNxYrgTW6cPyriN';
  assert.ok(validTxid('SOL', sig));
  assert.ok(validTxid('SOL', ` ${sig} `));
  assert.ok(!validTxid('SOL', '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'));
  assert.ok(!validTxid('SOL', `${sig.slice(0, -1)}0`));
  assert.ok(!validTxid('ETH', sig));
  const hex = '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b';
  assert.ok(validTxid('BTC', hex));
  assert.ok(validTxid('LTC', hex.toUpperCase()));
  assert.ok(!validTxid('BTC', `0x${hex}`));
  assert.ok(validTxid('ETH', `0x${hex}`));
  assert.ok(!validTxid('ETH', hex));
  assert.ok(!validTxid('SOL', hex.replace(/a/g, '0')));
  assert.ok(!validTxid('BTC', hex.slice(1)));
});

test('持仓均价随卖出变化；摊薄成本即回本价', () => {
  // 10 个 @100、10 个 @80，之后 @90 卖出 5 个（手续费 5）
  const txs = [tx({ ts: 100, amount: '10', price: '100' }), tx({ ts: 200, amount: '10', price: '80' })];
  const sales = [sale({ ts: 300, amount: '5', price: '90', fee: '5' })];
  const fifo = summarize('LTC', txs, sales, [], 'fifo', 60);
  assert.equal(fifo.cost, 1800);
  assert.equal(fifo.proceeds, 445);
  assert.equal(fifo.holdingCost, 1300); // 剩 5 @100 + 10 @80
  assert.ok(Math.abs(fifo.holdingAvg! - 1300 / 15) < 1e-9);
  assert.ok(Math.abs(fifo.diluted! - (1800 - 445) / 15) < 1e-9);
  // 剩余持仓按摊薄成本全部卖出时，总盈亏为 0
  assert.ok(Math.abs(fifo.realized + (fifo.diluted! * fifo.holding - fifo.holdingCost)) < 1e-9);
  // 摊薄成本与成本方法无关；平均成本下持仓均价不变
  const avg = summarize('LTC', txs, sales, [], 'avg', 60);
  assert.ok(Math.abs(avg.diluted! - fifo.diluted!) < 1e-9);
  assert.ok(Math.abs(avg.holdingAvg! - 90) < 1e-9);
});

test('摊薄成本的边界：全部卖完、已回本、缺价格', () => {
  const txs = [tx({ ts: 100, amount: '2', price: '100' })];
  assert.equal(summarize('LTC', txs, [sale({ ts: 200, amount: '2', price: '120' })], [], 'fifo', 60).diluted, null);
  const back = summarize('LTC', txs, [sale({ ts: 200, amount: '1', price: '250' })], [], 'fifo', 60);
  assert.ok(back.diluted! < 0);
  const missing = summarize('LTC', [...txs, tx({ ts: 150, txid: 'm', amount: '1', price: null })], [], [], 'fifo', 60);
  assert.ok(Number.isNaN(missing.diluted!));
  assert.ok(Number.isNaN(missing.holdingAvg!));
});

test('自动同步：按设置的间隔触发，留 1 分钟余量', () => {
  const h = 3_600_000;
  assert.equal(autoSyncDue({ interval: 0 }, h), false);
  assert.equal(autoSyncDue({ interval: 60 }, h), true);
  assert.equal(autoSyncDue({ interval: 60, lastRun: 0 }, h - 30_000), true, '定时器早触发 30 秒也算到期');
  assert.equal(autoSyncDue({ interval: 60, lastRun: 0 }, 45 * 60_000), false);
  assert.equal(autoSyncDue({ interval: 15, lastRun: 0 }, 15 * 60_000), true);
  assert.equal(autoSyncDue({ interval: 1440, lastRun: 0 }, 23 * h), false);
  assert.equal(autoSyncDue({ interval: 60, lastRun: 10 * h }, h), true, '记录的时间在未来（时钟被调过）时照常跑');
});

test('粘贴地址自动识别链：格式唯一时直接切换，同时符合几条链时保留当前选择', () => {
  assert.equal(detectChain('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', 'LTC'), 'BTC');
  assert.equal(detectChain('ltc1q2xu2xp2ezf0a5np73d2t8t0cq0wrnsnrhxz4mm', 'BTC'), 'LTC');
  assert.equal(detectChain('0xF801341c4C9eb2286Be84f1FEDc8915FC933F7aa', 'SOL'), 'ETH');
  assert.equal(detectChain('  0xF801341c4C9eb2286Be84f1FEDc8915FC933F7aa  '), 'ETH');
  // Solana 地址长度 44，超出比特币系 base58 的长度范围
  assert.equal(detectChain('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', 'LTC'), 'SOL');
  // 3 开头的 P2SH 地址 BTC 和 LTC 都可能：当前选 LTC 就留在 LTC，没有选择时按 BTC
  assert.equal(detectChain('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', 'LTC'), 'LTC');
  assert.equal(detectChain('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy'), 'BTC');
  assert.equal(detectChain('not an address', 'LTC'), null);
  assert.equal(detectChain('', 'LTC'), null);
});
