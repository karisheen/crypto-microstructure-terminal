import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseStudy, studyAt } from './history/study-model.ts';
import { analyze, compareRankedBins, elapsedLabel, formatQty, formatResponse, hasKnownSide, meetsMultiple, timeLabel } from './lab/model.ts';
import type { Print, Series } from './lab/model.ts';
import { studySeries } from './lab/sources.ts';

const NS = 1_000_000_000n;

function print(second: number, size = '1', side: Print['side'] = 'buy', price = '100', segment = 'a'): Print {
  return { t: BigInt(second) * NS, size, side, price, segment };
}
function series(prints: readonly Print[], end = 60n * NS, start = 0n): Series {
  return { key: 'fixture', symbol: 'BTC', quote: 'USD', source: 'Observed fixture', basis: 'utc', start, end,
    prints, books: [], warnings: [], step: '0.01' };
}
function baseline(size = '1'): Print[] {
  return [print(1, size), print(11, size), print(21, size), print(31, size)];
}

test('closed intervals are aligned, include gaps, and exclude every tied print at the exclusive cursor', () => {
  const prints = [print(0, '100'), print(3, '1'), print(9, '2'), print(10, '3'), print(10, '4'), print(20, '8')];
  const bins = analyze(series(prints, 20n * NS, 3n * NS), 10);
  assert.deepEqual(bins.map(bin => [bin.start, bin.end, bin.closed, bin.volume]), [
    [0n, 10n * NS, false, '3'], [10n * NS, 20n * NS, true, '7'],
  ]);
  const before = analyze(series(prints, 10n * NS, 3n * NS), 10);
  assert.equal(before[0]!.volume, '3');
  const at = analyze(series(prints, 10n * NS + 1n, 3n * NS), 10);
  assert.equal(at[1]!.volume, '7');
  assert.equal(at[1]!.closed, false);
  const gaps = analyze(series([print(1), print(31)], 40n * NS), 10);
  assert.deepEqual(gaps.map(bin => bin.volume), ['1', '0', '0', '1']);
  assert.deepEqual(gaps.map(bin => bin.cvd), ['1', null, null, '1']);
});

test('observed temporal start leaves the requested range and prints intact but excludes partial baselines', () => {
  const input = series([print(3), ...baseline().slice(1), print(41), print(42), print(43), print(51)]);
  const bins = analyze({ ...input, observedStart: 3n * NS, flowGaps: [[0n, 3n * NS]] }, 10);
  assert.equal(bins[0]!.start, 0n);
  assert.equal(bins[0]!.closed, false);
  assert.equal(bins[0]!.volume, '1');
  assert.equal(bins[0]!.cvd, null);
  assert.equal(bins[1]!.closed, true);
  assert.equal(bins[4]!.multiple, null);
  assert.equal(meetsMultiple(bins[4]!, 2), false);
  assert.equal(bins[5]!.multiple, 2 / 3);
});

test('exact side totals and VWAP preserve integers and fractions beyond Number precision', () => {
  const bins = analyze(series([
    print(1, '9007199254740993.000000000000000001', 'buy', '9007199254740993.000000000000000001'),
    print(2, '0.000000000000000002', 'sell', '9007199254740993.000000000000000001'),
  ], 10n * NS), 10);
  assert.equal(bins[0]!.buy, '9007199254740993.000000000000000001');
  assert.equal(bins[0]!.volume, '9007199254740993.000000000000000003');
  assert.equal(bins[0]!.delta, '9007199254740992.999999999999999999');
  assert.equal(bins[0]!.cvd, bins[0]!.delta);
  assert.equal(bins[0]!.vwap, '9007199254740993.000000000000000001');
  assert.equal(bins[0]!.response, 0);
});

test('unknown side contributes to total and VWAP but resets CVD and withholds classification', () => {
  const bins = analyze(series([
    ...baseline(), print(41, '7', 'buy', '100'), print(42, '2', 'sell', '100'),
    print(43, '1', 'unknown', '200'), print(51, '2'),
  ]), 10);
  assert.equal(bins[4]!.volume, '10');
  assert.equal(bins[4]!.delta, '5');
  assert.equal(bins[4]!.unknown, '1');
  assert.equal(bins[4]!.vwap, '110');
  assert.equal(bins[4]!.cvd, null);
  assert.equal(bins[4]!.multiple, null);
  assert.equal(bins[4]!.burst, false);
  assert.equal(bins[4]!.stalled, false);
  assert.equal(bins[3]!.after, null);
  assert.equal(bins[5]!.cvd, '2');
  assert.equal(bins[5]!.multiple, null);
});

test('known-side availability distinguishes unknown-only and empty bins from observed zero and balanced flow', () => {
  const bins = analyze(series([
    print(1, '7', 'unknown'),
    print(11, '0', 'unknown'),
    print(21, '0', 'buy'), print(22, '4', 'unknown'),
    print(31, '2', 'buy'), print(32, '2', 'sell'),
    print(41, '0', 'sell'),
  ]), 10);
  assert.deepEqual(bins.map(hasKnownSide), [false, false, true, true, true, false]);
  assert.deepEqual(bins.map(bin => bin.delta), ['0', '0', '0', '0', '0', '0']);
  assert.equal(bins[0]!.volume, '7');
  assert.equal(bins[0]!.unknown, '7');
  assert.equal(bins[0]!.vwap, '100');
  assert.equal(bins[2]!.buy, '0');
  assert.equal(bins[2]!.sell, '0');
  assert.equal(bins[2]!.volume, '4');
  assert.equal(bins[3]!.buy, '2');
  assert.equal(bins[3]!.sell, '2');
});

