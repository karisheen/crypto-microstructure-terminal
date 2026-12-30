import { test } from 'node:test';
import assert from 'node:assert/strict';
import { explainEvent } from './lab/event-explanation.ts';
import type { EventExplanation } from './lab/event-explanation.ts';
import { traceLevel } from './lab/level-model.ts';
import type { LevelFlow, LevelPoint, LevelTrace } from './lab/level-model.ts';
import type { Depth, Print, Series } from './lab/model.ts';

const S = 1_000_000_000n;
const trade = (side: Print['side'], size: string, t = 5n * S, segment = 'source-a'): Print =>
  ({ t, price: '100', size, side, segment });
const flow = (prints: readonly Print[], buy: string | null, sell: string | null, unknown: string | null, volume: string | null): LevelFlow =>
  ({ prints, buy, sell, unknown, volume });
const empty = flow([], null, null, null, null);
const book = (t: bigint, size: string | null, ref = 'sample'): Depth => ({
  t, observed: t, segment: 'book-source-a', ref, bids: size === null ? [] : [['100', size]], asks: [['101', '8']],
});
const point = (t: bigint, size: string | null, status: LevelPoint['status'] = 'best', ref = 'sample'): LevelPoint => ({
  book: book(t, size, ref), size, orders: null, opposite: null, status,
  bestBid: '100', bestAsk: '101', spread: '1', touchImbalance: null,
});
const sold = flow([trade('sell', '3'), trade('sell', '5')], null, '8', '0', '8');
function trace(patch: Partial<LevelTrace> = {}): LevelTrace {
  return { target: { kind: 'print', t: 5n * S, price: '100' }, side: 'bid', grouped: false, high: null,
    points: [point(0n, '10'), point(10n * S, '10')], before: point(0n, '10'), after: point(10n * S, '10'),
    narrow: sold, wider: sold, boundary: [], change: '0', residual: '8', reasons: [], ...patch };
}
const all = (value: EventExplanation): string => `${value.observed} ${value.unresolved} ${value.needed}`;

test('at timestamp uses exact-price observations and a strictly earlier book, never future bracket evidence', () => {
  const narrow = explainEvent(trace({
    after: point(10n * S, '999', 'best', 'future-private'),
    wider: flow([trade('sell', '900')], null, '900', '0', '900'),
    change: '989', residual: '1889', reasons: ['future continuity break'],
  }), false, 'lots');
  assert.match(narrow.observed, /2 observed prints/);
  assert.match(narrow.observed, /8 lots sold/);
  assert.match(narrow.observed, /10 lots/);
  assert.match(narrow.observed, /5 s before/);
  assert.doesNotMatch(all(narrow), /999|900|989|1889|future-private|continuity break|later book observation|after the pin/);
  assert.deepEqual(narrow, explainEvent(trace({ after: null, wider: empty, change: null, residual: null, reasons: [] }), false, 'lots'));
  const lateReceipt = explainEvent(trace({
    before: { ...point(0n, '999'), book: { ...book(0n, '999'), observed: 6n * S } },
  }), false, 'lots');
  assert.match(lateReceipt.observed, /8 lots sold/);
  assert.match(lateReceipt.unresolved, /No strictly earlier book receipt/);
  assert.doesNotMatch(all(lateReceipt), /999|1 s after|book sampled|later book observation/i);
});

test('wide mode distinguishes observed print activity from dated sampled resting sizes and arithmetic residual', () => {
  const result = explainEvent(trace({
    before: point(0n, '2.00260', 'away'), after: point(10n * S, '1.10480'),
    narrow: flow([trade('sell', '1.23817')], null, '1.23817', '0', '1.23817'),
    wider: flow([trade('sell', '1.23817'), trade('sell', '0.00919', 8n * S)], null, '1.24736', '0', '1.24736'),
    change: '-0.89780', residual: '0.34956',
  }), true, 'BTC');
  assert.match(result.observed, /1\.23817 BTC sold/);
  assert.match(result.observed, /1\.24736 BTC sold/);
  assert.match(result.observed, /2\.00260 BTC away from the touch/);
  assert.match(result.observed, /1\.10480 BTC/);
  assert.match(result.observed, /5 s before/);
  assert.match(result.observed, /5 s after/);
  assert.match(result.observed, /decreased by 0\.89780 BTC/);
  assert.match(result.observed, /residual.*\+0\.34956 BTC/);
  assert.doesNotMatch(result.observed, /; (Across|Book|Size|The arithmetic)/);
  assert.match(result.observed, /At the pinned price and timestamp, there was 1 observed print.*\. Across the admitted exact-price interval, there were 2 observed prints/);
  assert.match(result.unresolved, /fell less than.*selling/);
  assert.match(result.unresolved, /does not prove replenishment/);
  assert.match(result.needed, /complete, ordered exact-price book updates/i);
  assert.doesNotMatch(all(result), /refill occurred|cancellation occurred|iceberg|absorbed|parent order/);
});

