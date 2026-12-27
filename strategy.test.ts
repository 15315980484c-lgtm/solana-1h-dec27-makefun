import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Strategy, signalFor, dipSizeBps, PARAMS } from './strategy.ts';
import type { BookView, SymbolView } from './strategy.ts';

const EQUITY = 10_000_000_000n; // 10,000 USDC at 6 decimals

function view(over: Partial<SymbolView>): SymbolView {
  return {
    symbol: 'SOL',
    closes: [],
    qty: 0n,
    valueQuote: 0n,
    avgEntry: 0,
    weightRoomQuote: EQUITY / 4n,
    ...over,
  };
}

function book(symbols: SymbolView[], over: Partial<BookView> = {}): BookView {
  return {
    cashQuote: EQUITY,
    equityQuote: EQUITY,
    minNotionalQuote: 1_000_000n,
    firstTradable: false,
    symbols,
    ...over,
  };
}

/** Flat-ish noisy history ending in a sharp dip below the mean. */
function dipHistory(): number[] {
  const closes: number[] = [];
  for (let i = 0; i < 30; i++) closes.push(100 + Math.sin(i * 1.7) * 0.8);
  closes.push(97.5);
  return closes;
}

test('signal flags a dip below the slow mean with sane volatility', () => {
  const sig = signalFor(dipHistory());
  assert.ok(sig !== null);
  assert.equal(sig.isDip, true);
  assert.equal(sig.volOk, true);
  assert.ok(sig.deviationBps < -100);
});

test('signal needs minimum history and rejects flat dead markets', () => {
  assert.equal(signalFor([100, 101, 102]), null);
  const flat = signalFor(new Array(30).fill(100));
  assert.ok(flat !== null);
  assert.equal(flat.volOk, false);
  assert.equal(flat.isDip, false);
});

test('dip size grows with depth but respects the cap', () => {
  const shallow = dipSizeBps({
    deviationBps: -60, volBps: 50, fastReturnBps: 0, dipThresholdBps: 55, isDip: true, volOk: true,
  });
  const deep = dipSizeBps({
    deviationBps: -600, volBps: 50, fastReturnBps: 0, dipThresholdBps: 55, isDip: true, volOk: true,
  });
  assert.ok(deep > shallow);
  assert.ok(deep <= PARAMS.dipMaxBps);
});

test('flat book buys the dip within weight room and cash reserve', () => {
  const s = new Strategy();
  const orders = s.decide(book([view({ closes: dipHistory() })]));
  assert.equal(orders.length, 1);
  const order = orders[0]!;
  assert.equal(order.side, 'buy');
  if (order.side === 'buy') {
    assert.ok(order.notionalQuote <= EQUITY / 4n);
    assert.ok(order.notionalQuote >= 1_000_000n);
  }
});

test('buy is clipped by weight room and skipped below min notional', () => {
  const s = new Strategy();
  const tiny = s.decide(book([view({ closes: dipHistory(), weightRoomQuote: 500_000n })]));
  assert.equal(tiny.length, 0);
  const s2 = new Strategy();
  const clipped = s2.decide(book([view({ closes: dipHistory(), weightRoomQuote: 50_000_000n })]));
  assert.equal(clipped.length, 1);
  if (clipped[0]!.side === 'buy') assert.equal(clipped[0]!.notionalQuote, 50_000_000n);
});

test('stop-loss exits the whole position', () => {
  const closes = dipHistory();
  const price = closes[closes.length - 1]!;
  const s = new Strategy();
  const orders = s.decide(
    book([view({ closes, qty: 5_000_000n, valueQuote: 500_000_000n, avgEntry: price * 1.05 })]),
  );
  assert.deepEqual(orders, [{ side: 'sell', symbol: 'SOL', qty: 5_000_000n }]);
});

test('take-profit exits when price is back above the mean', () => {
  const closes: number[] = [];
  for (let i = 0; i < 30; i++) closes.push(100 + Math.sin(i * 1.7) * 0.8);
  closes.push(103);
  const s = new Strategy();
  const orders = s.decide(
    book([view({ closes, qty: 5_000_000n, valueQuote: 500_000_000n, avgEntry: 100 })]),
  );
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'sell');
});

test('crash guard blocks dip buys in a free fall', () => {
  const closes: number[] = [];
  for (let i = 0; i < 24; i++) closes.push(100 + Math.sin(i) * 0.5);
  for (let i = 1; i <= 7; i++) closes.push(100 - i * 1.6);
  const s = new Strategy();
  const orders = s.decide(book([view({ closes })]));
  assert.equal(orders.length, 0);
});

test('decisions are deterministic for identical histories', () => {
  const a = new Strategy().decide(book([view({ closes: dipHistory() })]));
  const b = new Strategy().decide(book([view({ closes: dipHistory() })]));
  assert.deepEqual(a, b);
});
