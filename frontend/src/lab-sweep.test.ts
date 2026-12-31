import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseStudy, studyAt } from './history/study-model.ts';
import { snapshotSweep } from './lab/snapshot-sweep.ts';
import { studySeries } from './lab/sources.ts';
import type { Depth, Print, Series } from './lab/model.ts';

const second = 1_000_000_000n;
const key = JSON.stringify(['reservoir', 'authored-revision', 'TEST', 'USD']);
const at = (value: number) => BigInt(value) * second;
function book(time: number, bids: Depth['bids'] = [['100', '1'], ['99', '2'], ['98', '3']],
  asks: Depth['asks'] = [['101', '2'], ['102', '3']], patch: Partial<Depth> = {}): Depth {
  return { t: at(time), observed: at(time), segment: key, ref: `sample-${time}`, bids, asks, ...patch };
}
function print(time: number, size: string, side: Print['side'] = 'sell', price = '100', patch: Partial<Print> = {}): Print {
  return { t: at(time), size, side, price, segment: key, ...patch };
}
function series(prints: readonly Print[], books: readonly Depth[] = [book(1)], patch: Partial<Series> = {}): Series {
  return { key, symbol: 'TEST', quote: 'USD', source: 'authored historical fixture', basis: 'utc',
    start: 0n, end: at(30), prints, books, warnings: [], step: null, ...patch };
}
const unavailable = (value: Series, time = at(5)): string => {
  const result = snapshotSweep(value, time);
  assert.equal(result.status, 'unavailable');
  return result.status === 'unavailable' ? result.reason : '';
};

test('full timestamp total walks fixed snapshot, not the last trade price or a sequence of fills', () => {
  const input = series([print(5, '0.5', 'sell', '99'), print(5, '2', 'sell', '100')]);
  assert.deepEqual(snapshotSweep(input, at(5)), {
    status: 'covered', side: 'sell', sample: at(1), requested: '2.5', matched: '2.5', remainder: '0',
    levels: 2, best: '100', last: '99', vwap: '99.4',
  });
  const duplicate = print(5, '0.25');
  assert.deepEqual(snapshotSweep(series([duplicate, { ...duplicate }]), at(5)), {
    status: 'covered', side: 'sell', sample: at(1), requested: '0.5', matched: '0.5',
    remainder: '0', levels: 1, best: '100', last: '100', vwap: '100',
  });
  const buys = series([print(5, '1', 'buy', '100'), print(5, '1.5', 'buy', '102')]);
  assert.deepEqual(snapshotSweep(buys, at(5)), {
    status: 'covered', side: 'buy', sample: at(1), requested: '2.5', matched: '2.5', remainder: '0',
    levels: 2, best: '101', last: '102', vwap: '101.2',
  });
});

test('last level can be partially used; exhausted visible depth exposes remainder but no full VWAP', () => {
  assert.deepEqual(snapshotSweep(series([print(5, '5.5')]), at(5)), {
    status: 'covered', side: 'sell', sample: at(1), requested: '5.5', matched: '5.5', remainder: '0',
    levels: 3, best: '100', last: '98', vwap: '98.72727272',
  });
  assert.deepEqual(snapshotSweep(series([print(5, '8')]), at(5)), {
    status: 'partial', side: 'sell', sample: at(1), requested: '8', matched: '6', remainder: '2',
    levels: 3, best: '100', last: '98', vwap: null,
  });
});

