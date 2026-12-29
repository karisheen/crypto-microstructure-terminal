import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { NativeMarketBook, NativeMarketLevel } from './api';
import type { Study } from './history/study-model';
import { formatDepthImbalance } from './depth-ladder-model';
import { aggregateBooks, computeBandObi, formatObiPercentage } from './orderflow/lib/aggregation/marketAggregation';
import type { NormalizedOrderBook } from './orderflow/lib/types/market';

type Row = readonly [price: string, base: string];

function book(venue: string, bids: readonly Row[], asks: readonly Row[]): NormalizedOrderBook {
  const level = ([price, base]: Row): NativeMarketLevel => ({
    price, quantity: base, base_quantity: base, quote_notional: null,
  });
  const native: NativeMarketBook = {
    instrument_id: `${venue}:TEST-USD`, bids: bids.map(level), asks: asks.map(level),
    quality: { lifecycle: 'live', integrity: 'valid', source_mode: 'demo', recorded_source_mode: null,
      reason_codes: [], capture_complete: true,
      coverage: { subscribed_depth: null, retained_bid_levels: String(bids.length), retained_ask_levels: String(asks.length), full_depth: false } },
    asof: { session_id: 'authored', ingest_ordinal: '1', event_index: '0', clock_id: 'clock',
      receive_wall_ns: '1000000', receive_mono_ns: '1000000', exchange_event_wall_ns: null },
    revision: '1', eligibility: { eligible: true, reasons: [] },
    presentation: { depth_limit: Math.max(bids.length, asks.length), bids_omitted: 0, asks_omitted: 0 },
  };
  return { venue, symbol: 'TEST-USD', timestamp: 1, localTimestamp: 1, native,
    bids: bids.map(([price, size]) => ({ price: Number(price), size: Number(size) })),
    asks: asks.map(([price, size]) => ({ price: Number(price), size: Number(size) })) };
}

function cohort(...books: NormalizedOrderBook[]): Map<string, NormalizedOrderBook> {
  return new Map(books.map(value => [value.venue, value]));
}

function close(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) <= Math.abs(expected) * 1e-14,
    `${actual} differs from ${expected}`);
}