test('empty segment is an explicit continuity fault without losing observed volume', () => {
  const bins = analyze(series([
    ...baseline(), print(41, '3', 'buy', '100', ''), print(42, '3', 'buy', '100', ''),
    print(43, '3', 'buy', '100', ''), print(51, '2'),
  ]), 10);
  const invalid = bins[4]!;
  assert.equal(invalid.volume, '9');
  assert.equal(invalid.delta, '9');
  assert.equal(invalid.segment, null);
  assert.equal(invalid.cvd, null);
  assert.equal(invalid.multiple, null);
  assert.equal(invalid.response, null);
  assert.equal(invalid.after, null);
  assert.equal(invalid.burst, false);
  assert.equal(bins[5]!.cvd, '2');
  assert.equal(bins[5]!.multiple, null);
});

test('mixed and changed segments never bridge cumulative flow or baseline eligibility', () => {
  const bins = analyze(series([
    ...baseline(), print(41, '3'), print(42, '3', 'buy', '100', 'b'), print(43, '3'),
    print(51, '2', 'buy', '100', 'b'), print(61, '4'),
  ], 70n * NS), 10);
  assert.equal(bins[4]!.volume, '9');
  assert.equal(bins[4]!.segment, null);
  assert.equal(bins[4]!.cvd, null);
  assert.equal(bins[4]!.multiple, null);
  assert.equal(bins[4]!.response, null);
  assert.equal(bins[4]!.burst, false);
  assert.equal(bins[5]!.cvd, '2');
  assert.equal(bins[6]!.cvd, '4');
  assert.equal(bins[5]!.after, null);
});

test('independent depth runs never change observed trade continuity or classification', () => {
  const input = series([...baseline(), print(41), print(42), print(43), print(51)]);
  const expected = analyze(input, 10);
  assert.equal(expected[4]!.burst, true);
  assert.equal(expected[4]!.cvd, '7');
  assert.equal(expected[5]!.fading, true);
  const books = [
    { t: 41n * NS, observed: 40n * NS, segment: 'depth-run-a', bids: [], asks: [], ref: 'first' },
    { t: 44n * NS, observed: 43n * NS, segment: 'depth-run-b', bids: [], asks: [], ref: 'reset' },
    { t: 50n * NS, observed: 60n * NS, segment: 'future-run', bids: [], asks: [], ref: 'future' },
  ];
  assert.deepEqual(analyze({ ...input, books }, 10), expected);
});

test('raw continuity evidence invalidates wider intervals without borrowing the exclusive boundary', () => {
  const input = series([...baseline(), print(46), print(47), print(48)], 50n * NS);
  const flowSegments = input.prints.map(({ t }) => ({ t, segment: 'raw-a' }));
  assert.deepEqual(analyze({ ...input, flowSegments }, 10), analyze(input, 10));
  const bins = analyze({ ...input, flowSegments: [...flowSegments, { t: 49n * NS, segment: 'raw-b' }] }, 10);
  assert.equal(bins[4]!.volume, '3');
  assert.equal(bins[4]!.segment, null);
  assert.equal(bins[4]!.cvd, null);
  assert.equal(bins[4]!.multiple, null);
  assert.equal(bins[4]!.response, null);
  assert.equal(bins[4]!.burst, false);
  assert.equal(bins[3]!.cvd, '4');
  assert.deepEqual(analyze({ ...input, flowSegments: [...flowSegments, { t: 50n * NS, segment: 'raw-b' }] }, 10),
    analyze(input, 10));
  const tied = analyze({ ...input, flowSegments: [...flowSegments, { t: 48n * NS, segment: 'raw-b' }] }, 10);
  assert.equal(tied[4]!.segment, null);
});

test('a flow gap with no print invalidates its enclosing interval but not adjacent intervals', () => {
  const input = series([...baseline(), print(41), print(42), print(43), print(51)]);
  const bins = analyze({ ...input, flowGaps: [[44n * NS, 50n * NS]] }, 10);
  assert.equal(bins[4]!.volume, '3');
  assert.equal(bins[4]!.delta, '3');
  assert.equal(bins[4]!.vwap, '100');
  assert.equal(bins[4]!.segment, null);
  assert.equal(bins[4]!.cvd, null);
  assert.equal(bins[4]!.multiple, null);
  assert.equal(bins[4]!.response, null);
  assert.equal(bins[4]!.after, null);
  assert.equal(bins[4]!.burst, false);
  assert.equal(bins[3]!.after, null);
  assert.equal(bins[5]!.segment, 'a');
  assert.equal(bins[5]!.cvd, '1');
  assert.equal(bins[5]!.fading, false);
});

test('volume and dominance threshold ties qualify, but one exact decimal unit below does not', () => {
  const at = analyze(series([...baseline('5'), print(41, '4'), print(42, '3'), print(43, '3', 'sell')], 50n * NS), 10)[4]!;
  assert.equal(at.multiple, 2);
  assert.equal(at.burst, true);
  assert.equal(at.stalled, true);
  const belowVolume = analyze(series([
    ...baseline('5'), print(41, '4'), print(42, '3'), print(43, '2.999999999999999999999999', 'sell'),
  ], 50n * NS), 10)[4]!;
  assert.equal(belowVolume.burst, false);
  const belowDominance = analyze(series([
    ...baseline('5'), print(41, '4'), print(42, '2.999999999999999999999999'),
    print(43, '3.000000000000000000000001', 'sell'),
  ], 50n * NS), 10)[4]!;
  assert.equal(belowDominance.burst, false);
});

test('baseline arithmetic stays exact even when the visual multiple rounds to two', () => {
  const bin = analyze(series([
    ...baseline('9007199254740993.000000000000000001'),
    print(41, '9007199254740993'), print(42, '9007199254740993'), print(43, '0.000000000000000001'),
  ], 50n * NS), 10)[4]!;
  assert.equal(bin.volume, '18014398509481986.000000000000000001');
  assert.equal(bin.burst, false);
  assert.ok(bin.multiple !== null && Math.abs(bin.multiple - 2) < 1e-12);
});

