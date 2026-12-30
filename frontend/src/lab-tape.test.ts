import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseStudy, studyAt } from './history/study-model.ts';
import type { StudyMarket } from './history/study-model.ts';
import { analyze, hasKnownSide } from './lab/model.ts';
import type { Bin, Print, Series } from './lab/model.ts';
import { studySeries } from './lab/sources.ts';
import { filterTape, resolveTapePin, summarizeTape, tapeShare } from './lab/tape-model.ts';
import type { TapeFilter, TapePin, TapeSummary } from './lab/tape-model.ts';

const NS = 1_000_000_000n;
const MS = 1_000_000n;
const widths = [5, 10, 15, 30] as const;
const study = parseStudy(readFileSync(new URL('./history/reservoir.json', import.meta.url), 'utf8'));
const btc = study.markets.find(market => market.symbol === 'BTC')!;
const utc = (second: number, millisecond = 0) => Date.UTC(2026, 10, 17, 4, 8, second, millisecond);

function print(second: number, size: string, side: Print['side'] = 'buy', price = '37.25', segment = 'authored'): Print {
  return { t: BigInt(second) * NS, size, side, price, segment };
}
function series(prints: readonly Print[], patch: Partial<Series> = {}): Series {
  return { key: 'authored-tape', symbol: 'SYNTH', base: 'SYNTH', quote: 'USD', source: 'Authored observations',
    basis: 'mono', start: 0n, end: 10n * NS, prints, books: [], warnings: [], step: null, ...patch };
}
function binAt(input: Series, t: bigint, seconds = 10): Bin {
  const bin = analyze(input, seconds).find(value => value.start <= t && t < value.end);
  assert.ok(bin, `No admitted interval at ${t}`);
  return bin;
}
function filtered(summary: TapeSummary, patch: Partial<TapeFilter> = {}) {
  return filterTape(summary, { mode: 'groups', side: 'all', minimum: '', ...patch });
}
function rates(summary: TapeSummary) {
  return [summary.printsPerSecond, summary.buyPerSecond, summary.sellPerSecond];
}