function centsText(cents: bigint): string {
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`.replace(/\.?0+$/, '');
}

test('first bundled AAVE sample excludes the unmatched outer bid, reversing top-20 sign', () => {
  // Existing bounded Reservoir projection; credit and source terms remain in its source document.
  const study = JSON.parse(readFileSync(new URL('./history/reservoir.json', import.meta.url), 'utf8')) as Study;
  const market = study.markets.find(value => value.symbol === 'AAVE')!;
  const sample = market.books[0]!;
  const source = book('hyperliquid', sample[2].map(([price, size]) => [price, size]), sample[3].map(([price, size]) => [price, size]));
  const result = computeBandObi(cohort(source));
  assert.ok(result);
  assert.equal(result.midpoint, '112.065');
  assert.equal(result.radius, '0.195');
  const cents = (rows: readonly Row[]) => rows.reduce((sum, [, size]) => {
    const [whole, fraction = ''] = size.split('.');
    return sum + BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0'));
  }, 0n);
  const bidTotal = cents(sample[2].map(([price, size]) => [price, size]));
  const askTotal = cents(sample[3].map(([price, size]) => [price, size]));
  const includedBid = bidTotal - 7999n;
  assert.equal(result.bidVolume, centsText(includedBid));
  assert.equal(result.askVolume, centsText(askTotal));
  close(result.value, Number(includedBid - askTotal) / Number(includedBid + askTotal));
  assert.equal((100 * Number(bidTotal - askTotal) / Number(bidTotal + askTotal)).toFixed(4), '1.9631');
  assert.equal((100 * result.value).toFixed(5), '-0.60566');
});

test('decimal symmetry includes both exact 0.1/0.3 edges, including projected-only inputs', () => {
  const source = book('one', [['0.1', '1']], [['0.3', '3']]);
  const expected = { value: -0.5, bidVolume: '1', askVolume: '3', radius: '0.1', midpoint: '0.2' };
  assert.deepEqual(computeBandObi(cohort(source)), expected);
  delete source.native;
  assert.deepEqual(computeBandObi(cohort(source)), expected);
});

test('small integer imbalance projects directly without decimal scaling roundoff', () => {
  for (const sign of [1, -1]) {
    const source = book('one', [['99', sign > 0 ? '4' : '3']], [['101', sign > 0 ? '3' : '4']]);
    assert.equal(computeBandObi(cohort(source))?.value, sign / 7);
    delete source.native;
    assert.equal(computeBandObi(cohort(source))?.value, sign / 7);
  }
});

test('one exact unit outside the band is excluded without an epsilon', () => {
  const source = book('one', [['0.1', '1'], ['0.09999999999999999999999999999999999999', '1000']], [['0.3', '1']]);
  assert.deepEqual(computeBandObi(cohort(source)), { value: 0, bidVolume: '1', askVolume: '1', radius: '0.1', midpoint: '0.2' });
});

test('exact native prices and base quantities override the lossy plotting projection', () => {
  const source = book('one', [['9007199254740992', '9007199254740994']], [['9007199254740993', '9007199254740993']]);
  source.bids[0]!.price = source.asks[0]!.price = 1;
  source.bids[0]!.size = source.asks[0]!.size = 999;
  const result = computeBandObi(cohort(source));
  assert.ok(result);
  assert.equal(result.midpoint, '9007199254740992.5');
  assert.equal(result.radius, '0.5');
  close(result.value, 1 / Number(18014398509481987n));
  assert.equal(result.bidVolume, '9007199254740994');
  assert.equal(result.askVolume, '9007199254740993');
});

test('arbitrarily near balance keeps its exact sign before conversion to display numbers', () => {
  for (const places of [18, 27, 37, 80]) {
    const larger = `1.${'0'.repeat(places - 1)}1`;
    for (const sign of [1, -1]) {
      const source = book('one', [['99', sign > 0 ? larger : '1']], [['101', sign < 0 ? larger : '1']]);
      const result = computeBandObi(cohort(source));
      assert.ok(result);
      assert.equal(result.bidVolume, sign > 0 ? larger : '1');
      assert.equal(result.askVolume, sign < 0 ? larger : '1');
      close(result.value, sign * 0.5 * 10 ** -places);
      assert.equal(formatDepthImbalance(result.bidVolume, result.askVolume), `${sign > 0 ? '+' : '-'}<0.0001%`);
    }
  }
});

test('common-depth snapshot labels retain exact threshold equality and rounding in both directions', () => {
  for (const [bid, ask, magnitude] of [
    ['1.000000999999', '0.999999000001', '<0.0001%'],
    ['1.000001', '0.999999', '0.0001%'],
    ['1.000001000001', '0.999998999999', '0.0001%'],
    ['1.000001499999', '0.999998500001', '0.0001%'],
    ['1.0000015', '0.9999985', '0.0002%'],
    ['1.000001500001', '0.999998499999', '0.0002%'],
  ] as const) {
    for (const sign of [1, -1]) {
      const result = computeBandObi(cohort(book('one',
        [['99', sign > 0 ? bid : ask]], [['101', sign > 0 ? ask : bid]])));
      assert.ok(result);
      assert.equal(Math.sign(result.value), sign);
      assert.equal(formatDepthImbalance(result.bidVolume, result.askVolume), `${sign > 0 ? '+' : '-'}${magnitude}`);
    }
  }
  const balanced = computeBandObi(cohort(book('one', [['99', '1']], [['101', '1']])));
  assert.ok(balanced);
  assert.equal(formatDepthImbalance(balanced.bidVolume, balanced.askVolume), '0.0000%');
});

test('base sums preserve small contributions next to large levels independent of row order', () => {
  const source = book('one', [['99', '1e20'], ['98', '3']], [['101', '1e20'], ['102', '2']]);
  const result = computeBandObi(cohort(source));
  assert.ok(result);
  close(result.value, 5e-21);
  assert.equal(result.bidVolume, '100000000000000000003');
  assert.equal(result.askVolume, '100000000000000000002');
  source.native!.bids.reverse();
  source.native!.asks.reverse();
  assert.deepEqual(computeBandObi(cohort(source)), result);
});

test('tiny positive depth is not rounded to a zero-volume observation', () => {
  const result = computeBandObi(cohort(book('one', [['99', '1e-300']], [['101', '3e-300']])));
  assert.ok(result);
  assert.equal(result.value, -0.5);
  assert.equal(result.bidVolume, `0.${'0'.repeat(299)}1`);
  assert.equal(result.askVolume, `0.${'0'.repeat(299)}3`);
});

test('fixed-point derived base quantities retain tiny positive volume and exact ratios', () => {
  for (const places of [150, 256]) {
    const bid = `0.${'0'.repeat(places - 1)}4`;
    const ask = `0.${'0'.repeat(places - 1)}3`;
    const result = computeBandObi(cohort(book('one', [['99', bid]], [['101', ask]])));
    assert.ok(result);
    assert.equal(result.value, 1 / 7);
    assert.equal(result.bidVolume, bid);
    assert.equal(result.askVolume, ask);
  }
});

test('overflowing integer units still project finite derived volumes and imbalance', () => {
  const result = computeBandObi(cohort(book('one',
    [['99', '3e119'], ['98', '1e-256']], [['101', '1e119'], ['102', '1e-256']])));
  assert.ok(result);
  assert.equal(result.value, 0.5);
  assert.equal(result.bidVolume, `3${'0'.repeat(119)}.${'0'.repeat(255)}1`);
  assert.equal(result.askVolume, `1${'0'.repeat(119)}.${'0'.repeat(255)}1`);
});

test('each side and venue limits coverage and all included touches remain inside the common band', () => {
  const narrow = book('narrow', [['99', '2'], ['97', '3']], [['101', '4'], ['105', '100']]);
  const wide = book('wide', [['99', '5'], ['96', '100']], [['101', '6'], ['104', '100']]);
  const books = cohort(narrow, wide);
  const before = JSON.stringify([...books]);
  const result = computeBandObi(books);
  assert.ok(result);
  assert.equal(result.radius, '3');
  assert.equal(result.midpoint, '100');
  assert.equal(result.bidVolume, '10');
  assert.equal(result.askVolume, '10');
  assert.equal(result.value, 0);
  assert.deepEqual(computeBandObi(cohort(wide, narrow)), result);
  assert.equal(JSON.stringify([...books]), before);
  const outsideBid = book('outside-bid', [['96', '1'], ['90', '100']], [['102', '1'], ['110', '100']]);
  const outsideAsk = book('outside-ask', [['98', '1'], ['90', '100']], [['104', '1'], ['110', '100']]);
  assert.equal(computeBandObi(cohort(narrow, outsideBid)), null);
  assert.equal(computeBandObi(cohort(narrow, outsideAsk)), null);
});

test('raw per-venue levels beyond the merged 100-row ladder contribute independently', () => {
  const sources = [0, 1].map(index => {
    const distances = Array.from({ length: 80 }, (_, row) => row * 2 + index + 1);
    return book(String(index), distances.map(distance => [String(1000 - distance), '1']),
      distances.map(distance => [String(1000 + distance), '2']));
  });
  const books = cohort(...sources);
  const ladder = aggregateBooks(books)!;
  assert.equal(ladder.bids.length, 100);
  assert.equal(ladder.asks.length, 100);
  const result = computeBandObi(books);
  assert.ok(result);
  assert.equal(result.radius, '159');
  assert.equal(result.bidVolume, '159');
  assert.equal(result.askVolume, '318');
  close(result.value, -1 / 3);
  assert.deepEqual(computeBandObi(cohort(...[...sources].reverse())), result);
});

test('missing native base quantities never fall back to normalized size or native quantity', () => {
  const source = book('one', [['99', '2']], [['101', '3']]);
  source.native!.bids[0]!.base_quantity = null;
  assert.equal(computeBandObi(cohort(source)), null);
  source.native!.bids = [];
  assert.equal(computeBandObi(cohort(source)), null);
});

test('empty, zero-total, one-sided, locked and crossed cohorts are unavailable', () => {
  assert.equal(computeBandObi(new Map()), null);
  for (const source of [
    book('one', [], [['101', '1']]), book('one', [['99', '1']], []),
    book('one', [['99', '0']], [['101', '0']]),
    book('one', [['100', '1']], [['100', '1']]),
    book('one', [['101', '1']], [['100', '1']]),
  ]) assert.equal(computeBandObi(cohort(source)), null);
  assert.equal(computeBandObi(cohort(book('one', [['99', '1']], [['101', '1']]),
    book('two', [['101', '1']], [['102', '1']]))), null);
  assert.equal(computeBandObi(cohort(book('one', [['99', '1']], [['101', '1']]),
    book('two', [['102', '1']], [['103', '1']]))), null);
});

test('unsupported decimal evidence is bounded and unavailable instead of repaired', () => {
  for (const invalid of ['NaN', 'Infinity', '-1', '1e10000000', '1'.repeat(129),
    `0.${'0'.repeat(510)}1`, '1e400', '1e-1000']) {
    assert.equal(computeBandObi(cohort(book('one', [['99', invalid]], [['101', '1']]))), null);
  }
});

test('rounded two-sided percentages never claim all-one-side depth', () => {
  for (const [bid, ask, sign] of [
    ['10', '0.000001', 1], ['0.000001', '10', -1],
    ['10', '1e-80', 1], ['1e-80', '10', -1],
  ] as const) {
    const result = computeBandObi(cohort(book('one', [['99', bid]], [['101', ask]])));
    assert.ok(result);
    assert.equal(result.bidVolume, bid === '1e-80' ? `0.${'0'.repeat(79)}1` : bid);
    assert.equal(result.askVolume, ask === '1e-80' ? `0.${'0'.repeat(79)}1` : ask);
    assert.equal(Math.sign(result.value), sign);
    assert.equal(formatDepthImbalance(result.bidVolume, result.askVolume), `${sign > 0 ? '+' : '-'}≈100.0000%`);
  }
  for (const [bid, ask, expected] of [
    ['10', '0', '+100.0000%'], ['0', '10', '-100.0000%'],
  ] as const) {
    const result = computeBandObi(cohort(book('one', [['99', bid]], [['101', ask]])));
    assert.ok(result);
    assert.equal(formatDepthImbalance(result.bidVolume, result.askVolume), expected);
  }
});

test('derived EMA labels compare the raw ratio at the display boundary and preserve endpoint evidence', () => {
  for (const sign of [1, -1]) {
    const prefix = sign > 0 ? '+' : '-';
    assert.equal(formatObiPercentage(sign * 0.999999e-6, false), `${prefix}<0.0001%`);
    assert.equal(formatObiPercentage(sign * 1e-6, false), `${prefix}0.0001%`);
    assert.equal(formatObiPercentage(sign * 1.000001e-6, false), `${prefix}0.0001%`);
    assert.equal(formatObiPercentage(sign * 0.9999999, false), `${prefix}≈100.0000%`);
    assert.equal(formatObiPercentage(sign, false), `${prefix}≈100.0000%`);
    assert.equal(formatObiPercentage(sign, true), `${prefix}100.0000%`);
  }
  assert.equal(formatObiPercentage(0, false), '0.0000%');
  assert.equal(formatObiPercentage(1 / 7, false), '+14.2857%');
});

test('differential integer oracle agrees across deterministic row and venue permutations', () => {
  // Oracle uses exact small integer ticks/centi-units, independent of the decimal
  // parser and doubled-coordinate implementation under test.
  let state = 71;
  const random = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % limit;
  };
  for (let sample = 0; sample < 64; sample++) {
    const inputs = Array.from({ length: 3 }, () => ({
      bids: Array.from({ length: 8 }, () => [1000 - 1 - random(20), 1 + random(50)] as const),
      asks: Array.from({ length: 8 }, () => [1000 + 1 + random(20), 1 + random(50)] as const),
    }));
    const midpoint = (Math.max(...inputs.flatMap(source => source.bids.map(row => row[0])))
      + Math.min(...inputs.flatMap(source => source.asks.map(row => row[0])))) / 2;
    const distances = inputs.flatMap(source => [...source.bids, ...source.asks].map(row => Math.abs(row[0] - midpoint))).sort((a, b) => b - a);
    const radius = distances.find(distance => inputs.every(source =>
      source.bids.some(row => row[0] <= midpoint - distance)
      && source.asks.some(row => row[0] >= midpoint + distance)))!;
    const hasTouches = inputs.every(source => source.bids.some(row => row[0] >= midpoint - radius)
      && source.asks.some(row => row[0] <= midpoint + radius));
    const bid = inputs.flatMap(source => source.bids).filter(row => row[0] >= midpoint - radius).reduce((sum, row) => sum + row[1], 0);
    const ask = inputs.flatMap(source => source.asks).filter(row => row[0] <= midpoint + radius).reduce((sum, row) => sum + row[1], 0);
    const sources = inputs.map((source, index) => book(String(index),
      source.bids.map(([price, size]) => [`${price}e-1`, `${size}e-2`]),
      source.asks.map(([price, size]) => [`${price}e-1`, `${size}e-2`])));
    const actual = computeBandObi(cohort(...sources));
    if (!hasTouches) assert.equal(actual, null);
    else {
      assert.ok(actual);
      assert.equal(Number(actual.midpoint), midpoint / 10);
      assert.equal(Number(actual.radius), radius / 10);
      assert.equal(actual.bidVolume, centsText(BigInt(bid)));
      assert.equal(actual.askVolume, centsText(BigInt(ask)));
      close(actual.value, (bid - ask) / (bid + ask));
    }
    for (const source of sources) {
      source.native!.bids.reverse();
      source.native!.asks.reverse();
    }
    assert.deepEqual(computeBandObi(cohort(...[...sources].reverse())), actual);
  }
});