test('multiple filters use exact threshold cross-products instead of display rounding', () => {
  const atThree = analyze(series([...baseline('0.675'), print(41, '2.025')], 50n * NS), 10)[4]!;
  assert.equal(meetsMultiple(atThree, 0), true);
  assert.equal(meetsMultiple(atThree, 2), true);
  assert.equal(meetsMultiple(atThree, 3), true);
  assert.equal(meetsMultiple(atThree, 5), false);
  for (const threshold of [2, 3, 5]) {
    const at = analyze(series([...baseline(), print(41, String(threshold))], 50n * NS), 10)[4]!;
    const below = analyze(series([
      ...baseline(), print(41, `${threshold - 1}.999999999999999999`),
    ], 50n * NS), 10)[4]!;
    assert.equal(meetsMultiple(at, threshold), true);
    assert.equal(meetsMultiple(below, threshold), false);
  }
  const belowTwo = analyze(series([
    ...baseline('1.000000000000000001'), print(41, '2'),
  ], 50n * NS), 10)[4]!;
  assert.equal(belowTwo.multiple, 2);
  assert.equal(meetsMultiple(belowTwo, 2), false);
  const belowThree = analyze(series([
    ...baseline('0.675'), print(41, '2.024999999999999999'),
  ], 50n * NS), 10)[4]!;
  assert.equal(meetsMultiple(belowThree, 3), false);
  const empty = analyze(series([], 10n * NS), 10)[0]!;
  assert.equal(meetsMultiple(empty, 0), true);
  assert.equal(meetsMultiple(empty, 2), false);
  const partial = analyze(series([...baseline(), print(41, '100')], 49n * NS), 10)[4]!;
  assert.equal(meetsMultiple(partial, 0), true);
  assert.equal(meetsMultiple(partial, 2), false);
});

test('ranking equal exact threefold multiples uses volume rather than rounded display ratios', () => {
  const bins = analyze(series([
    ...baseline('0.675'), print(41, '2.025'),
    print(51, '0.5'), print(61, '0.5'), print(71, '0.5'), print(81, '0.5'), print(91, '1.5'),
  ], 100n * NS), 10);
  const larger = bins[4]!, smaller = bins[9]!;
  assert.equal(meetsMultiple(larger, 3), true);
  assert.equal(meetsMultiple(smaller, 3), true);
  assert.ok(compareRankedBins(larger, smaller) < 0);
  assert.ok(compareRankedBins(smaller, larger) > 0);
  assert.deepEqual([smaller, larger].sort(compareRankedBins).map(bin => bin.volume), ['2.025', '1.5']);
});

test('ranking distinguishes exact ratios hidden by display rounding before comparing volumes', () => {
  const higher = analyze(series([...baseline(), print(41, '3')], 50n * NS), 10)[4]!;
  const lower = analyze(series([...baseline('2.000000000000000001'), print(41, '6')], 50n * NS), 10)[4]!;
  assert.equal(higher.multiple, lower.multiple);
  assert.ok(compareRankedBins(higher, lower) < 0);
  assert.ok(compareRankedBins(lower, higher) > 0);
});

test('ranking keeps unavailable multiples below eligible ones then orders exact volume and time', () => {
  const bins = analyze(series([
    ...baseline(), print(41, '3'), print(51, '100.000000000000000001', 'unknown'),
    print(61, '100', 'unknown'), print(71, '100', 'unknown'),
  ], 80n * NS), 10);
  const eligible = bins[4]!, largestUnknown = bins[5]!, earlierUnknown = bins[6]!, laterUnknown = bins[7]!;
  assert.deepEqual([laterUnknown, earlierUnknown, largestUnknown, eligible].sort(compareRankedBins).map(bin => bin.start),
    [40n * NS, 50n * NS, 60n * NS, 70n * NS]);
  assert.equal(compareRankedBins(earlierUnknown, earlierUnknown), 0);
});

test('baseline requires four adjacent closed nonempty intervals, never skips a gap', () => {
  const prints = [...baseline(), print(51, '5'), print(52, '5'), print(53, '5')];
  const gap = analyze(series(prints), 10);
  assert.equal(gap[5]!.multiple, null);
  assert.equal(gap[5]!.burst, false);
  const partial = analyze(series([...baseline(), print(41), print(42), print(43)], 50n * NS, NS), 10);
  assert.equal(partial[0]!.closed, false);
  assert.equal(partial[4]!.multiple, null);
  const missingSide = analyze(series([
    print(1, '1', 'unknown'), print(11), print(21), print(31), print(41), print(42), print(43),
  ], 50n * NS), 10);
  assert.equal(missingSide[4]!.multiple, null);
});

test('partial high-volume bins and fewer than three prints cannot become burst candidates', () => {
  const prints = [...baseline(), print(41, '20'), print(42, '20'), print(43, '20')];
  const partial = analyze(series(prints, 49n * NS), 10)[4]!;
  assert.equal(partial.volume, '60');
  assert.equal(partial.closed, false);
  assert.equal(partial.burst, false);
  assert.equal(partial.multiple, null);
  const sparse = analyze(series([...baseline(), print(41, '20'), print(42, '20')], 50n * NS), 10)[4]!;
  assert.equal(sparse.multiple, 40);
  assert.equal(sparse.burst, false);
});

test('response uses whole first and last timestamp-group VWAPs, independent of print order', () => {
  const prints = [print(9, '3', 'buy', '104'), print(1, '1', 'buy', '98'),
    print(5, '100', 'buy', '500'), print(9, '1', 'buy', '100'), print(1, '1', 'buy', '102')];
  const forward = analyze(series(prints, 10n * NS), 10)[0]!;
  const reversed = analyze(series([...prints].reverse(), 10n * NS), 10)[0]!;
  assert.ok(forward.response !== null && Math.abs(forward.response - 300) < 1e-10);
  assert.equal(reversed.response, forward.response);
  assert.equal(reversed.vwap, forward.vwap);
  const simultaneous = analyze(series([print(1, '1', 'buy', '100'), print(1, '1', 'buy', '200')], 10n * NS), 10)[0]!;
  assert.equal(simultaneous.response, null);
});

