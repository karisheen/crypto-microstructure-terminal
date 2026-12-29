import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addExact } from './history/flow-bins.ts';
import { buildFootprint, footprintFraction, formatFootprintQty } from './lab/footprint-model.ts';
import type { Bin, Print, Series } from './lab/model.ts';

function series(prints: readonly Print[], step: string | null = '0.1', end = 30n): Series {
  return { key: 'footprint-fixture', symbol: 'TEST', quote: 'USD', source: 'fixture', basis: 'mono',
    start: 0n, end, prints, books: [], warnings: [], step };
}

function bin(start: bigint, prints: readonly Print[], closed = true): Bin {
  let buy = '0', sell = '0', unknown = '0';
  for (const print of prints) {
    if (print.side === 'buy') buy = addExact(buy, print.size);
    else if (print.side === 'sell') sell = addExact(sell, print.size);
    else unknown = addExact(unknown, print.size);
  }
  return { start, end: start + 10n, closed, prints, buy, sell, unknown,
    volume: addExact(addExact(buy, sell), unknown), delta: addExact(buy, `-${sell}`),
    cvd: null, cvdStart: null, cvdReason: null, vwap: null,
    finalTime: prints.reduce<bigint | null>((latest, print) => latest === null || print.t > latest ? print.t : latest, null),
    finalVwap: null, finalVolume: null, multiple: null, response: null, after: null, nextFromFinal: null,
    burst: false, stalled: false, fading: false, segment: prints.length ? 'one' : null };
}

function print(t: bigint, price: string, size: string, side: Print['side']): Print {
  return { t, price, size, side, segment: 'one' };
}

test('footprint and profile conserve exact buy, sell, unknown and total across grouping', () => {
  const first = [print(1n, '12.1', '9007199254740993.000000000001', 'buy'), print(2n, '12.2', '0.2', 'sell'), print(3n, '12.3', '0.3', 'unknown')];
  const second = [print(11n, '12.1', '0.000000000009', 'buy'), print(12n, '12.4', '0.4', 'sell'), print(13n, '12.2', '0.7', 'unknown')];
  const bins = [bin(0n, first), bin(10n, second), bin(20n, [])];
  const source = series([...first, ...second]);
  for (const group of [1, 2, 5, 25]) {
    const result = buildFootprint(source, bins, { group });
    for (const key of ['buy', 'sell', 'unknown', 'volume', 'delta'] as const) {
      const expected = bins.reduce((sum, item) => addExact(sum, item[key]), '0');
      assert.equal(result.rows.reduce((sum, row) => addExact(sum, row.profile[key]), '0'), expected);
      assert.equal(result.columns.reduce((sum, column) => column.cells.reduce((total, cell) => addExact(total, cell[key]), sum), '0'), expected);
      for (const column of result.columns) assert.equal(column.cells.reduce((sum, cell) => addExact(sum, cell[key]), '0'), column.bin[key]);
    }
    assert.equal(result.rows.reduce((sum, row) => sum + row.profile.count, 0), 6);
  }
});

test('all positive-volume ties remain POCs, including unknown-only rows', () => {
  const prints = [print(1n, '1', '0.3', 'buy'), print(2n, '1.1', '0.1', 'sell'), print(3n, '1.1', '0.2', 'sell'), print(4n, '1.2', '0.3', 'unknown')];
  const result = buildFootprint(series(prints), [bin(0n, prints), bin(10n, [])], { group: 1 });
  assert.deepEqual(result.pocRows, [0, 1, 2]);
  assert.deepEqual(result.columns[0]!.pocRows, [0, 1, 2]);
  assert.deepEqual(result.columns[1]!.pocRows, []);
  assert.equal(result.profileMaximum, '0.3');
  assert.equal(result.rows[0]!.profile.unknown, '0.3');
  assert.equal(result.rows[0]!.profile.delta, '0');
  assert.equal(result.rows[0]!.profile.knownCount, 0);
  assert.equal(result.rows[1]!.profile.knownCount, 2);
});