test('opposite signs, ask versus bid and observed zero are distinct, without treating sizes as traded quantities', () => {
  const buys = flow([trade('buy', '8')], '8', null, '0', '8');
  const ask = explainEvent(trace({ side: 'ask', wider: buys, narrow: buys, before: point(0n, '10'), after: point(10n * S, '12'), change: '2', residual: '10' }), true, 'contracts');
  assert.match(ask.observed, /Displayed ask increased by 2 contracts/);
  assert.match(ask.observed, /observed buys.*10 contracts/);
  assert.match(ask.unresolved, /ask rose despite observed buying/);
  assert.doesNotMatch(all(ask), /selling volume|bid rose|proved/);
  const bid = explainEvent(trace({ change: '-10', residual: '-2' }), true, 'contracts');
  assert.match(bid.observed, /residual.*-2 contracts/);
  assert.match(bid.unresolved, /fell more than.*selling/);
  assert.match(bid.unresolved, /does not prove cancellation/);
  const zero = explainEvent(trace({ before: point(0n, '0'), after: point(10n * S, '0'), change: '0', residual: '8' }), true, 'lots');
  assert.match(zero.observed, /best bid of 0 lots/);
  assert.match(zero.observed, /was unchanged/);
  assert.match(zero.unresolved, /unchanged despite observed selling/);
});

test('unknown and competing sides remain visible and never imply fills against a chosen quote', () => {
  const mixed = flow([trade('buy', '2'), trade('sell', '4'), trade('unknown', '1.5')], '2', '4', '1.5', '7.5');
  const result = explainEvent(trace({ narrow: mixed, wider: mixed, residual: null, reasons: ['mixed print sides'] }), true, 'lots');
  assert.match(result.observed, /2 lots bought/);
  assert.match(result.observed, /4 lots sold/);
  assert.match(result.observed, /1\.5 lots with unknown side/);
  assert.match(result.unresolved, /Mixed or unknown trade sides|Unknown or mixed print sides/);
  assert.doesNotMatch(all(result), /residual|consumed|against the bid|8 lots sold/);
  const unknownOnly = flow([trade('unknown', '3')], null, null, '3', '3');
  const lone = explainEvent(trace({ narrow: unknownOnly, wider: unknownOnly, residual: null }), false, 'lots');
  assert.match(lone.observed, /unknown side/);
  assert.doesNotMatch(all(lone), /sold|bought|later book observation/);
});

test('missing, stale, opposite-side and grouped observations do not become exact liquidity or zero', () => {
  const noBook = explainEvent(trace({ before: null, after: null, change: null, residual: null }), true, 'BTC');
  assert.match(noBook.unresolved, /No eligible earlier book observation/);
  assert.doesNotMatch(noBook.observed, /size 0|best bid/);
  const open = explainEvent(trace({ after: null, change: null, residual: null }), true, 'BTC');
  assert.match(open.unresolved, /No admitted later book observation/);
  assert.doesNotMatch(all(open), /10 s after|future sample/);
  const absent = explainEvent(trace({ before: point(0n, null, 'not observed'), after: point(10n * S, null, 'other side'), change: null, residual: null }), true, 'BTC');
  assert.match(absent.unresolved, /not a measured zero/);
  assert.doesNotMatch(all(absent), /Displayed bid (increased|decreased)|0 BTC/);
  const bin = explainEvent(trace({ grouped: true, high: '101', before: point(0n, null, 'price bin'), after: point(10n * S, null, 'price bin'), change: null, residual: null }), true, 'BTC');
  assert.match(bin.unresolved, /bins.*exact price/);
  assert.doesNotMatch(all(bin), /best bid of|displayed change.*BTC/);
  const old = explainEvent(trace({ before: point(-100n * S, '10', 'away'), after: null, change: null, residual: null }), false, 'BTC');
  assert.match(old.observed, /105 s before/);
  assert.doesNotMatch(all(old), /fresh|now|current/);
});

test('lost, partial and tied evidence preclude a reconstructed path while preserving admitted observations', () => {
  for (const reason of ['partial native coverage', 'lost trade continuity', 'endpoint ties']) {
    const result = explainEvent(trace({ reasons: [reason], residual: null, boundary: [trade('sell', '1', 0n)] }), true, 'BTC');
    assert.match(result.observed, /8 BTC sold/);
    assert.match(result.observed, /was unchanged/);
    assert.match(result.unresolved, /partial native coverage|lost trade continuity|endpoint ties/);
    assert.match(result.unresolved, /tied to a book boundary/);
    assert.doesNotMatch(result.observed, /residual/);
    assert.match(result.needed, /complete.*fills/);
  }
});