test('stall thresholds use exact VWAP differences on either side of one basis point', () => {
  const responseBin = (last: string) => analyze(series([
    ...baseline(), print(41, '1', 'buy', '100'), print(42, '1', 'buy', '100'), print(43, '1', 'buy', last),
  ], 50n * NS), 10)[4]!;
  assert.equal(responseBin('100.01').stalled, true);
  assert.equal(responseBin('99.99').stalled, true);
  assert.equal(responseBin('100.010000000000000000000001').stalled, false);
  assert.equal(responseBin('99.989999999999999999999999').stalled, false);
  const huge = analyze(series([
    ...baseline(), print(41, '1', 'buy', '1000000000000000000000000'),
    print(42, '1', 'buy', '1000000000000000000000000'),
    print(43, '1', 'buy', '1000000000000000000000001'),
  ], 50n * NS), 10)[4]!;
  assert.ok(huge.response !== null && huge.response > 0 && huge.response < 1e-19);
  assert.equal(huge.stalled, true);
});

test('fading is the immediate same-segment known-side bin with nonzero at-most-one-third same-side size', () => {
  const burst = [...baseline(), print(41, '3', 'sell'), print(42, '3', 'sell'), print(43, '3', 'sell')];
  const tied = analyze(series([...burst, print(51, '3', 'sell'), print(61, '1', 'sell')], 70n * NS), 10);
  assert.equal(tied[4]!.burst, true);
  assert.equal(tied[5]!.fading, true);
  assert.equal(tied[6]!.fading, false);
  const tooMuch = analyze(series([...burst, print(51, '3.000000000000000000000001', 'sell')]), 10);
  assert.equal(tooMuch[5]!.fading, false);
  const zero = analyze(series([...burst, print(51, '1', 'buy')]), 10);
  assert.equal(zero[5]!.fading, false);
  const unknown = analyze(series([...burst, print(51, '1', 'sell'), print(52, '1', 'unknown')]), 10);
  assert.equal(unknown[5]!.fading, false);
  const changed = analyze(series([...burst, print(51, '1', 'sell', '100', 'b')]), 10);
  assert.equal(changed[5]!.fading, false);
  const gap = analyze(series([...burst, print(61, '1', 'sell')], 70n * NS), 10);
  assert.equal(gap[6]!.fading, false);
  const partial = analyze(series([...burst, print(51, '1', 'sell')], 59n * NS), 10);
  assert.equal(partial[5]!.fading, false);
});

test('after-response appears only after the adjacent interval closes and never changes prior classifications', () => {
  const prints = [...baseline(), print(41), print(42), print(43), print(51, '1', 'buy', '101')];
  const partial = analyze(series(prints, 59n * NS), 10);
  const closed = analyze(series(prints), 10);
  assert.equal(partial[4]!.after, null);
  assert.ok(closed[4]!.after !== null && Math.abs(closed[4]!.after - 100) < 1e-10);
  const { after: partialAfter, nextFromFinal: partialFinal, ...prior } = partial[4]!;
  const { after: closedAfter, nextFromFinal: closedFinal, ...later } = closed[4]!;
  assert.equal(partialAfter, null);
  assert.equal(partialFinal, null);
  assert.notEqual(closedAfter, null);
  assert.equal(closedFinal, closedAfter);
  assert.deepEqual(later, prior);
  assert.equal(partial[5]!.fading, false);
  assert.equal(closed[5]!.fading, true);
});

test('rewind never borrows a future print, baseline, or after-response and does not mutate earlier cuts', () => {
  const prints = [...baseline(), print(41), print(42), print(43), print(51, '1', 'buy', '1000')];
  const input = series(Object.freeze(prints));
  const old = analyze({ ...input, end: 45n * NS }, 10);
  const snapshot = structuredClone(old);
  analyze(input, 10);
  assert.deepEqual(old, snapshot);
  assert.deepEqual(analyze({ ...input, end: 45n * NS }, 10), snapshot);
  assert.equal(old[4]!.after, null);
  assert.equal(old[4]!.burst, false);
  assert.equal(old[4]!.vwap, '100');
});

test('latest 120 intervals retain earlier baseline context but CVD begins at the selected window', () => {
  const prints = Array.from({ length: 130 }, (_, index) => print(index * 10 + 1));
  prints.push(print(101), print(102));
  const bins = analyze(series(prints, 1300n * NS), 10);
  assert.equal(bins.length, 120);
  assert.equal(bins[0]!.start, 100n * NS);
  assert.equal(bins[0]!.volume, '3');
  assert.equal(bins[0]!.multiple, 3);
  assert.equal(bins[0]!.burst, true);
  assert.equal(bins[0]!.cvd, '3');
  assert.equal(bins[0]!.cvdStart, 100n * NS);
  assert.equal(bins[0]!.cvdReason, 'display_limit');
  assert.equal(bins[1]!.cvdStart, 100n * NS);
  assert.equal(bins[1]!.cvdReason, 'display_limit');
  assert.equal(bins[1]!.fading, true);
  const shifted = analyze(series(prints, 1310n * NS), 10);
  assert.equal(shifted[0]!.start, 110n * NS);
  assert.equal(shifted[0]!.fading, true);
  assert.equal(shifted[0]!.cvd, '1');
  assert.equal(shifted[0]!.cvdStart, 110n * NS);
  assert.equal(shifted[0]!.cvdReason, 'display_limit');
});

test('huge epoch spans stay bounded and nanosecond boundaries never pass through Number', () => {
  const end = 10n ** 80n;
  const latest = end / (10n * NS) * (10n * NS) - 10n * NS;
  const prints: Print[] = [
    { ...print(0, '999'), t: latest - 1n },
    { ...print(0, '1'), t: latest },
    { ...print(0, '2'), t: end - 1n },
    { ...print(0, '100'), t: end },
    { ...print(0, '200'), t: end + 1n },
  ];
  const bins = analyze(series(prints, end), 10);
  assert.equal(bins.length, 120);
  assert.equal(bins.at(-1)!.start, latest);
  assert.equal(bins.at(-1)!.end, end);
  assert.equal(bins.at(-1)!.closed, true);
  assert.equal(bins.at(-1)!.volume, '3');
  assert.equal(bins.at(-2)!.volume, '999');
  assert.equal(bins.at(-1)!.response, 0);
  assert.deepEqual(analyze(series([], end, end), 10), []);
});

