import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseStudy, studyAt } from './history/study-model.ts';
import { explainEvent } from './lab/event-explanation.ts';
import type { EventExplanation } from './lab/event-explanation.ts';
import { traceLevel } from './lab/level-model.ts';
import type { LevelFlow, LevelPoint, LevelTrace } from './lab/level-model.ts';
import type { Depth, Print, Series } from './lab/model.ts';
import { snapshotSweep } from './lab/snapshot-sweep.ts';
import { studySeries } from './lab/sources.ts';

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
const all = (value: EventExplanation): string => `${value.observed} ${value.calculated ?? ''} ${value.unresolved} ${value.needed}`;
const arithmetic = /\bresidual\b|displayed (?:change|(?:bid|ask) (?:increased|decreased|was unchanged))/i;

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
  assert.equal(narrow.calculated, null);
  assert.doesNotMatch(all(narrow), arithmetic);
  assert.doesNotMatch(all(narrow), /999|900|989|1889|future-private|continuity break|later book observation|after the pin/);
  assert.deepEqual(narrow, explainEvent(trace({ after: null, wider: empty, change: null, residual: null, reasons: [] }), false, 'lots'));
  const lateReceipt = explainEvent(trace({
    before: { ...point(0n, '999'), book: { ...book(0n, '999'), observed: 6n * S } },
  }), false, 'lots');
  assert.match(lateReceipt.observed, /8 lots sold/);
  assert.match(lateReceipt.unresolved, /No strictly earlier book receipt/);
  assert.doesNotMatch(all(lateReceipt), /999|1 s after|book sampled|later book observation/i);
});

test('a clock tie at the pin is visible only once both book clocks are admitted', () => {
  const pin = { kind: 'print', t: 5n * S, price: '100' } as const;
  const input = calculatedSeries([trade('sell', '8')]);
  const baseline = explainEvent(traceLevel(input, pin, 'bid')!, false, 'lots');
  for (const [sample, receipt] of [[5n, 5n], [4n, 5n], [5n, 4n], [5n, 6n], [6n, 5n]] as const) {
    const candidate = { ...book(sample * S, '999', 'tied'), observed: receipt * S };
    const series = { ...input, books: [input.books[0]!, candidate, input.books[1]!] };
    const level = traceLevel(series, pin, 'bid')!;
    const narrow = explainEvent(level, false, 'lots');
    assert.equal(narrow.calculated, null);
    assert.doesNotMatch(all(narrow), /999|after the pin/);
    if (sample <= 5n && receipt <= 5n) {
      assert.match(narrow.unresolved, /shares the pinned trade clock/);
      assertOrderUnresolved(narrow.unresolved);
    } else {
      assert.deepEqual(narrow, baseline);
    }
    const wide = explainEvent(level, true, 'lots');
    assert.match(wide.unresolved, /shares the pinned trade clock/);
    assert.equal(wide.calculated, null);
  }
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
  assert.doesNotMatch(result.observed, arithmetic);
  assert.doesNotMatch(result.observed, /0\.89780|0\.34956/);
  assert.match(result.observed, /pinned price and timestamp.*1 observed print\b.*exact-price interval.*2 observed prints/);
  assert.doesNotMatch(result.observed, /observed prints?:/);
  assert.ok(result.calculated);
  assert.match(result.calculated, /decreased by 0\.89780 BTC/);
  assert.match(result.calculated, /residual.*observed sells.*\+0\.34956 BTC/);
  assert.match(result.unresolved, /fell less than.*selling/);
  assert.match(result.unresolved, /does not prove replenishment/);
  assert.match(result.needed, /complete, ordered exact-price book updates/i);
  assert.doesNotMatch(all(result), /refill occurred|cancellation occurred|iceberg|absorbed|parent order/);
});