function calculatedSeries(prints: readonly Print[], first = book(2n * S, '10', 'early'), last = book(10n * S, '10', 'late')): Series {
  return { key: 'authored-explanation', symbol: 'TEST', quote: 'USD', source: 'Authored',
    basis: 'utc', start: 0n, end: 11n * S, prints, books: [first, last], warnings: [], step: null };
}

test('book-origin reconciliation names observed count, side and size from the calculated interval', () => {
  const later = book(10n * S, '10', 'late');
  const pin = { kind: 'book', t: later.t, price: '100', side: 'bid', ref: later.ref } as const;
  for (const [prints, size, signed] of [
    [[trade('sell', '8')], '8 lots sold', true],
    [[trade('unknown', '8')], '8 lots with unknown side', false],
  ] as const) {
    const calculated = traceLevel(calculatedSeries(prints, book(0n, '10', 'early'), later), pin, 'bid');
    assert.ok(calculated);
    assert.equal(calculated.wider.prints.length, 1);
    assert.equal(calculated.wider.volume, '8');
    assert.equal(calculated.change, '0');
    assert.equal(calculated.residual, signed ? '8' : null);
    const explanation = explainEvent(calculated, false, 'lots');
    assert.match(explanation.observed, /1 observed print/);
    assert.ok(explanation.observed.includes(size));
    assert.doesNotMatch(explanation.observed, /At the pinned price and timestamp|native price bin|0 lots bought|0 lots with unknown side/);
    if (!signed) assert.match(explanation.unresolved, /Unknown or mixed print sides/);
  }
});

test('regressing receipts are not diagnosed as ties; genuine equal clocks and same-clock pins remain explicit', () => {
  const early = book(2n * S, '10', 'early');
  const later = book(10n * S, '10', 'late');
  const pin = { kind: 'book', t: later.t, price: '100', side: 'bid', ref: later.ref } as const;
  const sell = [trade('sell', '8')];
  const regress = traceLevel(calculatedSeries(sell, early, { ...later, observed: 1n * S }), pin, 'bid');
  assert.ok(regress);
  assert.equal(regress.change, null);
  assert.deepEqual(regress.boundary, []);
  assert.match(regress.reasons.join(' '), /Book receipt observations regress; the bracket is not strictly ordered/);
  assert.doesNotMatch(regress.reasons.join(' '), /tie|held/i);
  const reversed = explainEvent(regress, true, 'lots');
  assert.match(reversed.unresolved, /clocks regress/);
  assert.doesNotMatch(reversed.unresolved, /tie|simultaneous|same-clock/i);
  const tie = traceLevel(calculatedSeries(sell, early, { ...later, observed: early.observed }), pin, 'bid');
  assert.ok(tie);
  assert.equal(tie.change, null);
  assert.match(tie.reasons.join(' '), /Book receipt observations tie; the bracket is not strictly ordered/);
  assert.match(explainEvent(tie, true, 'lots').unresolved, /clocks tie/);
  const sameClock = traceLevel(calculatedSeries([trade('sell', '8', 2n * S)], early, later),
    { kind: 'print', t: 2n * S, price: '100' }, 'bid');
  assert.ok(sameClock);
  assert.match(explainEvent(sameClock, true, 'lots').unresolved, /shares the pinned trade clock/);
});
test('book anchors always compare sampled observations; hidden labels, references and source markers never enter explanation', () => {
  const anchor = trace({ target: { kind: 'book', t: 10n * S, price: '100', side: 'bid', ref: 'secret-label' },
    before: point(0n, '10', 'best', 'hidden-before'), after: point(10n * S, '8', 'best', 'hidden-after'),
    narrow: empty, wider: empty, change: '-2', residual: null });
  const output = explainEvent(anchor, false, 'lots');
  assert.match(output.observed, /10 s before/);
  assert.match(output.observed, /at the pin/);
  assert.match(output.observed, /decreased by 2 lots/);
  assert.doesNotMatch(output.observed, /At the pinned price and timestamp/);
  assert.doesNotMatch(all(output), /secret-label|hidden-before|hidden-after|source-a|book-source-a/);
  const renamed = trace({ ...anchor, target: { kind: 'book', t: 10n * S, price: '100', side: 'bid', ref: 'other-scenario' },
    before: point(0n, '10', 'best', 'unrelated-a'), after: point(10n * S, '8', 'best', 'unrelated-b') });
  assert.deepEqual(output, explainEvent(renamed, false, 'lots'));
});