test('every allowed interval uses clock-zero alignment, including negative clocks', () => {
  for (const seconds of [5, 10, 15, 30]) {
    const width = BigInt(seconds) * NS;
    const bins = analyze(series([{ ...print(0), t: -1n }, print(0)], width, -1n), seconds);
    assert.deepEqual(bins.map(bin => [bin.start, bin.end, bin.closed, bin.volume]), [
      [-width, 0n, false, '1'], [0n, width, true, '1'],
    ]);
  }
});

test('time labels keep UTC separate from relative monotonic time even at huge epochs', () => {
  const input = series([]);
  assert.equal(timeLabel(input, (25n * 3600n + 2n * 60n + 3n) * NS), '01:02:03');
  assert.equal(timeLabel(input, -1n), '23:59:59.999999999');
  const hugeDay = 10n ** 60n * 86_400n * NS;
  assert.equal(timeLabel(input, hugeDay + 3661n * NS), '01:01:01');
  const mono = { ...input, basis: 'mono' as const, start: hugeDay };
  assert.equal(timeLabel(mono, hugeDay + 1_250_000_000n), '+1.25s');
  assert.equal(timeLabel(mono, hugeDay - 150_000_000n), '-0.15s');
  assert.equal(timeLabel(mono, hugeDay + 1n), '+0.000000001s');
  assert.equal(timeLabel(input, hugeDay + 3661n * NS + 123n), '01:01:01.000000123');
});

test('compact quantities do not erase tiny values or overflow huge exact quantities', () => {
  assert.equal(formatQty('1234.56'), '1.23K');
  assert.equal(formatQty('-1234567'), '-1.23M');
  assert.equal(formatQty('0.000000000000000000000001'), '1e-24');
  assert.equal(formatQty('1e400'), '1e400');
  assert.equal(formatQty('9007199254740993'), '9007.19T');
  assert.equal(formatQty('0'), '0');
});

test('flat prices after the cutoff separate event drift from final-group movement without ranking leakage', () => {
  const prints = [...baseline(), print(41, '3', 'buy', '100'), print(42, '3', 'buy', '110'),
    print(43, '1', 'buy', '120'), print(43, '2', 'buy', '120'),
    print(51, '1', 'buy', '120'), print(59, '1', 'buy', '120')];
  const event = analyze(series(prints, 50n * NS), 10)[4]!;
  const partialNext = analyze(series(prints, 60n * NS - 1n), 10)[4]!;
  const completed = analyze(series(prints), 10)[4]!;
  assert.equal(event.vwap, '110');
  assert.equal(event.finalTime, 43n * NS);
  assert.equal(event.finalVolume, '3');
  assert.equal(event.finalVwap, '120');
  assert.equal(formatResponse(event, 'response'), '+2000.0000 bp');
  assert.equal(event.after, null);
  assert.equal(event.nextFromFinal, null);
  assert.deepEqual(partialNext, event);
  assert.equal(formatResponse(completed, 'after'), '+909.0909 bp');
  assert.equal(completed.nextFromFinal, 0);
  const { after, nextFromFinal, ...closedEvidence } = completed;
  assert.deepEqual({ ...closedEvidence, after: null, nextFromFinal: null }, event);
  assert.notEqual(after, nextFromFinal);
  assert.equal(compareRankedBins(event, completed), 0);
  assert.deepEqual(analyze(series(prints, 50n * NS), 10)[4], event);
  const { after: changedAfter, nextFromFinal: changedFinal, ...changedEvidence } = analyze(series([
    ...prints.slice(0, -2), print(51, '1000', 'sell', '1'),
  ]), 10)[4]!;
  assert.notEqual(changedAfter, after);
  assert.notEqual(changedFinal, nextFromFinal);
  assert.deepEqual(changedEvidence, closedEvidence);
});

test('whole final timestamp groups are permutation invariant and retain their exact rational benchmark', () => {
  const prints = [print(1, '1', 'buy', '99'), print(9, '2', 'buy', '100'),
    print(9, '1', 'sell', '101'), print(11, '1', 'buy', '100.333333333333333333333333')];
  const original = analyze(series(prints, 20n * NS), 10)[0]!;
  const { prints: originalPrints, ...evidence } = original;
  assert.equal(originalPrints.length, 3);
  assert.equal(original.finalTime, 9n * NS);
  assert.equal(original.finalVolume, '3');
  assert.equal(original.finalVwap, '100.333333333333333333333333');
  assert.ok(original.nextFromFinal !== null && original.nextFromFinal < 0);
  assert.equal(formatResponse(original, 'nextFromFinal'), '-<0.0001 bp');
  for (const permutation of [[...prints].reverse(), [prints[2]!, prints[0]!, prints[3]!, prints[1]!]]) {
    const { prints: rows, ...permuted } = analyze(series(permutation, 20n * NS), 10)[0]!;
    assert.equal(rows.length, 3);
    assert.deepEqual(permuted, evidence);
  }
});

test('native final-group time is its admission frontier, with original receipts retained only as evidence', () => {
  const reference = (received: bigint) => ({
    session_id: 'session', clock_id: 'clock', ingest_ordinal: received.toString(), event_index: '0',
    receive_mono_ns: received.toString(), receive_wall_ns: '1800000000000000000', exchange_event_wall_ns: null,
  });
  const prints: Print[] = [print(1), { ...print(9, '2', 'buy', '102'), asof: reference(6n * NS) },
    { ...print(9, '1', 'sell', '99'), asof: reference(8n * NS) }];
  const bin = analyze({ ...series(prints, 9n * NS + 1n), basis: 'mono' }, 10)[0]!;
  assert.equal(bin.closed, false);
  assert.equal(bin.finalTime, 9n * NS);
  assert.equal(bin.finalVolume, '3');
  assert.equal(bin.finalVwap, '101');
  assert.equal(bin.prints[1]!.asof, prints[1]!.asof);
  assert.equal(bin.prints[2]!.asof, prints[2]!.asof);
  assert.equal(bin.nextFromFinal, null);
  assert.equal(analyze({ ...series(prints, 9n * NS), basis: 'mono' }, 10)[0]!.finalTime, NS);
});