test('opposite signs, ask versus bid and observed zero are distinct, without treating sizes as traded quantities', () => {
  const buys = flow([trade('buy', '8')], '8', null, '0', '8');
  const ask = explainEvent(trace({ side: 'ask', wider: buys, narrow: buys, before: point(0n, '10'), after: point(10n * S, '12'), change: '2', residual: '10' }), true, 'contracts');
  assert.doesNotMatch(ask.observed, arithmetic);
  assert.ok(ask.calculated);
  assert.match(ask.calculated, /Displayed ask increased by 2 contracts/);
  assert.match(ask.calculated, /observed buys.*\+10 contracts/);
  assert.match(ask.unresolved, /ask rose despite observed buying/);
  assert.doesNotMatch(all(ask), /selling volume|bid rose|proved/);
  const bid = explainEvent(trace({ change: '-10', residual: '-2' }), true, 'contracts');
  assert.doesNotMatch(bid.observed, arithmetic);
  assert.ok(bid.calculated);
  assert.match(bid.calculated, /residual.*-2 contracts/);
  assert.match(bid.unresolved, /fell more than.*selling/);
  assert.match(bid.unresolved, /does not prove cancellation/);
  const zero = explainEvent(trace({ before: point(0n, '0'), after: point(10n * S, '0'), change: '0', residual: '8' }), true, 'lots');
  assert.match(zero.observed, /best bid of 0 lots/);
  assert.doesNotMatch(zero.observed, arithmetic);
  assert.ok(zero.calculated);
  assert.match(zero.calculated, /was unchanged/);
  assert.match(zero.unresolved, /unchanged despite observed selling/);
});

test('unknown and competing sides remain visible and never imply fills against a chosen quote', () => {
  const mixed = flow([trade('buy', '2'), trade('sell', '4'), trade('unknown', '1.5')], '2', '4', '1.5', '7.5');
  const result = explainEvent(trace({ narrow: mixed, wider: mixed, residual: null, reasons: ['mixed print sides'] }), true, 'lots');
  assert.match(result.observed, /2 lots bought/);
  assert.match(result.observed, /4 lots sold/);
  assert.match(result.observed, /1\.5 lots with unknown side/);
  assert.match(result.unresolved, /buys, sells and prints with unknown sides/i);
  assertOrderUnresolved(result.unresolved);
  assert.match(result.unresolved, /cannot.*resting side/);
  assert.doesNotMatch(all(result), /residual|consumed|against the bid|8 lots sold/);
  const unknownOnly = flow([trade('unknown', '3')], null, null, '3', '3');
  const lone = explainEvent(trace({ narrow: unknownOnly, wider: unknownOnly, residual: null }), false, 'lots');
  assert.match(lone.observed, /unknown side/);
  assert.equal(lone.calculated, null);
  assertOrderUnresolved(lone.unresolved);
  assert.match(lone.unresolved, /cannot.*resting side/);
  assert.doesNotMatch(lone.unresolved, /mixed|buys|sells/i);
  assert.doesNotMatch(all(lone), /sold|bought|later book observation/);
});