test('balanced known-side flow remains distinguishable from unknown-only and absent flow', () => {
  const prints = [print(1n, '1', '0.2', 'buy'), print(2n, '1', '0.2', 'sell'), print(3n, '1.1', '0.4', 'unknown')];
  const result = buildFootprint(series(prints), [bin(0n, prints), bin(10n, [])], { group: 1 });
  const [unknown, balanced] = result.columns[0]!.cells;
  assert.equal(unknown!.delta, '0');
  assert.equal(unknown!.volume, '0.4');
  assert.equal(unknown!.knownCount, 0);
  assert.equal(balanced!.delta, '0');
  assert.equal(balanced!.knownCount, 2);
  assert.equal(result.rows[1]!.profile.knownCount, 2);
  assert.equal(result.columns[1]!.cells[0]!.count, 0);
});

test('compact footprint quantities fit paired cells without hiding tiny nonzero sizes', () => {
  assert.equal(formatFootprintQty('0.00024'), '0.00024');
  assert.equal(formatFootprintQty('14.60406'), '14.6041');
  assert.equal(formatFootprintQty('0.0000000123456'), '1.23e-8');
  assert.equal(formatFootprintQty('-0.0000000123456'), '-1.2e-8');
  assert.equal(formatFootprintQty('9007199254740993.000000000001'), '9.01e15');
  assert.equal(formatFootprintQty('1234567'), '1234567');
  assert.equal(formatFootprintQty('12345678'), '12.346M');
  assert.equal(formatFootprintQty('0'), '0');
});

test('time gaps and untraded price rows stay aligned without invented executions', () => {
  const early = [print(1n, '10', '2', 'buy')];
  const late = [print(21n, '10.3', '3', 'sell')];
  const result = buildFootprint(series([...early, ...late]), [bin(0n, early), bin(10n, []), bin(20n, late, false)], { group: 1 });
  assert.deepEqual(result.rows.map(row => row.low), ['10.3', '10.2', '10.1', '10']);
  assert.deepEqual(result.columns.map(column => column.bin.start), [0n, 10n, 20n]);
  assert.ok(result.columns[1]!.cells.every(cell => cell.count === 0 && cell.volume === '0'));
  assert.ok(result.columns[1]!.cells.every(cell => cell.knownCount === 0));
  assert.equal(result.rows[1]!.profile.count, 0);
  assert.equal(result.rows[2]!.profile.count, 0);
  assert.equal(result.columns[2]!.bin.closed, false);
  assert.equal(result.columns[0]!.cells[3]!.buy, '2');
  assert.equal(result.columns[2]!.cells[0]!.sell, '3');
});

test('decimal row edges are exact and half-open beyond binary float precision', () => {
  const prints = [print(1n, '0.1', '1', 'buy'), print(2n, '0.19999999999999999999', '2', 'sell'), print(3n, '2e-1', '4', 'unknown'), print(4n, '0.3', '8', 'buy')];
  const result = buildFootprint(series(prints), [bin(0n, prints)], { group: 1 });
  assert.deepEqual(result.rows.map(row => [row.low, row.high, row.profile.volume]), [
    ['0.3', '0.4', '8'], ['0.2', '0.3', '4'], ['0.1', '0.2', '3'],
  ]);
  assert.equal(result.columns[0]!.cells[2]!.delta, '-1');
  assert.equal(result.step, '0.1');
});

test('negative price edges use floor rather than truncation toward zero', () => {
  const prints = [print(1n, '-0.10000000000000000001', '1', 'sell'), print(2n, '-0.1', '2', 'buy'), print(3n, '0', '4', 'unknown')];
  const result = buildFootprint(series(prints), [bin(0n, prints)], { group: 1 });
  assert.deepEqual(result.rows.map(row => [row.low, row.high, row.profile.volume]), [
    ['0', '0.1', '4'], ['-0.1', '0', '2'], ['-0.2', '-0.1', '1'],
  ]);
});

