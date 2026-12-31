import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseStudy, studyAt } from './history/study-model.ts';
import { analyze } from './lab/model.ts';
import type { Depth, Print, Series } from './lab/model.ts';
import { studySeries } from './lab/sources.ts';
import { makeDepthProjection } from './lab/depth-model.ts';
import { traceLevel, suggestedSide } from './lab/level-model.ts';
import type { LevelTarget, LevelTrace } from './lab/level-model.ts';
import { explainEvent } from './lab/event-explanation.ts';
import { explainPath, lessonPaths } from './lab/path-lesson.ts';
import { filterTape, summarizeTape } from './lab/tape-model.ts';

const NS = 1_000_000_000n;
const MS = 1_000_000n;
const price = '37.25';
const target: LevelTarget = { kind: 'print', t: 5n * NS, price };
const study = parseStudy(readFileSync(new URL('./history/reservoir.json', import.meta.url), 'utf8'));
const btc = study.markets.find(market => market.symbol === 'BTC')!;
const utc = (minute: number, second = 0, millisecond = 0) => Date.UTC(2026, 10, 17, 4, minute, second, millisecond);

function print(t: number, size = '0.4', side: Print['side'] = 'sell', atPrice = price, patch: Partial<Print> = {}): Print {
  return { t: BigInt(t) * NS, size, side, price: atPrice, segment: 'synthetic-flow', ...patch };
}
function book(t: number, size = '2.3', patch: Partial<Depth> = {}): Depth {
  return { t: BigInt(t) * NS, observed: BigInt(t) * NS, segment: 'synthetic-depth', ref: `sample-${t}`,
    bids: [['37.5', '9'], [price, size], ['37', '6']], asks: [['37.75', '3'], ['38', '7']], ...patch };
}
function series(patch: Partial<Series> = {}): Series {
  return { key: 'independent-synthetic-level', symbol: 'TEST', base: 'lots', quote: 'USD', source: 'Authored synthetic exact observations',
    basis: 'utc', start: 0n, end: 10n * NS, prints: [print(5)], books: [book(1), book(9, '2')], warnings: [], step: null, ...patch };
}
function trace(input = series(), pin: LevelTarget = target, side: 'bid' | 'ask' = 'bid'): LevelTrace {
  const result = traceLevel(input, pin, side);
  assert.ok(result, 'an admitted exact anchor must remain inspectable');
  return result;
}
function bookTarget(value: Depth, atPrice = price, side: 'bid' | 'ask' = 'bid'): LevelTarget {
  return { kind: 'book', t: value.t, price: atPrice, side, ref: value.ref };
}
function withheld(value: LevelTrace, changeAlso = false): void {
  assert.equal(value.residual, null);
  if (changeAlso) assert.equal(value.change, null);
  assert.ok(value.reasons.some(reason => reason.trim().length > 0), 'unavailable arithmetic needs an explanation');
}