test('final benchmarks and later responses keep side, continuity, positive-volume and closure fences', () => {
  const valid = [print(1), print(9, '2', 'buy', '101'), print(11, '3', 'buy', '102')];
  const invalidEvents: Series[] = [
    series([print(1), print(9, '2', 'unknown', '101'), valid[2]!], 20n * NS),
    series([print(1), print(9, '2', 'buy', '101', 'other'), valid[2]!], 20n * NS),
    series([print(1, '0'), print(9, '0'), valid[2]!], 20n * NS),
    { ...series(valid, 20n * NS), flowGaps: [[8n * NS, 10n * NS]] },
    { ...series(valid, 20n * NS), flowSegments: [{ t: NS, segment: 'a' }, { t: 8n * NS, segment: 'b' }] },
  ];
  for (const input of invalidEvents) {
    const event = analyze(input, 10)[0]!;
    assert.equal(event.finalTime, 9n * NS);
    assert.equal(event.finalVwap, null);
    assert.equal(event.finalVolume, null);
    assert.equal(event.after, null);
    assert.equal(event.nextFromFinal, null);
  }
  for (const next of [print(11, '3', 'unknown'), print(11, '0'), print(11, '3', 'buy', '102', 'other')]) {
    const event = analyze(series([...valid.slice(0, 2), next], 20n * NS), 10)[0]!;
    assert.equal(event.finalVwap, '101');
    assert.equal(event.finalVolume, '2');
    assert.equal(event.after, null);
    assert.equal(event.nextFromFinal, null);
  }
  const zeroFinal = analyze(series([print(1), print(9, '0'), valid[2]!], 20n * NS), 10)[0]!;
  assert.equal(zeroFinal.finalTime, 9n * NS);
  assert.equal(zeroFinal.finalVolume, null);
  assert.equal(zeroFinal.finalVwap, null);
  assert.notEqual(zeroFinal.after, null);
  assert.equal(zeroFinal.nextFromFinal, null);
  const empty = analyze(series([], 10n * NS), 10)[0]!;
  assert.equal(empty.finalTime, null);
  assert.equal(empty.finalVolume, null);
  assert.equal(empty.finalVwap, null);
  const partial = analyze(series(valid, 20n * NS, NS), 10)[0]!;
  assert.equal(partial.finalVwap, '101');
  assert.equal(partial.finalVolume, '2');
  assert.equal(partial.closed, false);
  assert.equal(partial.after, null);
  assert.equal(partial.nextFromFinal, null);
  const lossInNext = analyze({ ...series(valid, 20n * NS), flowGaps: [[15n * NS, 20n * NS]] }, 10)[0]!;
  assert.equal(lossInNext.after, null);
  assert.equal(lossInNext.nextFromFinal, null);
  const atBoundary = { ...series(valid, 20n * NS),
    flowGaps: [[20n * NS, 30n * NS]] as const, flowSegments: [{ t: 20n * NS, segment: 'other' }] };
  assert.deepEqual(analyze(atBoundary, 10), analyze(series(valid, 20n * NS), 10));
});

test('closed evidence is invariant under every supported-width prefix and partial-group rewind', () => {
  for (const seconds of [5, 10, 15, 30]) {
    const width = BigInt(seconds) * NS;
    const prints = Array.from({ length: 8 }, (_, index) => [
      print(index * seconds + 1, '2', 'buy', String(100 + index)),
      print(index * seconds + 2, '1', 'sell', String(101 + index)),
      print(index * seconds + 2, '2', 'buy', String(102 + index)),
    ]).flat();
    const input = series(prints, 8n * width);
    const complete = analyze(input, seconds);
    for (const bin of complete) {
      const { after, nextFromFinal, ...evidence } = bin;
      const prefix = analyze({ ...input, end: bin.end }, seconds).at(-1)!;
      assert.deepEqual(prefix, { ...evidence, after: null, nextFromFinal: null });
      const atGroup = bin.start + 2n * NS;
      const before = analyze({ ...input, end: atGroup }, seconds).at(-1)!;
      const admitted = analyze({ ...input, end: atGroup + 1n }, seconds).at(-1)!;
      assert.equal(before.prints.length, 1);
      assert.equal(before.finalTime, bin.start + NS);
      assert.equal(before.finalVolume, '2');
      assert.equal(before.response, null);
      assert.equal(admitted.prints.length, 3);
      assert.equal(admitted.finalTime, atGroup);
      assert.equal(admitted.finalVolume, '3');
      assert.equal(admitted.finalVwap, bin.finalVwap);
      assert.equal(admitted.response, bin.response);
      assert.equal(admitted.after, null);
      assert.equal(admitted.nextFromFinal, null);
      assert.equal(admitted.multiple, null);
      assert.equal(admitted.burst, false);
      assert.equal(admitted.stalled, false);
      assert.equal(admitted.fading, false);
      assert.deepEqual(analyze({ ...input, end: atGroup }, seconds).at(-1), before);
      if (bin.end < input.end) {
        assert.notEqual(after, null);
        assert.notEqual(nextFromFinal, null);
      }
    }
  }
});