test('large price gaps coarsen manual rows with no quantity loss and no oversized grid', () => {
  const prints = [print(1n, '0.00000001', '2.5', 'buy'), print(2n, '9999999999999', '3.5', 'unknown')];
  const source = series(prints, '0.00000001');
  const manual = buildFootprint(source, [bin(0n, prints)], { group: 1 });
  assert.ok(manual.rows.length <= 96);
  assert.ok(manual.coarsened);
  assert.equal(manual.rows.reduce((sum, row) => addExact(sum, row.profile.volume), '0'), '6');
  const auto = buildFootprint(source, [bin(0n, prints)], { rows: 12 });
  assert.ok(auto.rows.length <= 12);
  assert.equal(auto.rows.reduce((sum, row) => addExact(sum, row.profile.volume), '0'), '6');
});

test('the bounded latest window excludes old columns and their profile size', () => {
  const prints = Array.from({ length: 125 }, (_, index) => print(BigInt(index * 10 + 1), '5', String(index + 1), 'buy'));
  const bins = prints.map((item, index) => bin(BigInt(index * 10), [item]));
  const result = buildFootprint(series(prints, '1', 1250n), bins);
  assert.equal(result.columns.length, 120);
  assert.equal(result.columns[0]!.bin.start, 50n);
  assert.equal(result.columns[119]!.bin.start, 1240n);
  assert.equal(result.rows[0]!.profile.volume, prints.slice(5).reduce((sum, item) => addExact(sum, item.size), '0'));
  assert.equal(result.rows[0]!.profile.count, 120);
});

test('rewind and exact interval ends never include prints outside the observed prefix', () => {
  const prints = [print(0n, '5', '1', 'buy'), print(9n, '5', '2', 'sell'), print(10n, '5', '4', 'buy'), print(15n, '5', '8', 'unknown')];
  // Deliberately overlapping raw lists ensure both the time-bin and observed-prefix bounds hold.
  const bins = [bin(0n, prints), bin(10n, prints, false)];
  const source = { ...series(prints, '1', 15n), start: 1n };
  const result = buildFootprint(source, bins);
  assert.equal(result.rows[0]!.profile.volume, '6');
  assert.equal(result.columns[0]!.cells[0]!.sell, '2');
  assert.equal(result.columns[1]!.cells[0]!.buy, '4');
  assert.equal(result.rows[0]!.profile.unknown, '0');
  const rewound = buildFootprint({ ...source, end: 10n }, [bins[0]!]);
  assert.equal(rewound.rows[0]!.profile.volume, '2');
  assert.equal(result.rows[0]!.profile.volume, '6');
});

test('empty observations have no fabricated price ladder or POC', () => {
  const result = buildFootprint(series([]), [bin(0n, []), bin(10n, [], false)]);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.pocRows, []);
  assert.deepEqual(result.columns.map(column => column.pocRows), [[], []]);
  assert.equal(result.columns[1]!.bin.closed, false);
});

test('missing tick metadata uses observed decimal precision without losing edge values', () => {
  const prints = [print(1n, '0.000001', '1', 'buy'), print(2n, '0.000002', '2', 'sell')];
  const result = buildFootprint(series(prints, null), [bin(0n, prints)], { group: 1 });
  assert.equal(result.tick, '0.000001');
  assert.deepEqual(result.rows.map(row => row.low), ['0.000002', '0.000001']);
  assert.equal(result.rows.reduce((sum, row) => addExact(sum, row.profile.volume), '0'), '3');
});

test('display ratios remain finite for exact quantities larger and smaller than Number can hold', () => {
  assert.equal(footprintFraction('1e400', '2e400'), 0.5);
  assert.equal(footprintFraction('1e-400', '4e-400'), 0.25);
  assert.equal(footprintFraction('0', '0'), 0);
  assert.equal(footprintFraction('5', '2'), 1);
});