test('missing, stale, opposite-side and grouped observations do not become exact liquidity or zero', () => {
  const noBook = explainEvent(trace({ before: null, after: null, change: null, residual: null }), true, 'BTC');
  assert.match(noBook.unresolved, /No eligible earlier book observation/);
  assert.match(noBook.unresolved, /No admitted later book observation/);
  assert.equal(noBook.calculated, null);
  assert.doesNotMatch(noBook.observed, /size 0|best bid/);
  const open = explainEvent(trace({ after: null, change: null, residual: null }), true, 'BTC');
  assert.match(open.unresolved, /No admitted later book observation/);
  assert.equal(open.calculated, null);
  assert.doesNotMatch(all(open), /10 s after|future sample/);
  const absent = explainEvent(trace({ before: point(0n, null, 'not observed'), after: point(10n * S, null, 'other side'), change: null, residual: null }), true, 'BTC');
  assert.match(absent.observed, /bid row.*unavailable in the displayed evidence/);
  assert.match(absent.observed, /only the opposite side is displayed/);
  assert.doesNotMatch(absent.observed, /did not report|reported only/);
  assert.match(absent.unresolved, /not a measured zero/);
  assert.equal(absent.calculated, null);
  assert.doesNotMatch(all(absent), /Displayed bid (increased|decreased)|0 BTC/);
  const bin = explainEvent(trace({ side: 'ask', before: point(0n, null, 'bin unavailable'),
    after: { ...point(10n * S, null, 'price bin'), bin: { low: '99', high: '102', size: '0' } },
    change: null, residual: null }), true, 'BTC');
  assert.match(bin.observed, /before the pin.*native ask bin.*unavailable in the displayed evidence/);
  assert.match(bin.observed, /after the pin.*native ask bin \[99, 102\).*0 BTC/);
  assert.equal(bin.calculated, null);
  assert.match(bin.unresolved, /bins.*exact price/);
  assert.doesNotMatch(all(bin), /best bid of|displayed change.*BTC/);
  const grouped = explainEvent(trace({
    target: { kind: 'book', t: 10n * S, price: '100', side: 'bid', ref: 'sample' },
    grouped: true, high: '101', before: point(0n, '0', 'price bin'), after: point(10n * S, '2.75', 'price bin'),
    narrow: empty, change: null, residual: null,
  }), false, 'BTC');
  assert.match(grouped.observed, /before the pin.*bid bin \[100, 101\).*0 BTC/);
  assert.match(grouped.observed, /at the pin.*bid bin \[100, 101\).*2\.75 BTC/);
  assert.match(grouped.unresolved, /bins.*exact price/);
  assert.equal(grouped.calculated, null);
  assert.doesNotMatch(all(grouped), /best bid of|displayed change.*BTC/);
  const old = explainEvent(trace({ before: point(-100n * S, '10', 'away'), after: null, change: null, residual: null }), false, 'BTC');
  assert.match(old.observed, /105 s before/);
  assert.doesNotMatch(all(old), /fresh|now|current/);
});

test('lost, partial and tied evidence preclude a reconstructed path while preserving admitted observations', () => {
  for (const reason of ['partial native coverage', 'lost trade continuity', 'endpoint ties']) {
    const result = explainEvent(trace({ reasons: [reason], residual: null, boundary: [trade('sell', '1', 0n)] }), true, 'BTC');
    assert.match(result.observed, /8 BTC sold/);
    assert.doesNotMatch(result.observed, arithmetic);
    assert.ok(result.calculated);
    assert.match(result.calculated, /was unchanged/);
    assert.match(result.unresolved, /partial native coverage|lost trade continuity|endpoint ties/);
    assert.match(result.unresolved, /tied to a book boundary/);
    assert.doesNotMatch(result.calculated, /residual/);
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
    assert.doesNotMatch(explanation.observed, arithmetic);
    assert.ok(explanation.calculated);
    assert.match(explanation.calculated, /was unchanged/);
    if (signed) assert.match(explanation.calculated, /residual.*\+8 lots/);
    else assert.doesNotMatch(explanation.calculated, /residual/);
    assert.doesNotMatch(explanation.observed, /At the pinned price and timestamp|native price bin|0 lots bought|0 lots with unknown side/);
    if (!signed) {
      assert.match(explanation.unresolved, /prints with unknown sides/i);
      assert.doesNotMatch(explanation.unresolved, /mixed|buys|sells/i);
    }
  }
});

test('mixed sides do not hide an independent gap or boundary tie in the admitted interval', () => {
  const input = calculatedSeries([trade('sell', '3'), trade('buy', '2'), trade('sell', '1', 2n * S)]);
  const pin = { kind: 'print', t: 5n * S, price: '100' } as const;
  const level = traceLevel({ ...input, flowGaps: [[6n * S, 7n * S]] }, pin, 'bid');
  assert.ok(level);
  const wide = explainEvent(level, true, 'lots');
  assert.match(wide.unresolved, /flow gap/i);
  assert.match(wide.unresolved, /tied to a book boundary/);
  assert.match(wide.unresolved, /buys and sells/i);
  assert.doesNotMatch(wide.unresolved, /unknown sides/i);
  assert.doesNotMatch(all(explainEvent(level, false, 'lots')), /flow gap|book boundary/i);
});

