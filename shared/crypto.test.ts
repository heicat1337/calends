import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromUnits, klineAt, parseBlockscout, parseEsplora, summarize, validAddress, type CryptoSale, type CryptoTx } from './crypto.ts';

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