// Independent bounded fixed-point oracle: no production arithmetic, grouping or trace helpers.
const SCALE = 10n ** 40n;
function units(text: string): bigint {
  const negative = text.startsWith('-');
  const [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  assert.ok(fraction.length <= 40);
  const value = BigInt(whole!) * SCALE + BigInt(fraction.padEnd(40, '0'));
  return negative ? -value : value;
}
function decimal(value: bigint): string {
  const sign = value < 0n ? '-' : '';
  const digits = (value < 0n ? -value : value).toString().padStart(41, '0');
  const fraction = digits.slice(-40).replace(/0+$/, '');
  return sign + digits.slice(0, -40) + (fraction ? `.${fraction}` : '');
}
function touch(bid: string, ask: string): string {
  const b = units(bid), a = units(ask), delta = b - a, denominator = b + a;
  assert.ok(denominator > 0n);
  if (delta === 0n) return '0.0000%';
  const numerator = (delta < 0n ? -delta : delta) * 1_000_000n;
  let rounded = numerator / denominator;
  if (2n * (numerator % denominator) >= denominator) rounded++;
  return `${delta < 0n ? '-' : '+'}${rounded / 10_000n}.${String(rounded % 10_000n).padStart(4, '0')}%`;
}

test('unrelated exact synthetic bid uses independent flow/depth segments and decimal equality', () => {
  const rows = [print(5, '0.1', 'sell', '37.2500'), print(5, '0.2'), print(6, '0.4'), print(5, '99', 'sell', '37.25000000000000000001')];
  const result = trace(series({ prints: rows }));
  assert.deepEqual([result.narrow.prints.length, result.narrow.sell, result.narrow.volume], [2, '0.3', '0.3']);
  assert.deepEqual([result.wider.prints.length, result.wider.sell], [3, '0.7']);
  assert.deepEqual([result.change, result.residual], ['-0.3', '0.4']);
  assert.deepEqual([result.before?.status, result.before?.bestBid, result.before?.bestAsk, result.before?.spread], ['away', '37.5', '37.75', '0.25']);
  assert.equal(result.before?.touchImbalance, '+50.0000%');
  assert.equal(result.before?.orders, null);
  assert.equal(result.after?.orders, null);
  assert.equal(suggestedSide(series({ prints: rows }), target), 'bid');
});

test('valid asks use observed buys rather than sells or a signed net', () => {
  const askPrice = '808.125';
  const books = [book(1, '1', { bids: [['807.875', '4']], asks: [[askPrice, '4.125'], ['808.375', '1']] }),
    book(9, '1', { bids: [['807.875', '4']], asks: [[askPrice, '3.625'], ['808.375', '2']] })];
  const input = series({ books, prints: [print(5, '0.125', 'buy', askPrice), print(6, '0.625', 'buy', askPrice)] });
  const pin: LevelTarget = { ...target, price: askPrice };
  const result = trace(input, pin, 'ask');
  assert.equal(suggestedSide(input, pin), 'ask');
  assert.deepEqual([result.before?.status, result.after?.status, result.before?.spread], ['best', 'best', '0.25']);
  assert.deepEqual([result.narrow.buy, result.wider.buy, result.wider.sell, result.change, result.residual], ['0.125', '0.75', '0', '-0.5', '0.25']);
  withheld(trace(input, pin, 'bid'), true);
});

test('window membership cannot manufacture an exact timestamp-price pin', () => {
  const input = series({ prints: [print(5, '0.2'), print(6, '0.8'), print(5, '99', 'sell', '37.5')] });
  assert.equal(traceLevel(input, { ...target, t: 4n * NS }, 'bid'), null);
  assert.equal(traceLevel(input, { ...target, price: '37.250000000000000001' }, 'bid'), null);
  const exact = trace(input);
  assert.deepEqual([exact.narrow.sell, exact.narrow.prints.length, exact.wider.sell, exact.wider.prints.length], ['0.2', 1, '1', 2]);
  assert.equal(traceLevel({ ...input, end: target.t }, target, 'bid'), null);
  assert.equal(traceLevel({ ...input, start: target.t + 1n }, target, 'bid'), null);
});

test('book anchors require the exact admitted sample, side and row; comparison is adjacent', () => {
  const input = series({ prints: [print(5, '0.4')] });
  const selected = input.books[1]!;
  const pin = bookTarget(selected);
  const result = trace(input, pin);
  assert.equal(result.before?.book, input.books[0]);
  assert.equal(result.after?.book, selected);
  assert.deepEqual([result.narrow.prints, result.narrow.volume, result.narrow.buy, result.narrow.sell, result.narrow.unknown], [[], null, null, null, null]);
  assert.deepEqual([result.wider.sell, result.change, result.residual], ['0.4', '-0.3', '0.1']);
  for (const invalid of [{ ...pin, ref: 'not-the-sample' }, { ...pin, t: selected.t - 1n }, { ...pin, price: '37.125' }, { ...pin, side: 'ask' as const }]) {
    assert.equal(traceLevel(input, invalid, 'bid'), null);
  }
  assert.equal(traceLevel({ ...input, end: selected.t }, pin, 'bid'), null);
  assert.equal(traceLevel({ ...input, books: [input.books[0]!, { ...selected, observed: input.end }] }, pin, 'bid'), null);
});

test('strict sample interiors exclude both endpoint ties only at the pinned price', () => {
  const start = print(1, '11'), event = print(5, '0.4'), finish = print(9, '13');
  const result = trace(series({ prints: [start, event, finish, print(1, '101', 'buy', '38')] }));
  assert.deepEqual(result.wider.prints, [event]);
  assert.deepEqual(result.boundary, [start, finish]);
  assert.equal(result.change, '-0.3');
  withheld(result);
  const unrelated = trace(series({ prints: [event, print(1, '101', 'unknown', '38'), print(9, '102', 'buy', '38')] }));
  assert.deepEqual(unrelated.boundary, []);
  assert.equal(unrelated.residual, '0.1');
});

test('a sample tied with the selected event cannot establish causal ordering', () => {
  const result = trace(series({ books: [book(1), book(5, '1.2'), book(9, '2')] }));
  assert.equal(result.narrow.sell, '0.4');
  withheld(result);
});

test('neither sampling frontier nor observation clock may admit a sample at exclusive end', () => {
  const admitted = book(1), future = book(9, '2');
  for (const hidden of [{ ...future, t: 6n * NS, observed: 2n * NS }, { ...future, t: 4n * NS, observed: 6n * NS }]) {
    const result = trace(series({ end: 6n * NS, books: [admitted, hidden] }));
    assert.deepEqual(result.points.map(point => point.book), [admitted]);
    assert.equal(result.after, null);
    assert.equal(result.wider.sell, '0.4');
    withheld(result, true);
  }
  const opened = trace(series({ end: future.t, books: [admitted, future] }));
  const closed = trace(series({ end: future.t + 1n, books: [admitted, future] }));
  assert.equal(opened.after, null);
  assert.equal(closed.after?.book, future);
  assert.equal(closed.residual, '0.1');
});

test('missing start and open end remain distinct from zero while dated prints survive', () => {
  const noStart = trace(series({ books: [book(9)] }));
  assert.equal(noStart.before, null);
  assert.equal(noStart.narrow.sell, '0.4');
  withheld(noStart, true);
  const noEnd = trace(series({ books: [book(1)], prints: [print(5, '0.4'), print(8, '0.2')] }));
  assert.equal(noEnd.after, null);
  assert.deepEqual([noEnd.wider.sell, noEnd.wider.prints.length], ['0.6', 2]);
  withheld(noEnd, true);
  assert.notDeepEqual(noStart.reasons, noEnd.reasons);
});

test('mixed and unknown tied sides survive narrow inspection and defeat side inference', () => {
  const duplicate = print(5, '0.2');
  const input = series({ prints: [duplicate, { ...duplicate }, print(5, '0.1', 'buy'), print(5, '0.3', 'unknown')] });
  const result = trace(input);
  assert.deepEqual([result.narrow.prints.length, result.narrow.sell, result.narrow.buy, result.narrow.unknown, result.narrow.volume], [4, '0.4', '0.1', '0.3', '0.8']);
  assert.equal(suggestedSide(input, target), null);
  assert.equal(result.change, '-0.3');
  withheld(result);
  for (const side of ['buy', 'unknown'] as const) {
    const elsewhere = series({ prints: [print(5), print(5, '100', side, '38')] });
    assert.equal(suggestedSide(elsewhere, target), null, 'inference must inspect the whole tied timestamp, not just the selected price');
  }
});

test('opposite or unknown interior flow withholds residual without deleting displayed change', () => {
  for (const side of ['buy', 'unknown'] as const) {
    const result = trace(series({ prints: [print(5), print(6, '0.25', side)] }));
    assert.equal(result.change, '-0.3');
    assert.equal(result.wider.volume, '0.65');
    withheld(result);
  }
  const unknown = trace(series({ prints: [print(5, '0.25', 'unknown')] }));
  assert.deepEqual([unknown.narrow.buy, unknown.narrow.sell, unknown.narrow.unknown, unknown.narrow.volume], [null, null, '0.25', '0.25']);
  withheld(unknown);
});

test('equal-looking trades are separate records but identical sample redeliveries are not new observations', () => {
  const left = book(1), right = book(9, '2');
  const input = series({ prints: [print(5, '0.2'), print(5, '0.2')], books: [right, left, { ...right }, { ...left }] });
  const result = trace(input);
  assert.equal(result.points.length, 2);
  assert.deepEqual([result.narrow.prints.length, result.narrow.sell, result.residual], [2, '0.4', '0.1']);
  assert.deepEqual(result.points.map(point => point.book.t), [NS, 9n * NS]);
});

test('conflicting same-time samples, duplicate price rows and clock regressions cannot support arithmetic', () => {
  const cases: readonly Depth[][] = [
    [book(1), book(9, '2'), book(9, '7', { ref: 'conflicting' })],
    [book(1), book(9, '2', { observed: NS })],
    [book(1), book(9, '2', { observed: NS - 1n })],
    [book(1), book(9, '2', { bids: [['37.5', '9'], [price, '2'], ['37.2500', '4'], ['37', '6']] })],
  ];
  for (const books of cases) withheld(trace(series({ books })), true);
  const regressed = trace(series({ books: [book(1), book(9, '2', { observed: NS - 1n })] }));
  assert.ok(regressed.reasons.some(reason => /receipt observations regress/i.test(reason)));
  assert.ok(!regressed.reasons.some(reason => /receipt observations tie/i.test(reason)));
});

test('nearest missing or out-of-depth observations are not skipped for convenient later matches', () => {
  const missing = book(7, '0', { bids: [['37.5', '9'], ['37', '6']] });
  const result = trace(series({ books: [book(1), missing, book(9, '2')] }));
  assert.equal(result.after?.book, missing);
  assert.deepEqual([result.after?.size, result.after?.status], [null, 'not observed']);
  withheld(result, true);
  const outside = trace(series({ books: [book(1), book(9, '0', { bids: [['37.5', '9']] })] }));
  assert.deepEqual([outside.after?.size, outside.after?.status], [null, 'outside depth']);
  withheld(outside, true);
});

test('a side flip is opposite-side evidence, not a zero bid or a continuous best visit', () => {
  const result = trace(series({ books: [book(1), book(9, '0', { bids: [['37', '8']], asks: [[price, '1.75'], ['37.5', '2']] })] }));
  assert.deepEqual([result.after?.status, result.after?.size, result.after?.opposite], ['other side', null, '1.75']);
  withheld(result, true);
});

test('reported zero, no matching prints and unknown-only prints remain different', () => {
  const zero = trace(series({ books: [book(1, '0.4'), book(9, '0')] }));
  assert.deepEqual([zero.after?.size, zero.change, zero.residual], ['0', '-0.4', '0']);
  const emptyInput = series({ prints: [] });
  const empty = trace(emptyInput, bookTarget(emptyInput.books[1]!));
  assert.deepEqual([empty.wider.prints, empty.wider.volume, empty.wider.buy, empty.wider.sell, empty.wider.unknown], [[], null, null, null, null]);
  withheld(empty);
  const measured = trace(series({ prints: [print(5, '0')] }));
  assert.deepEqual([measured.narrow.volume, measured.narrow.sell, measured.narrow.buy], ['0', '0', '0']);
  withheld(measured);
});

test('depth fences and incompatible depth segments block change while flow gaps only block residual', () => {
  for (const patch of [
    { depthFences: [{ t: 6n * NS, reason: 'missing depth interval' }] },
    { books: [book(1), book(9, '2', { segment: 'another-depth-run' })] },
    { books: [book(1, '2.3', { segment: '' }), book(9, '2', { segment: '' })] },
  ]) withheld(trace(series(patch)), true);
  for (const patch of [
    { flowGaps: [[6n * NS, 7n * NS] as const] },
    { prints: [print(5), print(6, '0.2', 'sell', price, { segment: 'other-flow-run' })] },
    { prints: [print(5, '0.4', 'sell', price, { segment: '' })] },
    { prints: [print(5, '0.4', 'sell', price, { gridSegment: 'grid-A' })], flowSegments: [{ t: 2n * NS, segment: 'grid-A' }, { t: 6n * NS, segment: 'grid-B' }] },
  ]) {
    const result = trace(series(patch));
    assert.equal(result.change, '-0.3');
    assert.equal(result.narrow.sell, '0.4');
    withheld(result);
  }
});

test('level retention is the last 48 unique admitted samples, not a private unlimited history', () => {
  const books = Array.from({ length: 60 }, (_, index) => book(index + 1));
  const input = series({ end: 61n * NS, books, prints: [print(59), print(5)] });
  const result = trace(input, { ...target, t: 59n * NS });
  assert.deepEqual(result.points.map(point => point.book.t), books.slice(-48).map(value => value.t));
  assert.equal(traceLevel(input, bookTarget(books[0]!), 'bid'), null);
  const olderPrint = trace(input);
  assert.equal(olderPrint.before, null);
  withheld(olderPrint, true);
});

function nativeBook(t: number, size: string, patch: Partial<Depth> = {}): Depth {
  return book(t, size, { observed: BigInt(t) * NS - MS,
    bids: [['37', '1'], [price, size], ['37.5', '4'], ['37.75', '0'], ['38', '0']],
    asks: [['37', '0'], [price, '0'], ['37.5', '0'], ['37.75', '5'], ['38', '2']],
    grid: { low: '37', high: '38.25', bestBid: '37.5', bestAsk: '37.75', partial: false }, ...patch });
}

test('native print anchors never equate an exact price to a bin edge or erase separate clocks', () => {
  for (const atPrice of [price, '37.375']) {
    const books = [nativeBook(1, '2.3'), nativeBook(9, '2')];
    const input = series({ basis: 'mono', step: '0.25', books, prints: [print(5, '0.4', 'sell', atPrice)] });
    const result = trace(input, { ...target, price: atPrice });
    assert.equal(result.narrow.sell, '0.4');
    assert.equal(result.before?.size, null);
    assert.equal(result.after?.size, null);
    assert.deepEqual(result.before?.bin, { low: price, high: '37.5', size: '2.3' });
    assert.deepEqual(result.after?.bin, { low: price, high: '37.5', size: '2' });
    assert.equal(result.before?.book.t, NS);
    assert.equal(result.before?.book.observed, NS - MS);
    withheld(result, true);
  }
});

test('native exact prints distinguish adjacent sub-Number bins and keep side totals separate from queues', () => {
  const low = '9007199254740993.00000001', edge = '9007199254740993.00000002', high = '9007199254740993.00000003';
  const sample = book(1, '0', {
    bids: [[low, '4', 9], [edge, '0', 1]], asks: [[low, '0'], [edge, '8']],
    grid: { low, high, bestBid: null, bestAsk: null, partial: false },
  });
  for (const [at, expectedLow, expectedHigh, bid, ask] of [
    ['9007199254740993.000000019999', low, edge, '4', '0'],
    [`${edge}00`, edge, high, '0', '8'],
  ] as const) {
    const input = series({ basis: 'mono', step: '1e-8', books: [sample], prints: [print(5, '1', 'sell', at)] });
    for (const side of ['bid', 'ask'] as const) {
      const result = trace(input, { ...target, price: at }, side);
      assert.deepEqual(result.before?.bin, { low: expectedLow, high: expectedHigh, size: side === 'bid' ? bid : ask });
      assert.deepEqual([result.before?.size, result.before?.orders, result.before?.opposite], [null, null, null]);
      withheld(result, true);
    }
  }
});

test('native exact prints withhold missing, out-of-grid or contradictory projected bins', () => {
  const grid = { low: '37', high: '37.5', bestBid: null, bestAsk: null, partial: true };
  for (const [patch, status] of [
    [{ bids: [[price, '7']] }, 'bin unavailable'],
    [{ grid: { ...grid, high: price }, bids: [[price, '7']] }, 'bin unavailable'],
    [{ grid, bids: [['37.3', '7']] }, 'bin unavailable'],
    [{ grid, bids: [['37.2', '7']] }, 'ambiguous'],
    [{ grid, bids: [[price, '-1']] }, 'ambiguous'],
    [{ grid, bids: [[price, '7'], ['37.2500', '0']] }, 'ambiguous'],
    [{ grid, bids: [['37.2', '7'], [price, '0']] }, 'ambiguous'],
  ] as const) {
    const sample = book(1, '0', { asks: [[price, '2']], ...patch });
    const at = '37.375';
    const input = series({ basis: 'mono', step: '0.25', books: [sample], prints: [print(5, '1', 'sell', at)] });
    const result = trace(input, { ...target, price: at });
    assert.deepEqual([result.before?.status, result.before?.bin, result.before?.size], [status, undefined, null]);
    withheld(result, true);
  }
});

test('partial native bins reject contradictory edges and quantities for both anchor kinds', () => {
  const grid = { low: '99', high: '102', bestBid: null, bestAsk: null, partial: true };
  for (const [bids, edge, at] of [
    [[['99.2', '2', 3]], '99.2', '99.5'],
    [[['99.2', '2'], ['99', '3']], '99.2', '99.5'],
    [[['99', '3'], ['99.2', '2']], '99', '99.1'],
    [[['99.8', '2'], ['100', '3']], '100', '100.9'],
    [[['99', '2'], ['99.00', '0']], '99', '99.5'],
    [[['99', '-0.1', 4]], '99', '99.5'],
  ] as const) {
    const sample = book(1, '0', { grid, bids, asks: [['100', '0']] });
    const input = series({ basis: 'mono', step: '1', books: [sample], prints: [print(5, '1', 'sell', at)] });
    for (const pin of [bookTarget(sample, edge), { ...target, price: at }]) {
      const result = trace(input, pin);
      const point = result.points[0]!;
      assert.deepEqual([point.status, point.size, point.orders, point.bin], ['ambiguous', null, null, undefined]);
      withheld(result, true);
    }
    const ask = trace(input, bookTarget(sample, '100', 'ask'), 'ask');
    assert.deepEqual([ask.after?.status, ask.after?.size, ask.after?.opposite], ['price bin', '0', null]);
  }
});

test('partial native alignment is exact at large offsets and requires a positive bin width', () => {
  const low = '9007199254740993.00000001', edge = '9007199254740993.00000003', high = '9007199254740993.00000005';
  const grid = { low, high, bestBid: null, bestAsk: null, partial: true };
  for (const [step, price, status] of [
    ['2e-8', edge, 'price bin'],
    ['2e-8', '9007199254740993.00000002', 'ambiguous'],
    ['0', edge, 'bin unavailable'],
    ['-2e-8', edge, 'bin unavailable'],
  ] as const) {
    const sample = book(1, '0', { grid, bids: [[price, '0']], asks: [] });
    const input = series({ basis: 'mono', step, books: [sample], prints: [print(5, '1', 'sell', price)] });
    const grouped = trace(input, bookTarget(sample, price));
    const exact = trace(input, { ...target, price });
    assert.deepEqual([grouped.after?.status, exact.before?.status], [status, status]);
    assert.equal(grouped.after?.size, status === 'price bin' ? '0' : null);
    assert.deepEqual(exact.before?.bin, status === 'price bin' ? { low: edge, high, size: '0' } : undefined);
    withheld(grouped, true);
    withheld(exact, true);
  }
});

test('clipped native edges can contradict a displayed bin without invalidating other coverage', () => {
  const grid = { low: '1', high: '130', bestBid: null, bestAsk: null, partial: true };
  const bids = Array.from({ length: 128 }, (_, index) => [String(index + 1), '1', 3] as const);
  const asks = [['1', '0']] as const;
  const first = book(1, '0', { grid, bids: [...bids, ['129', '41']], asks });
  for (const edge of ['1.00', '1.75']) {
    const last = book(9, '0', { grid, bids: [...bids, [edge, '41']], asks });
    const input = series({ basis: 'mono', step: '1', books: [first, last], prints: [print(5, '1', 'sell', '1.5')] });
    const exact = trace(input, { ...target, price: '1.5' });
    assert.deepEqual(exact.before?.bin, { low: '1', high: '2', size: '1' });
    assert.deepEqual([exact.after?.status, exact.after?.bin, exact.after?.size], ['ambiguous', undefined, null]);
    withheld(exact, true);

    const grouped = trace(input, bookTarget(last, '1'));
    assert.deepEqual([grouped.before?.size, grouped.before?.orders, grouped.before?.opposite], ['1', 3, '0']);
    assert.deepEqual([grouped.after?.status, grouped.after?.size, grouped.after?.orders, grouped.after?.opposite],
      ['ambiguous', null, null, '0']);
    withheld(grouped, true);
    const ask = trace(input, bookTarget(last, '1', 'ask'), 'ask');
    assert.deepEqual([ask.after?.status, ask.after?.size, ask.after?.opposite], ['price bin', '0', null]);
  }
});

test('native print and book pins cannot recover an omitted bid from raw depth or a projected zero ask', () => {
  const bids = Array.from({ length: 129 }, (_, index) => [String(index + 1), '41'] as const);
  const grid = { low: '1', high: '130', bestBid: null, bestAsk: null, partial: true };
  const first = book(1, '41', { bids, asks: [['129', '0']], grid });
  const last = book(9, '0', { bids: [['129', '0']], asks: [], grid });
  const input = series({ basis: 'mono', step: '1', books: [first, last], prints: [print(5, '1', 'sell', '129.5')] });
  const resolve = makeDepthProjection(input);
  const sample = resolve(input).samples[0]!;
  assert.equal(sample.omitted, 1);
  assert.equal(sample.lookup.has('bid:129'), false);
  assert.equal(sample.lookup.get('ask:129')?.size, '0');
  assert.equal(traceLevel(input, bookTarget(first, '129'), 'bid', resolve), null);

  const grouped = traceLevel(input, bookTarget(last, '129'), 'bid', resolve);
  assert.ok(grouped);
  assert.deepEqual([grouped.before?.status, grouped.before?.size, grouped.before?.opposite],
    ['bin unavailable', null, '0']);
  assert.deepEqual([grouped.after?.status, grouped.after?.size], ['price bin', '0']);
  withheld(grouped, true);

  const exact = traceLevel(input, { ...target, price: '129.5' }, 'bid', resolve);
  assert.ok(exact);
  assert.deepEqual([exact.before?.status, exact.after?.status], ['bin unavailable', 'price bin']);
  assert.equal(exact.before?.bin, undefined);
  assert.deepEqual(exact.after?.bin, { low: '129', high: '130', size: '0' });
  assert.deepEqual([exact.before?.size, exact.after?.size, exact.narrow.sell], [null, null, '1']);
  withheld(exact, true);
  const observed = explainEvent(exact, true, 'lots').observed;
  assert.doesNotMatch(observed, /41 lots/);
  assert.doesNotMatch(observed, /no reported native bid bin/i);
});

test('native book anchors expose a half-open bin, never an exact-level residual', () => {
  const books = [nativeBook(1, '2.3'), nativeBook(9, '2')];
  const input = series({ basis: 'mono', step: '0.25', books,
    prints: [print(5, '0.1'), print(6, '0.2', 'sell', '37.375'), print(6, '99', 'sell', '37.5')] });
  const result = trace(input, bookTarget(books[1]!));
  assert.equal(result.grouped, true);
  assert.equal(result.high, '37.5');
  assert.deepEqual([result.before?.bin, result.after?.bin], [undefined, undefined]);
  assert.deepEqual([result.before?.size, result.after?.size, result.wider.sell, result.wider.prints.length], ['2.3', '2', '0.3', 2]);
  assert.equal(result.narrow.volume, null);
  withheld(result, true);
});

test('native bin limitations describe contrary prints without inventing a second aggressor side', () => {
  const books = [nativeBook(1, '2.3'), nativeBook(9, '2')];
  for (const [side, at, contrary, aligned] of [['ask', '37.75', 'sell', 'buy'], ['bid', price, 'buy', 'sell']] as const) {
    for (const mixed of [false, true]) {
      const prints = [print(5, '0.4', contrary, at)];
      if (mixed) prints.push(print(6, '0.1', aligned, at));
      const input = series({ basis: 'mono', step: '0.25', books, prints });
      const result = trace(input, bookTarget(books[1]!, at, side), side);
      assert.equal(result.wider[contrary], '0.4');
      assert.equal(result.wider[aligned], mixed ? '0.1' : '0');
      assert.match(result.reasons.join(' '), new RegExp(`Observed ${contrary}s .*selected ${side}`));
      assert.doesNotMatch(result.reasons.join(' '), /both trade sides/i);
      withheld(result, true);
    }
  }
});

test('partial native coverage and conflicting receipt clocks retain observations but cannot become UTC arithmetic', () => {
  for (const second of [
    nativeBook(9, '2', { grid: { low: '37', high: '38.25', bestBid: '37.5', bestAsk: '37.75', partial: true } }),
    nativeBook(9, '2', { observed: NS - 2n * MS }),
  ]) {
    const input = series({ basis: 'mono', step: '0.25', books: [nativeBook(1, '2.3'), second] });
    const result = trace(input, bookTarget(second));
    assert.equal(result.wider.sell, '0.4');
    withheld(result, true);
  }
  const duplicate = nativeBook(9, '2', {
    bids: [['37', '1'], [price, '2'], ['37.2500', '4'], ['37.5', '4'], ['37.75', '0']],
    grid: { low: '37', high: '38.25', bestBid: '37.5', bestAsk: '37.75', partial: true },
  });
  const ambiguous = trace(series({ basis: 'mono', step: '0.25', books: [nativeBook(1, '2.3'), duplicate] }), bookTarget(duplicate));
  assert.deepEqual([ambiguous.after?.status, ambiguous.after?.size], ['ambiguous', null]);
  withheld(ambiguous, true);
});

test('huge prices and tiny quantities do not collapse through Number arithmetic', () => {
  const p = '9007199254740993.00000002', adjacent = '9007199254740993.00000003';
  const books = [book(1, '0', { bids: [[p, '9007199254740993.00000004']], asks: [[adjacent, '1']] }),
    book(9, '0', { bids: [[p, '9007199254740993.00000001']], asks: [[adjacent, '1']] })];
  const input = series({ books, prints: [print(5, '0.00000002', 'sell', p), print(6, '0.00000002', 'sell', p), print(5, '99', 'sell', adjacent)] });
  const result = trace(input, { ...target, price: p });
  assert.deepEqual([result.narrow.sell, result.wider.sell, result.change, result.residual, result.before?.spread],
    ['0.00000002', '0.00000004', '-0.00000003', '0.00000001', '0.00000001']);
});

test('hostile future books, unknown flow, gaps and fences cannot alter current trace, filters or explanations', () => {
  const current = series({ end: 6n * NS, books: [book(1)], prints: [print(5), print(4, '0.1', 'unknown', '38')] });
  const hostile = { ...current,
    books: [...current.books, book(6, '999'), book(4, '888', { observed: current.end, ref: 'not-received' }), book(8, '777')],
    prints: [...current.prints, print(6, '100000', 'unknown'), print(8, '200000', 'buy')],
    flowGaps: [[current.end, 8n * NS] as const],
    depthFences: [{ t: current.end, reason: 'future-depth-fence' }],
    flowSegments: [{ t: current.end, segment: 'future-grid' }],
  };
  const baseline = trace(current), changed = trace(hostile);
  assert.deepEqual(changed, baseline);
  for (const wide of [false, true]) assert.deepEqual(explainEvent(changed, wide, 'lots'), explainEvent(baseline, wide, 'lots'));
  for (const side of ['all', 'unknown', 'sell', 'buy'] as const) {
    for (const mode of ['prints', 'groups'] as const) {
      const visible = (input: Series) => analyze(input, 10).map(bin => filterTape(summarizeTape(bin), { mode, side, minimum: '0.01' }));
      assert.deepEqual(visible(hostile), visible(current));
    }
  }
});

test('narrow explanation never exposes a later sample or even its absence', () => {
  const complete = trace();
  const prefix = trace(series({ end: 6n * NS }));
  const changed = trace(series({ books: [book(1), book(9, '1234567.890123')] }));
  assert.deepEqual(explainEvent(complete, false, 'lots'), explainEvent(prefix, false, 'lots'));
  assert.deepEqual(explainEvent(complete, false, 'lots'), explainEvent(changed, false, 'lots'));
  assert.notDeepEqual(explainEvent(complete, true, 'lots'), explainEvent(changed, true, 'lots'));
});

test('Reservoir BTC reconciles independent raw narrow/wide sums, order counts and touch rather than top-20', () => {
  const input = studySeries(studyAt(btc, utc(9, 0, 5)));
  const pin: LevelTarget = { kind: 'print', t: BigInt(utc(8, 40, 612)) * MS, price: '64922' };
  const result = trace(input, pin);
  const from = btc.books.find(row => row[0] === utc(8, 0, 21))!;
  const to = btc.books.find(row => row[0] === utc(9, 0, 5))!;
  const rawNarrow = btc.trades.filter(row => row[0] === utc(8, 40, 612) && units(row[2]) === units(pin.price));
  const rawWide = btc.trades.filter(row => row[0] > from[0] && row[0] < to[0] && units(row[2]) === units(pin.price));
  const sumRaw = (rows: typeof rawWide) => decimal(rows.reduce((sum, row) => sum + units(row[3]), 0n));
  assert.ok(rawWide.every(row => row[1] === 'sell'));
  assert.deepEqual([rawNarrow.length, sumRaw(rawNarrow), rawWide.length, sumRaw(rawWide)], [3, '1.23817', 5, '1.24736']);
  assert.deepEqual([result.narrow.prints.length, result.narrow.sell, result.wider.prints.length, result.wider.sell],
    [rawNarrow.length, sumRaw(rawNarrow), rawWide.length, sumRaw(rawWide)]);
  assert.equal(result.wider.volume, decimal(result.wider.prints.reduce((sum, row) => sum + units(row.size), 0n)));
  assert.deepEqual(result.wider.prints.map(row => [row.t, row.side, row.price, row.size]), rawWide.map(row => [BigInt(row[0]) * MS, row[1], row[2], row[3]]));
  const fromLevel = from[2].find(row => row[0] === pin.price)!;
  const toLevel = to[2].find(row => row[0] === pin.price)!;
  assert.deepEqual([fromLevel[1], fromLevel[2], toLevel[1], toLevel[2]], ['2.0026', 5, '1.1048', 6]);
  const difference = units(toLevel[1]) - units(fromLevel[1]);
  assert.deepEqual([result.change, result.residual], [decimal(difference), decimal(difference + units(sumRaw(rawWide)))]);
  assert.deepEqual([result.change, result.residual], ['-0.8978', '0.34956']);
  assert.deepEqual([result.before?.size, result.after?.size, result.before?.orders, result.after?.orders], ['2.0026', '1.1048', 5, 6]);
  assert.deepEqual([result.before?.status, result.after?.status], ['away', 'best']);
  assert.deepEqual([result.before?.bestBid, result.before?.bestAsk, result.after?.bestBid, result.after?.bestAsk], ['64930', '64931', '64922', '64923']);
  assert.deepEqual([result.before?.spread, result.after?.spread], ['1', '1']);
  assert.deepEqual([result.before?.touchImbalance, result.after?.touchImbalance], [touch(from[2][0]![1], from[3][0]![1]), touch(to[2][0]![1], to[3][0]![1])]);
  assert.notEqual(result.before?.touchImbalance, touch(fromLevel[1], from[3][0]![1]));
  assert.deepEqual(result.boundary, []);
});

test('04:09:00.004 computes exclusive .005 but does not admit the .005 book', () => {
  const pin: LevelTarget = { kind: 'print', t: BigInt(utc(8, 40, 612)) * MS, price: '64922' };
  const pre = studySeries(studyAt(btc, utc(9, 0, 4)));
  const post = studySeries(studyAt(btc, utc(9, 0, 5)));
  assert.equal(pre.end, BigInt(utc(9, 0, 5)) * MS);
  const before = trace(pre, pin), after = trace(post, pin);
  assert.equal(before.after, null);
  assert.deepEqual([before.change, before.residual, before.wider.sell, before.wider.prints.length], [null, null, '1.24736', 5]);
  assert.equal(after.after?.book.t, pre.end);
  assert.deepEqual([after.change, after.residual], ['-0.8978', '0.34956']);
  assert.deepEqual(explainEvent(before, false, 'BTC'), explainEvent(after, false, 'BTC'));
  // Supply the raw later book as a hostile caller too: reducer admission must independently enforce the limit.
  assert.deepEqual(trace({ ...pre, books: post.books }, pin), before);
  const rewound = studySeries(studyAt(btc, utc(8, 40, 611)));
  assert.equal(traceLevel(rewound, pin, 'bid'), null);
});

test('all six real UTC book/trade coincidences preserve narrow prints but forbid either-side bridging', () => {
  const coincidences = [
    ['ETH', utc(6, 0, 36), '1828.7'],
    ['ETH', utc(7, 0, 54), '1828.4'],
    ['ETH', utc(8, 0, 21), '1827.8'],
    ['ETH', utc(9, 0, 5), '1827.5'],
    ['ETH', utc(10, 0, 4), '1827.2'],
    ['SOL', utc(6, 0, 36), '72.81'],
  ] as const;
  for (const [symbol, time, atPrice] of coincidences) {
    const market = study.markets.find(value => value.symbol === symbol)!;
    const input = studySeries(studyAt(market, utc(10, 30)));
    const pin: LevelTarget = { kind: 'print', t: BigInt(time) * MS, price: atPrice };
    const original = market.trades.filter(row => row[0] === time && units(row[2]) === units(atPrice));
    assert.ok(original.length > 0, `${symbol} must have actual tied records`);
    assert.ok(market.books.some(row => row[0] === time));
    if (symbol === 'ETH' && time === utc(7, 0, 54)) {
      assert.equal(original.length, 2);
      assert.ok(original.every(row => row[1] === 'buy'));
    }
    for (const side of ['bid', 'ask'] as const) {
      const result = trace(input, pin, side);
      assert.deepEqual(result.narrow.prints.map(row => [row.t, row.side, row.price, row.size]),
        original.map(row => [BigInt(row[0]) * MS, row[1], row[2], row[3]]));
      assert.equal(result.narrow.volume, decimal(original.reduce((sum, row) => sum + units(row[3]), 0n)));
      assert.equal(result.narrow.buy, decimal(original.filter(row => row[1] === 'buy').reduce((sum, row) => sum + units(row[3]), 0n)));
      assert.equal(result.narrow.sell, decimal(original.filter(row => row[1] === 'sell').reduce((sum, row) => sum + units(row[3]), 0n)));
      withheld(result, true);
    }
  }
});

test('dense synthetic twins differ while endpoint projections and explanations are identical', () => {
  const dense = lessonPaths(false), sparse = lessonPaths(true);
  assert.deepEqual(dense[0].sells, [{ ms: 2000, price: 100, size: 8 }]);
  assert.deepEqual(dense[0].sells, dense[1].sells);
  assert.deepEqual(dense.map(path => path.books.length), [4, 4]);
  assert.deepEqual(dense.map(path => path.books
    .filter((row, index) => index === 0 || row.size !== path.books[index - 1]!.size)
    .map(row => row.size)), [[10, 2, 10], [10, 18, 10]]);
  for (const path of dense) {
    assert.ok(path.books.every((row, index) => index === 0 || row.ms > path.books[index - 1]!.ms));
  }
  assert.deepEqual(dense[0].books[0], dense[1].books[0]);
  assert.deepEqual(dense[0].books.at(-1), dense[1].books.at(-1));
  assert.ok(dense[0].books[1]!.ms > dense[0].sells[0]!.ms);
  assert.ok(dense[1].books[1]!.ms < dense[1].sells[0]!.ms);
  assert.notDeepEqual(dense[0], dense[1]);
  assert.notEqual(explainPath(dense[0]), explainPath(dense[1]));
  for (let index = 0; index < 2; index++) {
    const full = dense[index]!, projected = sparse[index]!;
    assert.deepEqual(projected, { books: [full.books[0]!, full.books.at(-1)!], sells: full.sells });
    assert.deepEqual(projected.books.map(row => [row.ms, row.bid, row.size]), [[0, 100, 10], [4000, 100, 10]]);
  }
  assert.deepEqual(sparse[0], sparse[1]);
  assert.equal(explainPath(sparse[0]), explainPath(sparse[1]));
  assert.match(explainPath(sparse[0]), /unknown|unresolved|unobserved|cannot|can't|not (?:known|observed|identif|recover|determin)/i);
  const extraA = { ...sparse[0], scenario: 'hidden-add-first' };
  const extraB = { ...sparse[1], scenario: 'hidden-remove-first' };
  assert.equal(explainPath(extraA), explainPath(extraB));
  assert.doesNotMatch(explainPath(extraA), /hidden-add-first|hidden-remove-first/);
});