test('native sample times can bracket a print while rising, tied or regressing receipts precede it', () => {
  const ms = 1_000_000n;
  const pin = { kind: 'print', t: 10990n * ms, price: '99.5' } as const;
  const sample = (t: bigint, receipt: bigint): Depth => ({
    ...book(t * S, null, String(t)), observed: receipt * ms, bids: [['99', '2']], asks: [['99', '0']],
    grid: { low: '99', high: '100', bestBid: null, bestAsk: null, partial: false },
  });
  const print = { ...trade('sell', '3', pin.t), price: pin.price };
  const input: Series = { ...calculatedSeries([print]), basis: 'mono', step: '1', end: 12n * S,
    books: [sample(10n, 9990n)] };
  const narrow = explainEvent(traceLevel(input, pin, 'bid')!, false, 'lots');
  assert.doesNotMatch(all(narrow), /after the pin|bracket|regress|clocks tie/);
  for (const receipt of [10980n, 10990n, 10995n, 9990n, 9980n]) {
    const level = traceLevel({ ...input, books: [...input.books, sample(11n, receipt)] }, pin, 'bid');
    assert.ok(level);
    assert.deepEqual(explainEvent(level, false, 'lots'), narrow);
    const wide = explainEvent(level, true, 'lots');
    assert.match(wide.observed, /1 observed print \(3 lots sold\).*No other prints/);
    assert.match(wide.observed, /0\.99 s before the pin.*0\.01 s after the pin/);
    assert.match(wide.unresolved, /bins.*exact price/);
    assert.equal(wide.calculated, null);
    if (receipt <= 10990n) assert.match(wide.unresolved, /receipts do not strictly bracket the pinned print/);
    else assert.doesNotMatch(wide.unresolved, /bracket/);
    if (receipt < 10990n) assert.match(wide.unresolved, /both receipts precede/);
    if (receipt === 10990n) assert.match(wide.unresolved, /shares the pinned trade clock/);
    else assert.doesNotMatch(wide.unresolved, /shares the pinned trade clock/);
    if (receipt === 9990n) assert.match(wide.unresolved, /receipt clocks tie/);
    else assert.doesNotMatch(wide.unresolved, /clocks tie/);
    if (receipt < 9990n) assert.match(wide.unresolved, /receipt clocks regress/);
    else assert.doesNotMatch(wide.unresolved, /regress/);
  }
});