test('CVD records observed intersection and preserves the accumulation cause throughout each run', () => {
  const prints = [print(4, '2'), print(11, '3', 'sell'), print(21, '4')];
  const partial = analyze(series(prints, 30n * NS, 3n * NS + 123n), 10);
  assert.deepEqual(partial.map(bin => [bin.cvd, bin.cvdStart, bin.cvdReason]), [
    ['2', 3n * NS + 123n, 'partial_start'], ['-1', 3n * NS + 123n, 'partial_start'],
    ['3', 3n * NS + 123n, 'partial_start'],
  ]);
  const observed = analyze({ ...series(prints, 30n * NS), observedStart: 3n * NS + 456n }, 10);
  assert.equal(observed[0]!.cvdStart, 3n * NS + 456n);
  assert.equal(observed[0]!.cvdReason, 'partial_start');
  assert.equal(observed[0]!.closed, false);
  const full = analyze(series(prints, 30n * NS), 10);
  assert.deepEqual(full.map(bin => [bin.cvdStart, bin.cvdReason]), [
    [0n, 'extract_start'], [0n, 'extract_start'], [0n, 'extract_start'],
  ]);
  const native = analyze({ ...series(prints, 30n * NS), basis: 'mono' }, 10);
  assert.equal(native[0]!.cvdReason, 'window_start');
  assert.equal(native[2]!.cvdStart, 0n);
  const priorLoss = analyze({ ...series(prints, 30n * NS, 3n * NS), flowGaps: [[0n, 3n * NS]] }, 10);
  assert.deepEqual(priorLoss, analyze(series(prints, 30n * NS, 3n * NS), 10));
});

test('every invalid CVD bin reports its own cause and resets the next valid run without bridging', () => {
  const input = series([
    print(1, '2'), print(31, '3'), print(41, '1', 'unknown'), print(51, '4'),
    print(61, '0'), print(71, '5'), print(81, '1', 'buy', '100', ''),
    print(91, '6'), print(101, '1'), print(102, '1', 'buy', '100', 'b'),
    print(111, '7', 'buy', '100', 'b'), print(121, '8'), print(131, '1', 'unknown'),
  ], 140n * NS);
  const bins = analyze({ ...input, flowGaps: [[10n * NS, 20n * NS], [130n * NS, 140n * NS]] }, 10);
  assert.deepEqual(bins.map(bin => [bin.cvd, bin.cvdStart, bin.cvdReason]), [
    ['2', 0n, 'extract_start'],
    [null, null, 'continuity_gap'],
    [null, null, 'empty_bin'],
    ['3', 30n * NS, 'prior_bin_empty'],
    [null, null, 'unknown_side'],
    ['4', 50n * NS, 'unknown_side'],
    [null, null, 'zero_volume'],
    ['5', 70n * NS, 'zero_volume'],
    [null, null, 'continuity_gap'],
    ['6', 90n * NS, 'continuity_gap'],
    [null, null, 'segment_change'],
    ['7', 110n * NS, 'segment_change'],
    ['8', 120n * NS, 'segment_change'],
    [null, null, 'continuity_gap'],
  ]);
  assert.equal(bins[10]!.volume, '2');
  assert.equal(bins[10]!.delta, '2');
  assert.equal(bins[13]!.volume, '1');
  const rewind = analyze({ ...input, end: 40n * NS, flowGaps: [[10n * NS, 20n * NS]] }, 10);
  assert.deepEqual(rewind.map(bin => [bin.cvd, bin.cvdStart, bin.cvdReason]),
    bins.slice(0, 4).map(bin => [bin.cvd, bin.cvdStart, bin.cvdReason]));
});

test('the display cap does not carry hidden CVD through an invalid oldest visible bin', () => {
  const prints = Array.from({ length: 130 }, (_, index) => print(index * 10 + 1));
  const input = series(prints, 1300n * NS);
  const bins = analyze({ ...input, flowGaps: [[100n * NS, 110n * NS]] }, 10);
  assert.equal(bins[0]!.cvd, null);
  assert.equal(bins[0]!.cvdStart, null);
  assert.equal(bins[0]!.cvdReason, 'continuity_gap');
  assert.equal(bins[1]!.cvd, '1');
  assert.equal(bins[1]!.cvdStart, 110n * NS);
  assert.equal(bins[1]!.cvdReason, 'continuity_gap');
  const noPrints = analyze(series(prints.filter(row => row.t !== 101n * NS), 1300n * NS), 10);
  assert.equal(noPrints[0]!.cvdReason, 'empty_bin');
  assert.equal(noPrints[1]!.cvd, '1');
  assert.equal(noPrints[1]!.cvdStart, 110n * NS);
  assert.equal(noPrints[1]!.cvdReason, 'prior_bin_empty');
});

test('Reservoir ETH distinguishes a five-second empty-bin restart from extract signed flow', () => {
  const study = parseStudy(readFileSync(new URL('./history/reservoir.json', import.meta.url), 'utf8'));
  const market = study.markets.find(market => market.symbol === 'ETH')!;
  const view = studyAt(market, Date.UTC(2026, 10, 17, 4, 9, 49, 999));
  const input = studySeries(view);
  const narrow = analyze(input, 5), wide = analyze(input, 10);
  const anchor = BigInt(Date.UTC(2026, 10, 17, 4, 9, 40)) * 1_000_000n;
  const empty = narrow.find(bin => bin.end === anchor)!;
  assert.equal(empty.prints.length, 0);
  assert.equal(empty.cvd, null);
  assert.equal(empty.cvdStart, null);
  assert.equal(empty.cvdReason, 'empty_bin');
  assert.equal(narrow.at(-1)!.cvd, '0.7276');
  assert.equal(narrow.at(-1)!.cvdStart, anchor);
  assert.equal(narrow.at(-1)!.cvdReason, 'prior_bin_empty');
  assert.equal(wide.at(-1)!.cvd, '-286.6875');
  assert.equal(view.flow.at(-1)!.cumulative, '-286.6875');
  assert.equal(wide.at(-1)!.cvdStart, input.start);
  assert.equal(wide.at(-1)!.cvdReason, 'extract_start');
});