test('a single consumed price and a terminating multi-level quotient retain quiet decimal digits', () => {
  const single = series([print(5, '1')], [book(1,
    [['100.000000009', '1']], [['101', '1']])]);
  assert.deepEqual(snapshotSweep(single, at(5)), {
    status: 'covered', side: 'sell', sample: at(1), requested: '1', matched: '1',
    remainder: '0', levels: 1, best: '100.000000009', last: '100.000000009', vwap: '100.000000009',
  });
  const large = series([print(5, '2')], [book(1,
    [['1000000000.000000002', '1'], ['1000000000', '1']], [['1000000001', '1']])]);
  assert.deepEqual(snapshotSweep(large, at(5)), {
    status: 'covered', side: 'sell', sample: at(1), requested: '2', matched: '2',
    remainder: '0', levels: 2, best: '1000000000.000000002', last: '1000000000',
    vwap: '1000000000.000000001',
  });
  const repeating = snapshotSweep(series([print(5, '3')], [book(1,
    [['10', '1'], ['9', '2']], [['11', '1']])]), at(5));
  assert.equal(repeating.status, 'covered');
  if (repeating.status === 'covered') assert.equal(repeating.vwap, `9.${'3'.repeat(9)}`);
  const low = `0.${'0'.repeat(39)}1`, high = `0.${'0'.repeat(39)}2`;
  const tinyBook = book(1, [[high, '1'], [low, '2']], [['1', '1']]);
  const tiny = snapshotSweep(series([print(5, '3')], [tinyBook]), at(5));
  assert.equal(tiny.status, 'covered');
  if (tiny.status === 'covered') {
    assert.equal(tiny.matched, '3');
    assert.equal(tiny.remainder, '0');
    assert.equal(tiny.vwap, `0.${'0'.repeat(39)}1${'3'.repeat(9)}`);
  }
  assert.deepEqual(snapshotSweep(series([print(5, '5')], [tinyBook]), at(5)), {
    status: 'partial', side: 'sell', sample: at(1), requested: '5', matched: '3',
    remainder: '2', levels: 2, best: high, last: low, vwap: null,
  });
});

test('sub-decimal prices and quantities remain exact, not binary-float or false zero', () => {
  const tiny = series([print(5, '0.000000000000000002')], [book(1,
    [['0.000000000000123456789', '0.000000000000000001'], ['0.000000000000123456788', '0.000000000000000003']],
    [['0.000000000000123456790', '1']])]);
  assert.deepEqual(snapshotSweep(tiny, at(5)), {
    status: 'covered', side: 'sell', sample: at(1), requested: '0.000000000000000002',
    matched: '0.000000000000000002', remainder: '0', levels: 2,
    best: '0.000000000000123456789', last: '0.000000000000123456788',
    vwap: '0.0000000000001234567885',
  });
});

test('no prior book, future depth growth, equal-time ties and late observation are not borrowed', () => {
  assert.match(unavailable(series([print(5, '1')], [])), /No prior/);
  assert.match(unavailable(series([print(5, '1')], [book(1)], { end: at(5) })), /outside/);
  assert.match(unavailable(series([print(5, '1')], [book(1)], { start: at(5) })), /No prior/);
  const many = Array.from({ length: 49 }, (_, index) => book(index * 2));
  // Forty-eight later observations cannot evict the as-of prior sample.
  assert.equal(snapshotSweep(series([print(3, '1')], many, { end: at(100) }), at(3)).status, 'covered');
  // If an upstream retained prefix has actually evicted that prior sample,
  // the remaining later books cannot stand in for it.
  assert.match(unavailable(series([print(3, '1')], many.slice(3), { end: at(100) }), at(3)), /No prior/);
  assert.match(unavailable(series([print(5, '1')], [book(1), book(5)])), /share a timestamp/);
  // A late-delivered earlier-timed book cannot reveal its existence at this event.
  assert.deepEqual(snapshotSweep(series([print(5, '1')], [book(1), book(4, undefined, undefined,
    { observed: at(7) })]), at(5)), snapshotSweep(series([print(5, '1')], [book(1)]), at(5)));
  assert.match(unavailable(series([print(5, '1')], [book(1), book(1, undefined, undefined,
    { observed: at(2), ref: 'second' })])), /multiple observations/);
  // The nearest admitted time is ambiguous; neither the older clean book nor
  // a book observed only after the group may resolve its competing records.
  assert.match(unavailable(series([print(5, '1')], [book(1), book(4),
    book(4, undefined, undefined, { observed: at(4) + 1n, ref: 'competing' })])),
  /multiple observations/);
  assert.match(unavailable(series([print(5, '1')], [book(1),
    book(4, undefined, undefined, { observed: at(5) })])), /not observed before/);
  assert.deepEqual(snapshotSweep(series([print(5, '1')], [book(1),
    book(4, undefined, undefined, { observed: at(5) + 1n })]), at(5)),
  snapshotSweep(series([print(5, '1')], [book(1)]), at(5)));
  const input = series([print(5, '1')], [book(1), book(9, [['110', '100']], [['111', '2']])]);
  assert.equal(snapshotSweep(input, at(5)).status, 'covered');
  assert.deepEqual(snapshotSweep({ ...input, end: at(6), books: [...input.books, book(20)] }, at(5)),
    snapshotSweep(input, at(5)));
});