test('a raw bid omitted from displayed depth is unavailable, not an unreported or zero bid', () => {
  const bids = Array.from({ length: 129 }, (_, index) => [String(index + 1), '41'] as const);
  const grid = { low: '1', high: '131', bestBid: null, bestAsk: null, partial: true };
  const first = { ...book(2n * S, null, 'early'), bids, asks: [['130', '2']] as const };
  const last = { ...book(10n * S, null, 'late'), bids: [['129', '0']] as const, asks: first.asks };
  for (const native of [false, true]) {
    const pin = { kind: 'print', t: 5n * S, price: native ? '129.5' : '129' } as const;
    const input = calculatedSeries([{ ...trade('sell', '3'), price: pin.price }], first, last);
    const level = traceLevel(native ? { ...input, basis: 'mono', step: '1', books: [{ ...first, grid }, { ...last, grid }] } : input, pin, 'bid');
    assert.ok(level);
    const result = explainEvent(level, true, 'lots');
    assert.match(result.observed, native ? /native bid bin.*unavailable in the displayed evidence/ : /bid row.*unavailable in the displayed evidence/);
    assert.doesNotMatch(result.observed, /41 lots|no reported|did not report|unreported/);
    assert.match(result.observed, /after the pin.*0 lots/);
    assert.match(result.unresolved, /not a measured zero/);
    if (native) assert.match(result.unresolved, /coverage is partial/);
    assert.equal(result.calculated, null);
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
  assert.equal(reversed.calculated, null);
  assert.doesNotMatch(reversed.unresolved, /tie|simultaneous|same-clock/i);
  const tie = traceLevel(calculatedSeries(sell, early, { ...later, observed: early.observed }), pin, 'bid');
  assert.ok(tie);
  assert.equal(tie.change, null);
  assert.match(tie.reasons.join(' '), /Book receipt observations tie; the bracket is not strictly ordered/);
  const tied = explainEvent(tie, true, 'lots');
  assert.match(tied.unresolved, /clocks tie/);
  assert.equal(tied.calculated, null);
  const sameClock = traceLevel(calculatedSeries([trade('sell', '8', 2n * S)], early, later),
    { kind: 'print', t: 2n * S, price: '100' }, 'bid');
  assert.ok(sameClock);
  assert.match(explainEvent(sameClock, true, 'lots').unresolved, /shares the pinned trade clock/);
});

const study = parseStudy(readFileSync(new URL('./history/reservoir.json', import.meta.url), 'utf8'));
const utc = (minute: number, second: number, ms: number) => BigInt(Date.UTC(2026, 10, 17, 4, minute, second, ms)) * 1_000_000n;

function reservoir(symbol: string): Series {
  const market = study.markets.find(value => value.symbol === symbol);
  assert.ok(market);
  return studySeries(studyAt(market, study.endMs));
}

function assertOrderUnresolved(text: string): void {
  assert.match(text, /\border(?:ed|ing)?\b|sequence|which came first|before or after/i);
  assert.match(text, /unknown|unavailable|unclear|ambiguous|uncertain|unresolved|indeterminate|cannot|can['’]t|neither|not (?:known|established|determined|identified|inferable)/i);
}

for (const [symbol, t, price, count, quantity] of [
  ['ETH', utc(6, 0, 36), '1828.7', 1, '0.0109 ETH bought'],
  ['ETH', utc(7, 0, 54), '1828.4', 2, '0.0096 ETH bought'],
  ['ETH', utc(8, 0, 21), '1827.8', 1, '0.0102 ETH bought'],
  ['ETH', utc(9, 0, 5), '1827.5', 1, '0.0084 ETH bought'],
  ['ETH', utc(10, 0, 4), '1827.2', 1, '0.0074 ETH bought'],
  ['SOL', utc(6, 0, 36), '72.81', 1, '116.94 SOL sold'],
] as const) {
  const input = reservoir(symbol);
  for (const side of ['bid', 'ask'] as const) {
    test(`coincident Reservoir ${symbol} ${price} ${side}: endpoint limitations cannot hide the book/print tie`, () => {
      const level = traceLevel(input, { kind: 'print', t, price }, side);
      assert.ok(level);
      assert.ok(input.books.some(sample => sample.t === t));
      assert.equal(level.change, null);
      assert.equal(level.residual, null);
      assert.equal(snapshotSweep(input, t).status, 'unavailable');

      for (const wide of [true, false]) {
        const result = explainEvent(level, wide, symbol);
        assert.match(result.observed, new RegExp(`\\b${count} (?:observed )?prints?\\b`, 'i'));
        assert.ok(result.observed.includes(quantity), result.observed);
        assert.equal(result.calculated, null);
        assert.doesNotMatch(result.observed, /\bresidual\b|displayed (?:bid|ask) (?:increased|decreased|was unchanged)|\b(?:walked|swept|consumed)\b/i);
        assert.match(result.unresolved, /book|snapshot|quote/i);
        assert.match(result.unresolved, /print|trade|execution/i);
        assert.match(result.unresolved, /same|shar(?:e|ing)|coincid|tie\b|tied|equal|simultaneous/i);
        assertOrderUnresolved(result.unresolved);
        assert.doesNotMatch(all(result), /\ba\s+ask\b/i);
      }
    });
  }
}

test('coincident ETH 04:07:00.054 ask keeps the opposite-side caveat and uses grammatical articles', () => {
  const level = traceLevel(reservoir('ETH'), { kind: 'print', t: utc(7, 0, 54), price: '1828.4' }, 'ask');
  assert.ok(level);
  assert.equal(level.before?.status, 'other side');
  assert.equal(level.after?.status, 'away');
  const result = explainEvent(level, true, 'ETH');
  assert.match(result.observed, /opposite|bid/i);
  assert.match(result.observed, /an ask.*away from the touch/i);
  assert.match(result.unresolved, /opposite|missing|not (?:a measured )?zero|not comparable/i);
  assert.doesNotMatch(all(result), /\ba\s+ask\b/i);
});

for (const [symbol, t, price, bought, sold] of [
  ['SOL', utc(8, 29, 752), '72.683', '8.78', '0.01'],
  ['HYPE', utc(6, 7, 223), '70.056', '5.71', '0.31'],
] as const) {
  test(`mixed Reservoir ${symbol} ${price} prints preserve both exact-price amounts without inferring sequence or fills`, () => {
    const input = reservoir(symbol);
    assert.equal(snapshotSweep(input, t).status, 'unavailable');
    for (const side of ['bid', 'ask'] as const) {
      const level = traceLevel(input, { kind: 'print', t, price }, side);
      assert.ok(level);
      assert.equal(level.residual, null);
      for (const wide of [false, true]) {
        const result = explainEvent(level, wide, symbol);
        assert.match(result.observed, /\b2 (?:observed )?prints\b/i);
        assert.ok(result.observed.includes(`${bought} ${symbol} bought`), result.observed);
        assert.ok(result.observed.includes(`${sold} ${symbol} sold`), result.observed);
        assert.doesNotMatch(result.observed, /residual|consumed|swept|walked|filled|absorbed|replenished|cancelled|parent order|queue position|hidden liquidity|then|followed by/i);
        assert.match(result.unresolved, /mixed|both sides|buys and sells|buying and selling/i);
        if (!wide) assert.doesNotMatch(result.unresolved, /unknown sides/i);
        assert.doesNotMatch(result.calculated ?? '', /residual/i);
        if (!wide) assert.equal(result.calculated, null);
        assertOrderUnresolved(result.unresolved);
      }
    }
  });
}

test('book anchors always compare sampled observations; hidden labels, references and source markers never enter explanation', () => {
  const anchor = trace({ target: { kind: 'book', t: 10n * S, price: '100', side: 'bid', ref: 'secret-label' },
    before: point(0n, '10', 'best', 'hidden-before'), after: point(10n * S, '8', 'best', 'hidden-after'),
    narrow: empty, wider: empty, change: '-2', residual: null });
  const output = explainEvent(anchor, false, 'lots');
  assert.match(output.observed, /10 s before/);
  assert.match(output.observed, /at the pin/);
  assert.doesNotMatch(output.observed, arithmetic);
  assert.ok(output.calculated);
  assert.match(output.calculated, /decreased by 2 lots/);
  assert.doesNotMatch(output.calculated, /residual/);
  assert.doesNotMatch(output.observed, /At the pinned price and timestamp/);
  assert.doesNotMatch(all(output), /secret-label|hidden-before|hidden-after|source-a|book-source-a/);
  const renamed = trace({ ...anchor, target: { kind: 'book', t: 10n * S, price: '100', side: 'bid', ref: 'other-scenario' },
    before: point(0n, '10', 'best', 'unrelated-a'), after: point(10n * S, '8', 'best', 'unrelated-b') });
  assert.deepEqual(output, explainEvent(renamed, false, 'lots'));
});