// Independent fixed-point oracle, only for these bounded authored/bundled decimals.
// It does not call production decimal, grouping, ranking, or presentation helpers.
const SCALE = 10n ** 40n;
function units(value: string): bigint {
  const [whole, fraction = ''] = value.split('.');
  assert.ok(fraction.length <= 40);
  return BigInt(whole!) * SCALE + BigInt(fraction.padEnd(40, '0'));
}
function decimal(value: bigint): string {
  const digits = value.toString().padStart(41, '0');
  const fraction = digits.slice(-40).replace(/0+$/, '');
  return digits.slice(0, -40) + (fraction ? `.${fraction}` : '');
}
function distribution(prints: readonly Print[]) {
  const sizes = prints.map(value => units(value.size)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  return [decimal(sizes[Math.ceil(sizes.length / 2) - 1]!),
    decimal(sizes[Math.ceil(sizes.length * 9 / 10) - 1]!), decimal(sizes.at(-1)!)];
}
function economic(summary: TapeSummary) {
  return {
    groups: summary.groups.map(group => ({ t: group.t, volume: group.volume, buy: group.buy, sell: group.sell,
      unknown: group.unknown, max: group.max, count: group.prints.length,
      levels: group.levels.map(level => ({ price: level.price, volume: level.volume, buy: level.buy,
        sell: level.sell, unknown: level.unknown, count: level.prints.length })) })),
    largest: summary.largest?.t ?? null,
    distribution: [summary.median, summary.p90, summary.max], rates: rates(summary),
  };
}

test('Reservoir A/B reconcile exact prints, whole intervals and every price split through the real prefix pipeline', () => {
  const input = studySeries(studyAt(btc, utc(50) - 1));
  const a = binAt(input, BigInt(utc(13, 457)) * MS);
  const b = binAt(input, BigInt(utc(40, 612)) * MS);
  assert.deepEqual([a.prints.length, a.buy, a.sell, a.volume, a.delta], [32, '1.04561', '6.03743', '7.08304', '-4.99182']);
  assert.deepEqual([b.prints.length, b.buy, b.sell, b.volume, b.delta], [29, '0.055', '6.17426', '6.22926', '-6.11926']);
  const sa = summarizeTape(a), sb = summarizeTape(b);
  const ga = sa.groups.find(group => group.t === BigInt(utc(13, 457)) * MS)!;
  const gb = sb.groups.find(group => group.t === BigInt(utc(40, 612)) * MS)!;
  assert.equal(sa.largest, ga);
  assert.equal(sb.largest, gb);
  assert.deepEqual([ga.prints.length, ga.volume, ga.buy, ga.sell, ga.unknown, ga.max], [17, '5.87318', '0', '5.87318', '0', '1.68746']);
  assert.deepEqual([gb.prints.length, gb.volume, gb.buy, gb.sell, gb.unknown, gb.max], [21, '6.16114', '0', '6.16114', '0', '1.15526']);
  assert.deepEqual(ga.levels.map(level => [level.price, level.prints.length, level.volume]), [['64930', 17, '5.87318']]);
  assert.deepEqual(gb.levels.map(level => [level.price, level.prints.length, level.volume]), [
    ['64923', 12, '0.87866'], ['64922', 3, '1.23817'], ['64921', 1, '0.10646'],
    ['64920', 1, '0.61614'], ['64919', 2, '2.1575'], ['64918', 2, '1.16421'],
  ]);
  for (const group of [ga, gb]) {
    const originals = input.prints.filter(value => value.t === group.t);
    assert.equal(group.prints.length, originals.length);
    group.prints.forEach((value, index) => assert.equal(value, originals[index]));
    for (const level of group.levels) {
      assert.equal(level.buy, '0');
      assert.equal(level.sell, level.volume);
      assert.equal(level.unknown, '0');
      assert.deepEqual(level.prints, originals.filter(value => value.price === level.price));
    }
  }
  for (const [bin, summary] of [[a, sa], [b, sb]] as const) {
    assert.deepEqual([summary.median, summary.p90, summary.max], distribution(bin.prints));
    const buys = bin.prints.filter(value => value.side === 'buy').reduce((sum, value) => sum + units(value.size), 0n);
    const sells = bin.prints.filter(value => value.side === 'sell').reduce((sum, value) => sum + units(value.size), 0n);
    assert.deepEqual(rates(summary), [decimal(BigInt(bin.prints.length) * SCALE / 10n), decimal(buys / 10n), decimal(sells / 10n)]);
    assert.deepEqual([filtered(summary).count, filtered(summary).volume], [bin.prints.length, bin.volume]);
  }
  assert.deepEqual(rates(sa), ['3.2', '0.104561', '0.603743']);
  assert.deepEqual(rates(sb), ['2.9', '0.0055', '0.617426']);
});

test('six-base-unit threshold changes its unit, never the A/B totals or expanded constituents', () => {
  const input = studySeries(studyAt(btc, utc(50) - 1));
  const a = summarizeTape(binAt(input, BigInt(utc(13, 457)) * MS));
  const b = summarizeTape(binAt(input, BigInt(utc(40, 612)) * MS));
  const before = structuredClone([a, b]);
  for (const summary of [a, b]) {
    assert.deepEqual(filtered(summary, { mode: 'prints', minimum: '6' }), { rows: [], count: 0, volume: '0', invalid: false });
  }
  assert.equal(filtered(a, { minimum: '6' }).count, 0);
  const group = filtered(b, { minimum: '6' });
  assert.deepEqual([group.rows.length, group.count, group.volume, group.invalid], [1, 21, '6.16114', false]);
  assert.equal(group.rows[0]!.group, b.largest);
  assert.equal(group.rows[0]!.print, null);
  assert.equal(group.rows[0]!.ordinal, null);
  const band = { low: '64922', high: '64923' };
  const contained = filtered(b, { minimum: '6', side: 'sell', band });
  assert.deepEqual([contained.count, contained.volume], [21, '6.16114']);
  const exact = filtered(b, { mode: 'prints', side: 'sell', band });
  assert.deepEqual([exact.count, exact.volume], [3, '1.23817']);
  assert.deepEqual(exact.rows.map(row => row.ordinal), [12, 13, 14]);
  exact.rows.forEach(row => assert.equal(row.print, row.group.prints[row.ordinal!]));
  assert.deepEqual([a, b], before);
});

test('distribution uses nearest-rank individual sizes, not group totals, with fixed-duration known-side rates', () => {
  const sizes = ['0', '0.1', '0.2', '0.3', '0.4', '0.5', '0.6', '0.7', '0.8', '1.4'];
  const prints = sizes.map((size, index) => print(index === 9 ? 9 : 1, size, index % 2 === 0 ? 'buy' : 'sell'));
  const summary = summarizeTape(binAt(series(prints), NS));
  assert.deepEqual(summary.groups.map(group => [group.t, group.volume]), [[9n * NS, '1.4'], [NS, '3.6']]);
  assert.deepEqual([summary.median, summary.p90, summary.max], ['0.4', '0.8', '1.4']);
  assert.deepEqual(rates(summary), ['1', '0.2', '0.3']);
  const before = structuredClone(summary);
  const selected = filtered(summary, { mode: 'prints', minimum: '.5', side: 'sell' });
  assert.deepEqual([selected.count, selected.volume], [3, '2.6']);
  assert.deepEqual(summary, before);
  const odd = summarizeTape(binAt(series([print(1, '2'), print(2, '9'), print(3, '4')]), NS));
  assert.deepEqual([odd.median, odd.p90, odd.max], ['4', '9', '9']);
  const one = summarizeTape(binAt(series([print(1, '0.007')]), NS));
  assert.deepEqual([one.median, one.p90, one.max], ['0.007', '0.007', '0.007']);
});

test('terminating rates retain full source precision at every supported width, including sub-display amounts', () => {
  const prints = [print(1, '3.000000000000000003'), print(2, '0.000000000000000003', 'sell'), print(3, '0')];
  for (const seconds of widths) {
    const summary = summarizeTape(binAt(series(prints, { end: BigInt(seconds) * NS }), NS, seconds));
    assert.deepEqual(rates(summary), [
      decimal(3n * SCALE / BigInt(seconds)),
      decimal(units('3.000000000000000003') / BigInt(seconds)),
      decimal(units('0.000000000000000003') / BigInt(seconds)),
    ], `${seconds}s terminating rates must stay exact`);
  }
});

test('15s repeating rates disclose truncation and never turn positive sub-display flow into zero', () => {
  for (const [buy, sell, expectedBuy, expectedSell] of [
    ['1', '2', '≈0.066666', '≈0.133333'],
    ['0.000001', '0.000015000001', '<0.000001', '≈0.000001'],
    ['9007199254740993.000000000000000001', '0', '≈600479950316066.2', '0'],
  ] as const) {
    const input = series([print(1, buy), print(2, sell, 'sell')], { end: 15n * NS });
    const summary = summarizeTape(binAt(input, NS, 15));
    assert.deepEqual(rates(summary), ['≈0.133333', expectedBuy, expectedSell]);
    assert.deepEqual([summary.groups[0]!.volume, summary.groups[1]!.volume], [sell, buy],
      'rate presentation must not round the underlying quantities');
  }
});

test('ties contain mixed sides and distinct duplicates; side and half-open price filters must match one constituent', () => {
  const first = print(1, '2', 'buy', '41');
  const duplicate = { ...first };
  const sell = print(1, '3', 'sell', '42');
  const unknown = print(1, '0', 'unknown', '43');
  const later = print(3, '7', 'sell', '44');
  const prints = [later, first, sell, duplicate, unknown];
  const summary = summarizeTape(binAt(series(prints), NS));
  assert.deepEqual(summary.groups.map(group => group.t), [3n * NS, NS]);
  const tie = summary.groups[1]!;
  assert.equal(summary.largest, tie, 'equal maximum size chooses the earlier exact timestamp');
  assert.deepEqual([tie.volume, tie.buy, tie.sell, tie.unknown, tie.max], ['7', '4', '3', '0', '3']);
  assert.deepEqual(tie.prints, [first, sell, duplicate, unknown]);
  assert.notEqual(tie.prints[0], tie.prints[2]);
  assert.equal(tie.prints[0], first);
  assert.equal(tie.prints[2], duplicate);
  assert.deepEqual(tie.levels.map(level => [level.price, level.volume, level.prints.length]), [['43', '0', 1], ['42', '3', 1], ['41', '4', 2]]);
  assert.deepEqual(rates(summary), ['0.5', null, null], 'even a zero-sized unknown withholds both side rates');
  const band = { low: '42', high: '43' };
  for (const mode of ['groups', 'prints'] as const) {
    assert.equal(filtered(summary, { mode, side: 'buy', band }).count, 0);
    assert.equal(filtered(summary, { mode, side: 'unknown', band }).count, 0, 'upper price bound is exclusive');
  }
  assert.deepEqual([filtered(summary, { side: 'sell', band }).count, filtered(summary, { side: 'sell', band }).volume], [4, '7']);
  const isolated = filtered(summary, { mode: 'prints', side: 'sell', band });
  assert.deepEqual([isolated.count, isolated.volume, isolated.rows[0]!.ordinal], [1, '3', 1]);
  assert.equal(isolated.rows[0]!.print, sell);
  assert.equal(filtered(summary, { side: 'sell', band, minimum: '7' }).count, 4);
  assert.equal(filtered(summary, { mode: 'prints', side: 'sell', band, minimum: '7' }).count, 0);
  const duplicates = filtered(summary, { mode: 'prints', side: 'buy', minimum: '2' });
  assert.deepEqual([duplicates.count, duplicates.volume], [2, '4']);
  assert.deepEqual(duplicates.rows.map(row => row.ordinal), [0, 2]);
  assert.deepEqual(duplicates.rows.map(row => row.print), [first, duplicate]);
  const zero = filtered(summary, { mode: 'prints', side: 'unknown', minimum: '0' });
  assert.deepEqual([zero.count, zero.volume, zero.rows[0]!.ordinal], [1, '0', 3]);
});

test('a retained tie distinguishes an excluded record or price from the execution qualifying the group', () => {
  const sell = print(1, '2', 'sell', '41');
  const buy = print(1, '1', 'buy', '41.0');
  const other = print(1, '1', 'buy', '42');
  const summary = summarizeTape(binAt(series([sell, buy, other, { ...sell }]), NS));
  const locate = (pin: TapePin, filter: TapeFilter) => resolveTapePin(filterTape(summary, filter).rows, pin, filter);
  const groups: TapeFilter = { mode: 'groups', side: 'buy', minimum: '6', band: { low: '41', high: '42' } };
  const price = { t: NS, price: '41' };
  const duplicate = { ...price, ordinal: 3 };
  assert.deepEqual(locate(duplicate, groups), { index: 0, via: buy });
  assert.deepEqual(locate(price, groups), { index: 0, via: undefined }, 'a buy at the same price qualifies');
  assert.deepEqual(locate({ ...price, ordinal: 1 }, groups), { index: 0, via: undefined }, 'minimum applies to the group');
  assert.deepEqual(locate({ t: NS }, groups), { index: 0, via: undefined });
  assert.deepEqual(locate({ t: NS, price: '42' }, groups), { index: 0, via: buy }, 'the upper bound excludes this buy');
  assert.deepEqual(locate(price, { ...groups, band: { low: '42', high: '43' } }), { index: 0, via: other });
  assert.deepEqual(locate(price, { ...groups, minimum: '6.01' }), { index: -1, via: undefined });
  const prints: TapeFilter = { mode: 'prints', side: 'buy', minimum: '1' };
  assert.equal(locate(duplicate, prints).index, -1, 'another record at the same price cannot replace the sell');
  assert.equal(locate(duplicate, { ...prints, side: 'sell' }).index, 1);
  assert.equal(locate(duplicate, { ...prints, side: 'all' }).index, 3);
});

test('aggregate evidence is permutation invariant while source enumeration, duplicate identity and ordinals are retained', () => {
  const prints = [print(1, '2', 'buy', '0041.00'), print(1, '3', 'sell', '42'), print(1, '2', 'buy', '41'),
    print(2, '7', 'unknown', '43'), print(3, '0.5', 'sell', '40')];
  const expected = economic(summarizeTape(binAt(series(prints), NS)));
  const permutations = [prints, [...prints].reverse(), [...prints.slice(2), ...prints.slice(0, 2)],
    [prints[3]!, prints[0]!, prints[4]!, prints[2]!, prints[1]!]];
  for (const input of permutations) {
    const summary = summarizeTape(binAt(series(input), NS));
    assert.deepEqual(economic(summary), expected);
    for (const group of summary.groups) {
      const originals = input.filter(value => value.t === group.t);
      group.prints.forEach((value, index) => assert.equal(value, originals[index]));
      const rows = filtered(summary, { mode: 'prints' }).rows.filter(row => row.group.t === group.t);
      assert.deepEqual(rows.map(row => row.ordinal), originals.map((_, index) => index));
      rows.forEach((row, index) => assert.equal(row.print, originals[index]));
    }
    const first = summary.groups.find(group => group.t === NS)!;
    assert.deepEqual(first.levels.map(level => [level.price, level.volume]), [['42', '3'], ['41', '4']]);
    assert.deepEqual(filtered(summary).rows.map(row => row.group.t), [3n * NS, 2n * NS, NS]);
  }
});

test('no-known-side, empty, observed-zero and balanced bins remain distinguishable', () => {
  const unknownBin = binAt(series([print(1, '4', 'unknown')]), NS);
  const balancedBin = binAt(series([print(1, '2'), print(2, '2', 'sell')]), NS);
  const zeroBin = binAt(series([print(1, '0')]), NS);
  const emptyBin = binAt(series([]), NS);
  const unknown = summarizeTape(unknownBin), balanced = summarizeTape(balancedBin);
  const zero = summarizeTape(zeroBin), empty = summarizeTape(emptyBin);
  assert.deepEqual([hasKnownSide(unknownBin), hasKnownSide(balancedBin), hasKnownSide(zeroBin), hasKnownSide(emptyBin)], [false, true, true, false]);
  assert.deepEqual(rates(unknown), ['0.1', null, null]);
  assert.deepEqual(rates(balanced), ['0.2', '0.2', '0.2']);
  assert.deepEqual(rates(zero), ['0.1', '0', '0']);
  assert.deepEqual(rates(empty), [null, null, null]);
  assert.deepEqual([empty.groups, empty.largest, empty.median, empty.p90, empty.max], [[], null, null, null, null]);
  assert.deepEqual([zero.median, zero.p90, zero.max, zero.largest!.volume], ['0', '0', '0', '0']);
  assert.deepEqual(filtered(empty), { rows: [], count: 0, volume: '0', invalid: false });
  assert.equal(filtered(unknown, { side: 'buy' }).count, 0);
  assert.equal(filtered(unknown).count, 1);
});

test('gaps, continuity changes, partial starts, partial ends and truncated scope withhold rates without deleting observations', () => {
  const prints = [print(1, '2'), print(8, '3', 'sell')];
  const cases: Series[] = [
    series(prints, { flowGaps: [[4n * NS, 5n * NS]] }),
    series([prints[0]!, { ...prints[1]!, segment: 'changed' }]),
    series(prints.map(value => ({ ...value, segment: '' }))),
    series(prints, { start: NS }),
    series(prints, { observedStart: NS }),
    series(prints, { end: 9n * NS }),
    series(prints, { flowSegments: [{ t: 0n, segment: 'a' }, { t: 4n * NS, segment: 'b' }] }),
  ];
  for (const input of cases) {
    const bin = binAt(input, NS), summary = summarizeTape(bin);
    assert.deepEqual(rates(summary), [null, null, null]);
    assert.deepEqual([summary.median, summary.p90, summary.max], ['2', '3', '3']);
    assert.deepEqual([filtered(summary).count, filtered(summary).volume], [2, '5']);
  }
  const cut = summarizeTape(binAt(series(prints, { start: 2n * NS }), 8n * NS));
  assert.deepEqual([filtered(cut).count, filtered(cut).volume], [1, '3']);
  assert.deepEqual(rates(cut), [null, null, null]);
  const clean = summarizeTape(binAt(series(prints, { flowGaps: [[10n * NS, 11n * NS]] }), NS));
  assert.deepEqual(rates(clean), ['0.2', '0.2', '0.3'], 'loss at the exclusive boundary does not contaminate this bin');
});

test('near-equal decimal prices and huge/tiny amounts never collapse in membership, ranking or threshold comparisons', () => {
  const low = '9007199254740993.000000000000000001';
  const mid = '9007199254740993.000000000000000002';
  const high = '9007199254740993.000000000000000003';
  const huge = print(1, '9007199254740993.000000000000000001', 'buy', low);
  const tiny = print(1, '0.000000000000000002', 'sell', high);
  const winner = print(2, '9007199254740993.000000000000000004', 'buy', mid);
  const canonical = print(1, '0', 'buy', `${low}0`);
  const summary = summarizeTape(binAt(series([tiny, winner, huge, canonical]), NS));
  assert.equal(summary.largest!.t, 2n * NS);
  assert.deepEqual(summary.groups.map(group => group.volume), ['9007199254740993.000000000000000004', '9007199254740993.000000000000000003']);
  assert.deepEqual(summary.groups[1]!.levels.map(level => [level.price, level.volume, level.prints.length]), [
    [high, '0.000000000000000002', 1], [low, '9007199254740993.000000000000000001', 2],
  ]);
  assert.deepEqual([summary.median, summary.p90, summary.max], ['0.000000000000000002', winner.size, winner.size]);
  assert.deepEqual(rates(summary), ['0.4', '1801439850948198.6000000000000000005', '0.0000000000000000002']);
  const threshold = '9007199254740993.000000000000000003';
  assert.equal(filtered(summary, { minimum: threshold }).count, 4);
  const individual = filtered(summary, { mode: 'prints', minimum: threshold });
  assert.deepEqual([individual.count, individual.volume], [1, winner.size]);
  assert.equal(individual.rows[0]!.print, winner);
  const precise = filtered(summary, { mode: 'prints', band: { low: mid, high } });
  assert.equal(precise.count, 1);
  assert.equal(precise.rows[0]!.print, winner);
  assert.equal(filtered(summary, { mode: 'prints', minimum: '0.000000000000000003', side: 'sell' }).count, 0);
  assert.equal(filtered(summary, { mode: 'prints', minimum: '0.000000000000000002', side: 'sell' }).rows[0]!.print, tiny);
});

test('ordinary decimal thresholds are inclusive; malformed, exponent and oversized inputs cannot silently clear a filter', () => {
  const summary = summarizeTape(binAt(series([print(1, '0'), print(2, '0.5'), print(3, '1'), print(4, '1.25')]), NS));
  for (const [minimum, count, volume] of [['', 4, '2.75'], ['0', 4, '2.75'], ['.5', 3, '2.75'], ['1.', 2, '2.25'], ['01.00', 2, '2.25']] as const) {
    for (const mode of ['prints', 'groups'] as const) {
      const result = filtered(summary, { mode, minimum });
      assert.deepEqual([result.invalid, result.count, result.volume], [false, count, volume], minimum);
    }
  }
  for (const minimum of ['-1', '-0', '1e3', '1E-9', 'NaN', 'Infinity', '.', '1.2.3', '1,000', '0x10', '9'.repeat(2049)]) {
    for (const mode of ['prints', 'groups'] as const) {
      assert.deepEqual(filtered(summary, { mode, minimum }), { rows: [], count: 0, volume: '0', invalid: true }, minimum.slice(0, 24));
    }
  }
  assert.deepEqual([filtered(summary).count, filtered(summary).volume], [4, '2.75']);
});

test('visible-share presentation never disguises unavailable, tiny nonzero or almost-all quantities as zero or all', () => {
  assert.equal(tapeShare('0', '0'), '—');
  assert.equal(tapeShare('1', '0'), '—');
  assert.equal(tapeShare('9891', '10000'), '98.91%');
  assert.equal(tapeShare('0.000000000000000001', '9007199254740993'), '<0.01%');
  assert.equal(tapeShare('9007199254740993', '9007199254740993.000000000000000001'), '>99.99%');
  assert.match(tapeShare('0', '1'), /^0(?:\.0+)?%$/);
  assert.match(tapeShare('1', '1'), /^100(?:\.0+)?%$/);
});

test('represented totals cover more than a page and never deduplicate equal-looking records', () => {
  const prints = Array.from({ length: 61 }, () => print(1, '0.01', 'sell'));
  const summary = summarizeTape(binAt(series(prints), NS));
  const result = filtered(summary, { mode: 'prints', minimum: '.01' });
  assert.deepEqual([result.rows.length, result.count, result.volume], [61, 61, '0.61']);
  result.rows.forEach((row, index) => {
    assert.equal(row.ordinal, index);
    assert.equal(row.print, prints[index]);
  });
  assert.deepEqual([filtered(summary).rows.length, filtered(summary).count, filtered(summary).volume], [1, 61, '0.61']);
  assert.equal(summary.largest!.prints.length, 61);
  const separate = prints.map((value, index) => ({ ...value, t: BigInt(index + 1) }));
  const groups = summarizeTape(binAt(series(separate), NS));
  const grouped = filtered(groups, { minimum: '.01' });
  assert.deepEqual([grouped.rows.length, grouped.count, grouped.volume], [61, 61, '0.61']);
  assert.deepEqual(grouped.rows.map(row => row.group.t), separate.map(value => value.t).reverse());
  assert.equal(groups.largest!.t, 1n, 'equal maxima use the earliest nanosecond, not input or display order');
});

test('retention and an advancing admitted start never restore dropped timestamp groups through filtering', () => {
  for (const seconds of widths) {
    const width = BigInt(seconds) * NS;
    const prints = Array.from({ length: 126 }, (_, index) => ({ ...print(0, index < 6 ? '999' : '1'), t: BigInt(index) * width + 1n }));
    const input = series(prints, { end: 126n * width });
    const bins = analyze(input, seconds);
    assert.equal(bins[0]!.start, 6n * width);
    assert.equal(bins.length, 120);
    const summaries = bins.map(summarizeTape);
    assert.deepEqual(summaries.flatMap(summary => filtered(summary, { mode: 'prints' }).rows.map(row => row.print)), prints.slice(6));
    assert.ok(summaries.every(summary => filtered(summary, { minimum: '999' }).count === 0));
    const moved = analyze({ ...input, start: 7n * width }, seconds).map(summarizeTape);
    assert.deepEqual(moved.flatMap(summary => filtered(summary, { mode: 'prints' }).rows.map(row => row.print)), prints.slice(7));
  }
});

test('all widths preserve exact group identity and source ordinals when regrouping an unordered admitted prefix', () => {
  const prints = [print(17, '3', 'sell'), print(1, '1'), print(17, '2', 'buy', '38'), print(17, '3', 'sell'), print(29, '4')];
  const input = series(prints, { end: 30n * NS });
  for (const seconds of widths) {
    const summary = summarizeTape(binAt(input, 17n * NS, seconds));
    const group = summary.groups.find(value => value.t === 17n * NS)!;
    assert.deepEqual([group.volume, group.buy, group.sell, group.max], ['8', '2', '6', '3']);
    assert.deepEqual(group.prints, [prints[0], prints[2], prints[3]]);
    const rows = filtered(summary, { mode: 'prints' }).rows.filter(row => row.group.t === group.t);
    assert.deepEqual(rows.map(row => row.ordinal), [0, 1, 2]);
    rows.forEach((row, index) => assert.equal(row.print, group.prints[index]));
  }
});

test('real historical rewinds and mutations of every future source kind leave present tape evidence unchanged at all widths', () => {
  const cuts = [utc(13, 456), utc(13, 457), utc(40, 611), utc(40, 612), utc(50) - 1];
  for (const cut of cuts) {
    const changed: StudyMarket = { ...btc,
      trades: btc.trades.map(row => row[0] <= cut ? row : [row[0], row[1] === 'buy' ? 'sell' : 'buy', '999999.000000000001', '777777.000000000001'] as const),
      books: btc.books.map(row => row[0] <= cut ? row : [row[0], '999999', [['1', '777', 1]], [['2', '888', 1]]] as const),
      candles: btc.candles.map(row => row[0] + 60_000 <= cut ? row : [row[0], '2', '3', '1', '2', '999'] as const),
    };
    const admitted = studySeries(studyAt(btc, cut));
    for (const seconds of widths) {
      const before = analyze(admitted, seconds).map(summarizeTape);
      const snapshot = structuredClone(before);
      studyAt(btc, study.endMs);
      const rewind = studySeries(studyAt(btc, cut));
      assert.deepEqual(analyze(rewind, seconds).map(summarizeTape), snapshot);
      assert.deepEqual(analyze(studySeries(studyAt(changed, cut)), seconds).map(summarizeTape), snapshot);
      assert.deepEqual(before, snapshot);
      const groups = before.flatMap(summary => summary.groups);
      assert.ok(groups.every(group => group.t < admitted.end));
      const b = groups.find(group => group.t === BigInt(utc(40, 612)) * MS);
      assert.equal(b?.prints.length ?? 0, cut >= utc(40, 612) ? 21 : 0);
    }
  }
});

test('bigint exclusive-frontier rewinds exclude entire ties and hostile future prints regardless of enumeration', () => {
  const origin = 9_000_000_000_000_000_000_000_000n;
  const cutoff = origin + 4n * NS;
  const early = { ...print(0, '0.000000000000000001'), t: origin + 1n };
  const current = { ...print(0, '2', 'sell'), t: origin + 2n * NS };
  const future = { ...print(0, '999999999999999999999', 'unknown', '99999'), t: cutoff };
  const twin = { ...future };
  const beforeStart = { ...future, t: origin - 1n };
  for (const seconds of widths) {
    const prefix = series([current, early], { start: origin, end: cutoff });
    const expected = analyze(prefix, seconds).map(summarizeTape);
    for (const prints of [[future, current, beforeStart, twin, early], [early, twin, beforeStart, current, future]]) {
      const input = { ...prefix, prints };
      assert.deepEqual(analyze(input, seconds).map(summarizeTape), expected);
      const advanced = analyze({ ...input, end: cutoff + 1n }, seconds).map(summarizeTape);
      const group = advanced.flatMap(summary => summary.groups).find(value => value.t === cutoff)!;
      assert.deepEqual([group.prints.length, group.volume, group.unknown], [2, '1999999999999999999998', '1999999999999999999998']);
      assert.deepEqual(analyze(input, seconds).map(summarizeTape), expected);
      const hostile = { ...input, prints: prints.map(value => value.t < cutoff ? value : { ...value, price: '0', size: 'not-a-decimal' }) };
      assert.deepEqual(analyze(hostile, seconds).map(summarizeTape), expected, 'future records must be fenced before economic parsing');
    }
  }
});