test('continuity breaks, unknown or mixed sides, and invalid two-sided snapshots withhold comparison', () => {
  assert.match(unavailable(series([print(5, '1')], [book(1)], { flowGaps: [[at(3), at(4)]] })), /Continuity/);
  assert.match(unavailable(series([print(5, '1')], [book(1)],
    { depthFences: [{ t: at(3), reason: 'lost book' }] })), /Continuity/);
  assert.match(unavailable(series([print(5, '1')], [book(1)],
    { flowSegments: [{ t: at(2), segment: 'new' }] })), /Continuity/);
  assert.match(unavailable(series([print(5, '1', 'unknown')])), /unknown/);
  assert.match(unavailable(series([print(5, '1'), print(5, '1', 'buy')])), /mixed/);
  assert.match(unavailable(series([print(5, '0')])), /size/);
  assert.match(unavailable(series([print(5, '1')], [book(1, [['100', '1']], [])])), /two-sided/);
  assert.match(unavailable(series([print(5, '1')], [book(1, [['100', '1']], [['100', '1']])])), /locked or crossed/);
  assert.match(unavailable(series([print(5, '1')], [book(1, [['102', '1'], ['103', '1']])])), /unsorted/);
  assert.match(unavailable(series([print(5, '1')], [book(1, [['100', '1'], ['100.0', '1']])])), /repeated/);
  assert.match(unavailable(series([print(5, '1')], [book(1, [['100', '-1']])])), /invalid/);
  assert.match(unavailable(series([print(5, '1')], [book(1, [['oops', '1']])])), /invalid decimals/);
  assert.match(unavailable(series([print(5, 'bad')])), /invalid trade size/);
  assert.match(unavailable(series([print(5, '1')], [book(1)], { step: '1' })), /exact Reservoir/);
  assert.match(unavailable(series([print(5, '1')], [book(1)], { basis: 'mono' })), /exact Reservoir/);
});

test('bundled A and B use their prior 04:08:00.021 touch, not the observed trade price or later snapshot', () => {
  const study = parseStudy(readFileSync(new URL('./history/reservoir.json', import.meta.url), 'utf8'));
  const market = study.markets.find(item => item.symbol === 'BTC' && item.quote === 'USDT')!;
  const time = (second: number, ms: number) => Date.UTC(2026, 10, 17, 4, 8, second, ms);
  const a = time(13, 457), b = time(40, 612);
  const sample = BigInt(time(0, 21)) * 1_000_000n;
  const resultA = snapshotSweep(studySeries(studyAt(market, a)), BigInt(a) * 1_000_000n);
  assert.deepEqual(resultA, { status: 'covered', side: 'sell', sample,
    requested: '5.87318', matched: '5.87318', remainder: '0', levels: 1,
    best: '64930', last: '64930', vwap: '64930' });
  const resultB = snapshotSweep(studySeries(studyAt(market, b)), BigInt(b) * 1_000_000n);
  assert.deepEqual(resultB, { status: 'covered', side: 'sell', sample,
    requested: '6.16114', matched: '6.16114', remainder: '0', levels: 1,
    best: '64930', last: '64930', vwap: '64930' });
  assert.equal(BigInt(b) * 1_000_000n - sample, 40_591_000_000n);
  const before = studySeries(studyAt(market, time(59, 999)));
  assert.deepEqual(snapshotSweep(before, BigInt(b) * 1_000_000n), resultB);
  const changed = { ...market, books: market.books.map(book => book[0] > b
    ? [book[0], book[1], [['1', '100', 1]], [['2', '100', 1]]] as const : book) };
  assert.deepEqual(snapshotSweep(studySeries(studyAt(changed, b)), BigInt(b) * 1_000_000n), resultB);
});