test('Reservoir BTC alternate references remain gated at the inclusive historical millisecond cutoff', () => {
  const study = parseStudy(readFileSync(new URL('./history/reservoir.json', import.meta.url), 'utf8'));
  const market = study.markets.find(market => market.symbol === 'BTC')!;
  const at = (second: number, ms: number) => studySeries(studyAt(market, Date.UTC(2026, 10, 17, 4, 8, second, ms)));
  const start = BigInt(Date.UTC(2026, 10, 17, 4, 8, 40)) * 1_000_000n;
  const eventAt = (input: Series) => analyze(input, 10).find(bin => bin.start === start)!;
  const event = eventAt(at(49, 999));
  assert.equal(event.closed, true);
  assert.equal(event.finalTime, BigInt(Date.UTC(2026, 10, 17, 4, 8, 48, 52)) * 1_000_000n);
  assert.equal(event.finalVolume, '0.00025');
  assert.equal(event.finalVwap, '64923');
  assert.equal(formatResponse(event, 'response'), '+0.4438 bp');
  assert.equal(event.after, null);
  assert.equal(event.nextFromFinal, null);
  assert.deepEqual(eventAt(at(59, 998)), event);
  const complete = eventAt(at(59, 999));
  assert.equal(formatResponse(complete, 'after'), '+0.4646 bp');
  assert.equal(formatResponse(complete, 'nextFromFinal'), '+0.0203 bp');
  const { after, nextFromFinal, ...evidence } = complete;
  assert.notEqual(after, nextFromFinal);
  assert.deepEqual({ ...evidence, after: null, nextFromFinal: null }, event);
  assert.deepEqual(eventAt(at(49, 999)), event);
});

test('same-clock A to B to A boundaries reset CVD even without an intervening empty bin', () => {
  const input = { ...series([print(1, '2'), print(11, '3', 'sell', '100', 'b'), print(21, '4')], 30n * NS),
    basis: 'mono' as const };
  const bins = analyze(input, 10);
  assert.deepEqual(bins.map(bin => [bin.cvd, bin.cvdStart, bin.cvdReason]), [
    ['2', 0n, 'window_start'], ['-3', 10n * NS, 'segment_change'], ['4', 20n * NS, 'segment_change'],
  ]);
  assert.ok(bins.every(bin => bin.after === null && bin.nextFromFinal === null));
  assert.deepEqual(analyze({ ...input, end: 10n * NS }, 10)[0], bins[0]);
});

test('response labels compare exact weighted movements at the signed sub-display boundary', () => {
  for (const [size, sub] of [
    ['9999.000000000001', true],
    ['9999', false],
    ['9998.999999999999', false],
  ] as const) {
    for (const [price, sign] of [['100.01', '+'], ['99.99', '-']] as const) {
      const last = [print(2, size, 'buy', '100'), print(2, '1', 'buy', price)];
      const inBin = analyze(series([print(1), ...last], 10n * NS), 10)[0]!;
      const following = analyze(series([print(1), ...last.map(row => ({ ...row, t: row.t + 10n * NS }))],
        20n * NS), 10)[0]!;
      const label = `${sign}${sub ? '<0.0001' : '0.0001'} bp`;
      assert.equal(formatResponse(inBin, 'response'), label);
      assert.equal(formatResponse(following, 'after'), label);
      assert.equal(formatResponse(following, 'nextFromFinal'), label);
      assert.equal(inBin.responseSubDisplay === true, sub);
      assert.equal(following.afterSubDisplay === true, sub);
      assert.equal(following.nextFromFinalSubDisplay === true, sub);
      assert.equal(inBin.stalled, false);
    }
  }
  const recurring = analyze(series([print(1), print(2, '2', 'buy', '100'), print(2, '1', 'buy', '100.01')],
    10n * NS), 10)[0]!;
  assert.equal(formatResponse(recurring, 'response'), '+0.3333 bp');
  assert.equal(formatResponse(analyze(series([print(1), print(2)], 10n * NS), 10)[0]!, 'response'), '0.0000 bp');
});

test('response and elapsed labels preserve tiny signs and bigint duration precision', () => {
  const example = analyze(series([print(1), print(2, '1', 'buy', '100.00464567')], 10n * NS), 10)[0]!;
  assert.equal(formatResponse({ ...example, response: null }, 'response'), 'Unavailable');
  assert.equal(formatResponse({ ...example, response: 0 }, 'response'), '0.0000 bp');
  assert.equal(formatResponse({ ...example, response: -0 }, 'response'), '0.0000 bp');
  assert.equal(formatResponse(example, 'response'), '+0.4646 bp');
  assert.equal(formatResponse({ ...example, response: -0.197567 }, 'response'), '-0.1976 bp');
  assert.equal(elapsedLabel(4_100_000_000n), '4.100s');
  assert.equal(elapsedLabel(0n), '0.000s');
  assert.equal(elapsedLabel(999_999n), '<0.001s');
  assert.equal(elapsedLabel(-1n), '-<0.001s');
  const epoch = 10n ** 80n;
  assert.equal(elapsedLabel(epoch + 4_100_999_999n - epoch), '4.100s');
  assert.equal(elapsedLabel(epoch + 123_000_000n), `${epoch / NS}.123s`);
  const tiny = analyze(series([print(1, '1', 'buy', '1e400'),
    print(2, '1', 'buy', `${10n ** 400n + 1n}`)], 10n * NS), 10)[0]!;
  assert.ok(tiny.response !== null && tiny.response > 0);
  assert.equal(formatResponse(tiny, 'response'), '+<0.0001 bp');
});

test('pathological decimal exponents are rejected before allocating giant integers', () => {
  assert.throws(() => analyze(series([print(1, '1e999999999')], 10n * NS), 10), /display bounds/);
  assert.throws(() => analyze(series([print(1, '9'.repeat(2049))], 10n * NS), 10), /display bounds/);
  // An old out-of-window delivery is not parsed or allowed to spoil the current window.
  const bins = analyze(series([print(1, '1e999999999'), print(1991, '2')], 2000n * NS), 10);
  assert.equal(bins.at(-1)!.volume, '2');
});
