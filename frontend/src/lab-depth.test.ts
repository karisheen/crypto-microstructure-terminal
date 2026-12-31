import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DepthMap } from './lab/DepthMap.tsx';
import { depthColumnWindow, depthGeometry, depthMapModel, depthPriceLabel, depthPricePosition, depthRebound, depthScope, depthSelectionBin, depthStackInspection, makeDepthProjection, moveDepthSelection, priorDepthSample } from './lab/depth-model.ts';
import type { Bin, Depth, Series } from './lab/model';

const second = 1_000_000_000n;
function book(t: number, size: string, overrides: Partial<Depth> = {}): Depth {
  return { t: BigInt(t) * second, observed: BigInt(t) * second, segment: 'BTC:base:v1', bids: [['100', size]], asks: [['101', '5']], ref: `block-${t}`, ...overrides };
}
function series(books: readonly Depth[], overrides: Partial<Series> = {}): Series {
  return { key: 'fixture', symbol: 'BTC', quote: 'USD', source: 'authored observed book', basis: 'utc', start: 0n, end: 40n * second,
    prints: [], books, warnings: [], step: null, ...overrides };
}
function bin(start: number, end: number, segment: string | null = 'BTC:base:v1'): Bin {
  return { start: BigInt(start) * second, end: BigInt(end) * second, closed: true, prints: [], buy: '0', sell: '0', unknown: '0', volume: '0', delta: '0', cvd: null,
    cvdStart: null, cvdReason: 'empty_bin', finalTime: null, finalVwap: null, finalVolume: null, nextFromFinal: null,
    vwap: null, multiple: null, response: null, after: null, burst: false, stalled: false, fading: false, segment };
}

const observed = [book(1, '10'), book(11, '4'), book(21, '8'), book(31, '7')];

test('column windows include partial edges and one overscan column without changing the scroll extent', () => {
  const window = (scrollLeft: number, width = 454) => depthColumnWindow(48, 94, 120, { scrollLeft, width });
  assert.deepEqual(window(0), { start: 0, end: 4 });
  assert.deepEqual(window(0.25), { start: 0, end: 5 });
  assert.deepEqual(window(120), { start: 0, end: 5 });
  assert.deepEqual(window(240), { start: 1, end: 6 });
  assert.deepEqual(window(5399), { start: 43, end: 48 });
  assert.deepEqual(window(1e6), { start: 44, end: 48 });
  assert.deepEqual(window(-100), window(0));
  assert.deepEqual(window(240, 694), { start: 1, end: 8 });
  assert.deepEqual(window(240, 94), { start: 0, end: 0 });
  assert.deepEqual(depthColumnWindow(0, 94, 120, { width: 454, scrollLeft: 0 }), { start: 0, end: 0 });
  assert.deepEqual(depthColumnWindow(2, 94, 120, { width: 900, scrollLeft: 100 }), { start: 0, end: 2 });
  assert.deepEqual(depthColumnWindow(48, 94, 120, null), { start: 0, end: 48 });
});

test('inspector stacks before a split hides a complete column, and an unsticky axis scrolls past tiny plots', () => {
  assert.equal(depthStackInspection(469, 94), true);
  assert.equal(depthStackInspection(469, 182.5), true);
  assert.equal(depthStackInspection(600, 182.5), false);
  assert.equal(depthStackInspection(600, 94), false);
  assert.deepEqual(depthColumnWindow(48, 182.5, 120, { width: 110, scrollLeft: 0, stickyAxis: false }), { start: 0, end: 0 });
  assert.deepEqual(depthColumnWindow(48, 182.5, 120, { width: 110, scrollLeft: 120, stickyAxis: false }), { start: 0, end: 2 });
  assert.deepEqual(depthColumnWindow(48, 182.5, 120, { width: 110, scrollLeft: 300, stickyAxis: false }), { start: 0, end: 3 });
});

test('standalone static depth retains every dense sample, zero hit target and exact axis label', () => {
  const levels: [string, string][] = Array.from({ length: 128 }, (_, index) => [`${100 + index}.00000001`, '0']);
  const input = series(Array.from({ length: 48 }, (_, index) => book(index, '0', { bids: levels, asks: levels })),
    { step: '1', basis: 'mono', end: 48n * second });
  const selected = bin(40, 50);
  const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [selected], selected, onSelect: () => {} }));
  assert.equal([...markup.matchAll(/data-sample="/g)].length, 48);
  assert.equal([...markup.matchAll(/class="lab-depth__cell /g)].length, 48 * 128 * 2);
  assert.equal([...markup.matchAll(/lab-depth__cell--zero/g)].length, 48 * 128 * 2);
  assert.match(markup, /data-sample="0"/);
  assert.match(markup, /data-sample="47"/);
  assert.match(markup, />227\.00000001<\/text>/);
  assert.match(markup, /<tspan x="8">Bin lower edge<\/tspan><tspan x="8" dy="11">\(USD\)<\/tspan>/);
  assert.match(markup, /price bin \[100\.00000001, 101\.00000001\) USD · size 0 base units \(measured zero\)/);
});

test('four sparse snapshots remain four discrete samples without interpolating intervening depth', () => {
  const input = series(observed);
  const model = depthMapModel(input);
  assert.deepEqual(model.samples.map(sample => sample.book.ref), ['block-1', 'block-11', 'block-21', 'block-31']);
  assert.equal(priorDepthSample(model, input, bin(5, 10)), 0);
  assert.equal(priorDepthSample(model, input, bin(10, 20)), 1);
  assert.equal(priorDepthSample(model, input, bin(20, 30)), 2);
});

test('prefix and bucket cutoffs exclude future observations, including late-delivered evidence', () => {
  const input = series([...observed, book(5, '999', { observed: 39n * second })], { end: 21n * second });
  const model = depthMapModel(input);
  assert.deepEqual(model.samples.map(sample => sample.book.ref), ['block-1', 'block-11']);
  assert.equal(priorDepthSample(model, input, bin(0, 1)), -1);
  assert.equal(priorDepthSample(model, input, bin(0, 11)), 0);
  assert.equal(priorDepthSample(model, input, bin(20, 30)), 1);
  const rewind = series(observed, { end: 10n * second });
  assert.deepEqual(depthMapModel(rewind).samples.map(sample => sample.book.ref), ['block-1']);
});

test('selection outside coverage does not borrow depth; flow and depth segment identities are independent', () => {
  const input = series(observed, { start: 10n * second, end: 30n * second });
  const model = depthMapModel(input);
  assert.equal(priorDepthSample(model, input, bin(0, 10)), -1);
  assert.equal(priorDepthSample(model, input, bin(30, 40)), -1);
  assert.equal(priorDepthSample(model, input, bin(20, 30, 'print-scope-not-depth-run')), 1);
  assert.equal(priorDepthSample(model, input, bin(10, 20, null)), 0);
});

test('depth projection keeps its owner but recomputes rewinds and changed endpoints', () => {
  const input = series([book(1, '10'), book(11, '4'), book(21, '8')], { end: 20n * second });
  const resolve = makeDepthProjection(input);
  const owned = resolve(input);
  assert.strictEqual(resolve(input), owned);
  assert.deepEqual(owned.samples.map(sample => sample.book.ref), ['block-1', 'block-11']);

  const rewind = { ...input, end: 10n * second };
  const earlier = resolve(rewind);
  assert.notStrictEqual(earlier, owned);
  assert.deepEqual(earlier.samples.map(sample => sample.book.ref), ['block-1']);
  assert.notStrictEqual(resolve(rewind), earlier);

  const extended = resolve({ ...input, end: 30n * second });
  assert.notStrictEqual(extended, owned);
  assert.deepEqual(extended.samples.map(sample => sample.book.ref), ['block-1', 'block-11', 'block-21']);

  const changedSuffix = { ...input, books: [...input.books.slice(0, 2), book(21, '999', { bids: [['500', '999']] })] };
  const samePrefix = resolve(changedSuffix);
  assert.notStrictEqual(samePrefix, owned);
  assert.deepEqual(samePrefix.samples.map(sample => [sample.book.ref, sample.bid]), [['block-1', '10'], ['block-11', '4']]);
  const laterSuffix = resolve({ ...changedSuffix, end: 30n * second });
  assert.deepEqual(laterSuffix.samples.map(sample => [sample.book.ref, sample.bid]), [
    ['block-1', '10'], ['block-11', '4'], ['block-21', '999'],
  ]);
  assert.equal(laterSuffix.samples[2]?.rows.find(row => row.side === 'bid')?.price, '500');
  assert.deepEqual(resolve(input).samples.map(sample => [sample.book.ref, sample.bid]), [['block-1', '10'], ['block-11', '4']]);
});

test('depth projection never shares a same-key lookalike, held book, or another scope', () => {
  const input = series([book(1, '2', { observed: 9n * second }), book(11, '4')], { start: 10n * second, end: 20n * second });
  const resolve = makeDepthProjection(input);
  const owned = resolve(input);
  assert.deepEqual(owned.samples.map(sample => [sample.book.ref, sample.bid]), [['block-11', '4']]);

  const changed = series([book(1, '3', { observed: 9n * second, bids: [['99', '3']] }),
    book(11, '17', { bids: [['98', '17']] })], { start: 10n * second, end: 20n * second });
  assert.equal(changed.key, input.key);
  assert.equal(changed.books.length, input.books.length);
  const other = resolve(changed);
  assert.notStrictEqual(other, owned);
  assert.deepEqual(other.samples.map(sample => [sample.book.ref, sample.bid, sample.rows.find(row => row.side === 'bid')?.price]),
    [['block-11', '17', '98']]);

  const held = series(input.books, { end: 10n * second });
  assert.deepEqual(resolve(held).samples.map(sample => [sample.book.t, sample.book.observed, sample.bid]),
    [[1n * second, 9n * second, '2']]);
  const otherScope = series(input.books, { start: 10n * second, end: 20n * second, key: 'unrelated' });
  assert.notStrictEqual(resolve(otherScope), owned);
  assert.deepEqual(resolve(otherScope).samples.map(sample => [sample.book.ref, sample.bid]), [['block-11', '4']]);

  const independentOwner = makeDepthProjection(changed);
  assert.strictEqual(independentOwner(changed), independentOwner(changed));
  assert.notStrictEqual(independentOwner(changed), other);
  assert.deepEqual(resolve(input).samples.map(sample => [sample.book.ref, sample.bid]), [['block-11', '4']]);
});

test('repeated sample navigation remains bounded and reversible', () => {
  let selected = 0;
  for (let repeat = 0; repeat < 20; repeat++) selected = moveDepthSelection(selected, 4, 'ArrowRight');
  assert.equal(selected, 3);
  selected = moveDepthSelection(selected, 4, 'ArrowLeft');
  assert.equal(selected, 2);
  assert.equal(moveDepthSelection(selected, 4, 'Home'), 0);
  assert.equal(moveDepthSelection(selected, 4, 'End'), 3);
  for (let repeat = 0; repeat < 20; repeat++) selected = moveDepthSelection(selected, 4, 'ArrowUp');
  assert.equal(selected, 0);
  assert.equal(moveDepthSelection(-1, 0, 'ArrowRight'), -1);
});

test('same-price rebound uses only three consecutive comparable observations and exact quantities', () => {
  const model = depthMapModel(series(observed));
  const row = model.samples[2].rows.find(level => level.side === 'bid')!;
  const evidence = depthRebound(model, 2, row)!;
  assert.deepEqual(evidence.sizes, ['10', '4', '8']);
  assert.deepEqual(evidence.books.map(item => item.ref), ['block-1', 'block-11', 'block-21']);
  assert.equal(depthRebound(model, 1, row), null);
  assert.equal(depthRebound(model, 3, row), null);
  const exact = depthMapModel(series([book(1, '9007199254740993.00000002'), book(2, '9007199254740993.00000001'), book(3, '9007199254740993.00000003')]));
  assert.notEqual(depthRebound(exact, 2, exact.samples[2].rows.find(level => level.side === 'bid')!), null);
});

test('missing prices, missing sides, segment changes and clock regressions cannot establish rebound', () => {
  for (const middle of [book(11, '4', { bids: [] }), book(11, '4', { bids: [['99', '4']] }), book(11, '4', { segment: 'BTC:quote:v2' }), book(11, '4', { observed: 22n * second })]) {
    const model = depthMapModel(series([observed[0], middle, observed[2]]));
    assert.equal(depthRebound(model, 2, model.samples[2].rows.find(level => level.side === 'bid')!), null);
  }
  const oneSided = depthMapModel(series([book(1, '10', { asks: [] })])).samples[0];
  assert.equal(oneSided.bid, '10');
  assert.equal(oneSided.ask, null);
  assert.equal(oneSided.imbalance, null);
});

test('only explicit zero participates in rebound; missing rows never become zero', () => {
  const input = series([book(1, '10'), book(2, '0'), book(3, '7')]);
  const model = depthMapModel(input);
  assert.deepEqual(depthRebound(model, 2, model.samples[2].rows.find(level => level.side === 'bid')!)?.sizes, ['10', '0', '7']);
  assert.equal(model.samples[1].bid, '0');
  assert.equal(model.samples[1].imbalance, -1);
});

test('repeated deliveries and equal-clock observations cannot manufacture a three-sample pattern', () => {
  const input = series([observed[0], observed[0], observed[1], observed[1]]);
  const model = depthMapModel(input);
  assert.equal(model.samples.length, 2);
  assert.equal(depthRebound(model, 1, model.samples[1].rows[0]), null);
  const tied = depthMapModel(series([book(1, '10'), book(1, '4', { ref: 'other' }), book(2, '8')]));
  assert.equal(depthRebound(tied, 2, tied.samples[2].rows.find(level => level.side === 'bid')!), null);
});

test('observed sample totals are exact and normalized only when both sides are known', () => {
  const input = series([book(1, '0.1', { bids: [['100', '0.1'], ['99', '0.2']], asks: [['101', '0.1']] })]);
  const sample = depthMapModel(input).samples[0];
  assert.equal(sample.bid, '0.3');
  assert.equal(sample.ask, '0.1');
  assert.equal(sample.imbalance, 0.5);
  assert.equal(depthMapModel(series([book(1, '0', { asks: [['101', '0']] })])).samples[0].imbalance, null);
});

test('absolute price projection preserves large nearby prices and numeric scale', () => {
  assert.equal(depthPricePosition('9007199254740993.00000002', '9007199254740993.00000001', '9007199254740993.00000003'), 0.5);
  assert.equal(depthPricePosition('102', '100', '110'), 0.8);
  assert.equal(depthPricePosition('110', '100', '110'), 0);
  assert.equal(depthPricePosition('100', '100', '110'), 1);
});

test('row and sample limits expose omission without inventing aggregate rows', () => {
  const bids: [string, string][] = Array.from({ length: 100 }, (_, index) => [String(200 - index), '1']);
  const input = series(Array.from({ length: 60 }, (_, index) => book(index, '1', { bids })), { end: 60n * second });
  const model = depthMapModel(input);
  assert.equal(model.omitted, 12);
  assert.equal(model.samples[0].book.t, 12n * second);
  assert.equal(model.samples.length, 48);
  assert.equal(model.samples[0].rows.length, 97);
  assert.equal(model.samples[0].omitted, 4);
  assert.equal(model.samples[0].bid, '100');
  assert.equal(priorDepthSample(model, input, bin(0, 10)), -1);
});

test('ascending native grids retain nonzero asks beyond the old drawing cap', () => {
  const bids: [string, string][] = Array.from({ length: 128 }, (_, index) => [String(100 + index), index === 50 ? '3' : '0']);
  const asks: [string, string][] = bids.map(([price], index) => [price, index === 127 ? '9' : '0']);
  const input = series([book(1, '0', { bids, asks, grid: { low: '100', high: '228', bestBid: '150', bestAsk: '227', partial: false } })], { step: '1', basis: 'mono' });
  const model = depthMapModel(input), sample = model.samples[0]!;
  assert.equal(sample.rows.length, 256);
  assert.equal(sample.omitted, 0);
  assert.equal(sample.bid, '3');
  assert.equal(sample.ask, '9');
  assert.equal(sample.imbalance, -0.5);
  assert.equal(depthGeometry(model).cells[0]!.find(cell => cell.row.side === 'ask' && cell.row.price === '227')?.fraction, 1);
});

test('offscreen native sizes remain in exact totals while drawing and history stay bounded', () => {
  const bids: [string, string][] = Array.from({ length: 144 }, (_, index) => [String(100 + index), index === 0 ? '0.1' : index === 143 ? '0.2' : '0']);
  const asks: [string, string][] = bids.map(([price], index) => [price, index === 143 ? '0.9' : '0']);
  const input = series(Array.from({ length: 60 }, (_, index) => book(index, '0', { bids, asks,
    grid: { low: '100', high: '244', bestBid: '100', bestAsk: '243', partial: false } })), { step: '1', basis: 'mono', end: 60n * second });
  const model = depthMapModel(input), sample = model.samples[47]!;
  assert.equal(model.samples.length, 48);
  assert.equal(model.omitted, 12);
  assert.ok(model.samples.every(item => item.rows.length === 256 && item.omitted === 32));
  assert.equal(sample.bid, '0.3');
  assert.equal(sample.ask, '0.9');
  assert.equal(sample.imbalance, -0.5);
  assert.equal(sample.rows.find(row => row.price === '243'), undefined);
  assert.equal(sample.rows.find(row => row.side === 'ask')?.size, '0');
  const selected = bin(50, 60);
  const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [selected], selected, onSelect: () => assert.fail('render must not select') }));
  assert.match(markup, /32 omitted/);
  assert.match(markup, /32 observed rows omitted from drawing; included in totals/);
  assert.match(markup, /Observed ask <b class="lab-depth__ask">0\.9/);
  assert.match(markup, /Grid imbalance <b>-50\.0000%/);
});

test('changed units and price grouping fence local selections instead of retaining old scope', () => {
  const input = series(observed);
  for (const changed of [{ quote: 'USDT' }, { symbol: 'ETH' }, { step: '0.1' }, { key: 'new-owner' }, { source: 'different-feed' }]) {
    assert.notEqual(depthScope({ ...input, ...changed }), depthScope(input));
  }
  assert.equal(depthScope({ ...input, end: 30n * second }), depthScope(input));
});

test('native depth is a same-bin change, while Reservoir retains exact same-price evidence', () => {
  const bins = [bin(0, 10), bin(10, 20), bin(20, 30)];
  const native = series(observed.slice(0, 3), { step: '10', basis: 'mono' });
  const render = (input: Series) => renderToStaticMarkup(createElement(DepthMap, {
    series: input, bins, selected: bins[2]!, onSelect: () => assert.fail('render must not select'),
  }));
  const grouped = render(native);
  assert.match(grouped, /Observed same-bin decrease/);
  assert.match(grouped, /\[100, 110\) USD/);
  assert.doesNotMatch(grouped, /same-price/);
  const exact = render(series(observed.slice(0, 3)));
  assert.match(exact, /Observed same-price decrease/);
  assert.doesNotMatch(exact, /same-bin/);
  assert.equal(depthPriceLabel(native, '9007199254740993.00000001'), '[9007199254740993.00000001, 9007199254741003.00000001)');
});

test('price-only inspection of a prior book retains the selected shared interval', () => {
  const selected = bin(10, 20), linked = bin(0, 10);
  const input = series([book(1, '10')]);
  assert.equal(priorDepthSample(depthMapModel(input), input, selected), 0);
  assert.equal(depthSelectionBin(selected, linked, true), selected);
  assert.equal(depthSelectionBin(selected, undefined, true), selected);
  assert.equal(depthSelectionBin(selected, linked, false), linked);
  assert.equal(depthSelectionBin(selected, undefined, false), null);
});

test('same-price bid and ask hits are separate even for zero, and dense rows do not overlap', () => {
  const levels: [string, string][] = Array.from({ length: 96 }, (_, index) => [String(64900 + index), index === 0 ? '0' : '2']);
  const model = depthMapModel(series([book(1, '0', { bids: levels, asks: levels })]));
  const cells = depthGeometry(model).cells[0]!;
  const bid = cells.find(cell => cell.row.side === 'bid' && cell.row.price === '64900')!;
  const ask = cells.find(cell => cell.row.side === 'ask' && cell.row.price === '64900')!;
  assert.equal(bid.fraction, 0);
  assert.ok(bid.width > 0 && bid.height > 0);
  assert.ok(bid.x + bid.width < ask.x);
  for (const side of ['bid', 'ask']) {
    const sameSide = cells.filter(cell => cell.row.side === side).sort((a, b) => a.y - b.y);
    for (let index = 1; index < sameSide.length; index++) {
      assert.ok(sameSide[index - 1]!.y + sameSide[index - 1]!.height <= sameSide[index]!.y);
    }
  }
});

test('zero is visible as measured while absent sides stay unknown', () => {
  const input = series([book(1, '0', { asks: [] })]);
  const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [bin(0, 10)], selected: bin(0, 10), onSelect: () => {} }));
  assert.match(markup, /lab-depth__cell--zero/);
  assert.match(markup, /measured zero/);
  assert.match(markup, /Observed ask <b class="lab-depth__ask">unknown/);
  assert.doesNotMatch(markup, /lab-depth__cell lab-depth__cell--ask/);
  assert.doesNotMatch(markup, /Next rebound/);
});

test('exact tick labels and block readout stay legible with technical provenance collapsed', () => {
  const ref = JSON.stringify(['reservoir-source-key', '1000', '1224176986']);
  const input = series([book(1, '2.50000001', { bids: [['64922.00000001', '2.50000001']], asks: [], ref })]);
  const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [bin(0, 10)], selected: bin(0, 10), onSelect: () => {} }));
  assert.match(markup, />64922\.00000001<\/text>/);
  assert.doesNotMatch(markup, /64\.9K|preserveAspectRatio="none"/);
  const inspection = markup.slice(markup.indexOf('aria-label="Selected depth evidence"'));
  const face = inspection.slice(0, inspection.indexOf('<details'));
  assert.match(face, /block 1224176986/);
  assert.match(face, /resting size <b>2\.50000001/);
  assert.doesNotMatch(face, /reservoir-source-key|BTC:base:v1|t=1000000000/);
  assert.match(inspection, /<details class="lab-depth__technical">/);
  assert.match(inspection, /t=1000000000 ns/);
  assert.match(inspection, /observed=1000000000 ns/);
  assert.match(inspection, /Exact reference/);
});

test('rebound discovery is offered only for actual qualifying rows in the observed prefix', () => {
  const bins = [bin(0, 10), bin(10, 20), bin(20, 30)];
  const render = (input: Series) => renderToStaticMarkup(createElement(DepthMap, {
    series: input, bins, selected: bins[0]!, onSelect: () => {},
  }));
  const actual = render(series(observed.slice(0, 3)));
  assert.match(actual, />Next rebound<\/button>/);
  assert.match(actual, /lab-depth__cell--rebound/);
  const missing = render(series([book(1, '10'), book(11, '0', { bids: [] }), book(21, '8')]));
  assert.doesNotMatch(missing, />Next rebound<\/button>|lab-depth__cell--rebound/);
  const future = render(series(observed, { end: 20n * second }));
  assert.doesNotMatch(future, />Next rebound<\/button>|lab-depth__cell--rebound/);
});

test('held native books show receipt age first, sample lag separately, and clipped exact cutoff evidence', () => {
  const input = series([book(10, '1', { observed: 6n * second })], { basis: 'mono', step: '1', end: 10_100_000_000n });
  const selected = bin(10, 20);
  const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [selected], selected, onSelect: () => {} }));
  assert.match(markup, /Book receipt age <b>4\.100s<\/b> · at selected interval cutoff/);
  assert.match(markup, /Sample lag <b>0\.100s<\/b> · at selected interval cutoff/);
  assert.ok(markup.indexOf('Book receipt age') < markup.indexOf('Sample lag'));
  const inspection = markup.slice(markup.indexOf('aria-label="Selected depth evidence"'));
  const face = inspection.slice(0, inspection.indexOf('<details'));
  assert.ok(face.indexOf('Sample lag') < face.indexOf('Grid imbalance'));
  assert.match(face, /Prior observation only; intervening depth unknown/);
  assert.doesNotMatch(face, /Size: base units|Exact midpoint ±1 bp|Three consecutive observed samples only/);
  assert.match(inspection, /Ages are measured to the exclusive selected cutoff/);
  assert.match(inspection, /Size: base units/);
  assert.match(inspection, /Exact midpoint ±1 bp/);
  assert.match(markup, /Exclusive cutoff 10100000000 ns/);
  assert.match(markup, /book receipt age 4100000000 ns · sample lag 100000000 ns/);
  const historical = renderToStaticMarkup(createElement(DepthMap, { series: series([book(6, '1')], { end: input.end }), bins: [selected], selected, onSelect: () => {} }));
  assert.match(historical, /Snapshot age <b>4\.100s<\/b> · at selected interval cutoff · source UTC, not receipt/);
  assert.doesNotMatch(historical, /Book receipt age|Sample lag/);
});

test('identical native touches produce three disclosed grid ratios without changing exact band evidence', () => {
  for (const [low, expected, outside] of [[88, 0, null], [75, 1, 'Ask'], [100, -1, 'Bid']] as const) {
    const bids: [string, string][] = Array.from({ length: 24 }, (_, index) => [String(low + index), low + index === 98 ? '1' : '0']);
    const asks: [string, string][] = bids.map(([price]) => [price, price === '100' ? '1' : '0']);
    const input = series([book(1, '0', { bids, asks, grid: { low: String(low), high: String(low + 24), bestBid: '98', bestAsk: '100', partial: false },
      band: { bid_base: '0.3', ask_base: '0.1' } })], { basis: 'mono', step: '1' });
    const sample = depthMapModel(input).samples[0]!;
    assert.equal(sample.imbalance, expected);
    assert.equal(sample.band.value, 0.5);
    const selected = bin(0, 10);
    const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [selected], selected, onSelect: () => {} }));
    assert.ok(markup.includes(`[${low}, ${low + 24}) USD`));
    assert.match(markup, /±1 bp imbalance <b>\+50\.0000%/);
    if (outside) assert.match(markup, new RegExp(`${outside} touch \\d+ · outside grid`));
    else assert.doesNotMatch(markup, /touch \d+ · outside grid/);
    assert.match(markup, expected === 0 ? /Grid imbalance <b>0\.0000%/ : expected > 0 ? /Grid imbalance <b>\+100\.0000%/ : /Grid imbalance <b>-100\.0000%/);
  }
});

test('partial and missing interior cells withhold grid ratios without discarding exact admitted totals or native bands', () => {
  const full = book(1, '2', { bids: [['98', '2'], ['99', '0'], ['100', '0']], asks: [['98', '0'], ['99', '0'], ['100', '1']],
    grid: { low: '98', high: '101', bestBid: '98', bestAsk: '100', partial: false }, band: { bid_base: '1', ask_base: '1' } });
  const selected = bin(0, 10);
  const render = (input: Series) => renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [selected], selected, onSelect: () => {} }));
  for (const incomplete of [{ ...full, grid: { ...full.grid!, partial: true } }, { ...full, bids: [['98', '2'], ['100', '0']] as [string, string][] }]) {
    const input = series([incomplete], { basis: 'mono', step: '1' });
    const sample = depthMapModel(input).samples[0]!;
    assert.equal(sample.bid, '2');
    assert.equal(sample.ask, '1');
    assert.equal(sample.imbalance, null);
    assert.equal(sample.imbalanceReason, 'incomplete grid cells');
    assert.equal(sample.band.value, 0);
    const markup = render(input);
    assert.match(markup, /Grid imbalance <b>Unavailable<\/b>/);
    assert.match(markup, /±1 bp imbalance <b>0\.0000%<\/b>/);
    assert.match(markup, /Observed bid <b class="lab-depth__bid">2<\/b>/);
    assert.match(markup, /Observed ask <b class="lab-depth__ask">1<\/b>/);
  }
  for (const [band, reason] of [['uncovered', 'observed edges'], ['work_limit', 'quota'], [null, 'unavailable'],
    [{ bid_base: '0', ask_base: '0' }, 'zero total']] as const) {
    const input = series([{ ...full, band }], { basis: 'mono', step: '1' });
    const sample = depthMapModel(input).samples[0]!;
    assert.equal(sample.band.value, null);
    assert.ok(sample.band.reason!.includes(reason));
    assert.notEqual(sample.imbalance, null);
    const markup = render(input);
    assert.match(markup, /Grid imbalance <b>\+33\.3333%<\/b>/);
    assert.match(markup, /±1 bp imbalance <b>Unavailable<\/b>/);
  }
  const zero = depthMapModel(series([{ ...full, bids: full.bids.map(([price]) => [price, '0'] as const),
    asks: full.asks.map(([price]) => [price, '0'] as const) }], { basis: 'mono', step: '1' })).samples[0]!;
  assert.equal(zero.bid, '0');
  assert.equal(zero.ask, '0');
  assert.equal(zero.imbalance, null);
  assert.equal(zero.imbalanceReason, 'zero total size');
});

test('exact Reservoir one-bp bands include both endpoints and exclude farther rows with exact sums', () => {
  const exact = book(1, '0', { bids: [['99.999', '0.1'], ['99.99', '0.2'], ['99.98', '100']],
    asks: [['100.001', '0.1'], ['100.01', '0.1'], ['100.02', '100']] });
  const input = series([exact], { key: '["reservoir","fixture","BTC","USD"]' });
  const sample = depthMapModel(input).samples[0]!;
  assert.deepEqual(sample.band, { value: 0.2, reason: null, bid: '0.3', ask: '0.2', low: '99.99', high: '100.01' });
  const uncovered = depthMapModel({ ...input, books: [{ ...exact, asks: [['100.001', '0.1']] }] }).samples[0]!;
  assert.equal(uncovered.band.value, null);
  assert.match(uncovered.band.reason!, /edges/);
  const zero = depthMapModel({ ...input, books: [{ ...exact, bids: exact.bids.map(([price]) => [price, '0'] as const),
    asks: exact.asks.map(([price]) => [price, '0'] as const) }] }).samples[0]!;
  assert.equal(zero.band.value, null);
  assert.equal(zero.band.reason, 'zero total size');
  assert.equal(depthMapModel(series([exact])).samples[0]!.band.value, null);
});

test('near-balanced economic ratios retain sign and precision below pixel resolution', () => {
  for (const sign of [1, -1]) {
    const input = series([book(1, sign > 0 ? '1.00000000000000000001' : '1', {
      asks: [['101', sign > 0 ? '1' : '1.00000000000000000001']] })]);
    const sample = depthMapModel(input).samples[0]!;
    assert.ok(sample.imbalance! * sign > 0);
    assert.ok(Math.abs(sample.imbalance! - sign * 5e-21) < 1e-35);
    const selected = bin(0, 10);
    const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [selected], selected, onSelect: () => {} }));
    assert.ok(markup.includes(`Top-20 imbalance <b>${sign > 0 ? '+' : '-'}&lt;0.0001%`));
  }
});

test('rendered Top-20, grid and covered band ratios use exact signed display boundaries', () => {
  const selected = bin(0, 10);
  const cases = [
    ['1.000001', '0.999999', '0.0001%'],
    ['1.0000009', '0.9999991', '&lt;0.0001%'],
    ['1.00000000000000000001', '1', '&lt;0.0001%'],
    ['999999999999999999999999999999', '1', '≈100.0000%'],
    ['1', '0', '100.0000%'],
  ] as const;
  for (const [larger, smaller, magnitude] of cases) for (const sign of ['+', '-'] as const) {
    const bid = sign === '+' ? larger : smaller;
    const ask = sign === '+' ? smaller : larger;
    const expected = `${sign}${magnitude}`;
    const historical = series([book(1, bid, { bids: [['99.99', bid]], asks: [['100.01', ask]] })],
      { key: '["reservoir","fixture","BTC","USD"]' });
    const native = series([book(1, bid, {
      bids: [['99', bid], ['100', '0']], asks: [['99', '0'], ['100', ask]],
      grid: { low: '99', high: '101', bestBid: '99.99', bestAsk: '100.01', partial: false },
      band: { bid_base: bid, ask_base: ask },
    })], { basis: 'mono', step: '1' });
    for (const [input, label] of [[historical, 'Top-20'], [native, 'Grid']] as const) {
      const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [selected], selected, onSelect: () => {} }));
      assert.ok(markup.includes(`${label} imbalance <b>${expected}</b>`), `${label}: ${bid} / ${ask}`);
      assert.ok(markup.includes(`±1 bp imbalance <b>${expected}</b>`), `${label} band: ${bid} / ${ask}`);
    }
  }
});

test('rendered depth ratios distinguish balance, measured zero totals and absent sides', () => {
  const selected = bin(0, 10);
  for (const [bid, ask, expected] of [
    ['1', '1', '0.0000%'], ['0', '0', 'Unavailable'], ['1', null, 'Unavailable'], [null, '1', 'Unavailable'],
  ] as const) {
    const bids: Depth['bids'] = bid === null ? [] : [['99.99', bid]];
    const asks: Depth['asks'] = ask === null ? [] : [['100.01', ask]];
    const historical = series([book(1, '0', { bids, asks })], { key: '["reservoir","fixture","BTC","USD"]' });
    const native = series([book(1, '0', {
      bids: bid === null ? [] : [['99', bid], ['100', '0']],
      asks: ask === null ? [] : [['99', '0'], ['100', ask]],
      grid: { low: '99', high: '101', bestBid: '99.99', bestAsk: '100.01', partial: false },
      band: bid === null || ask === null ? null : { bid_base: bid, ask_base: ask },
    })], { basis: 'mono', step: '1' });
    for (const [input, label] of [[historical, 'Top-20'], [native, 'Grid']] as const) {
      const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [selected], selected, onSelect: () => {} }));
      assert.ok(markup.includes(`${label} imbalance <b>${expected}</b>`));
      assert.ok(markup.includes(`±1 bp imbalance <b>${expected}</b>`));
      if (bid === null) assert.match(markup, /Observed bid <b class="lab-depth__bid">unknown<\/b>/);
      if (ask === null) assert.match(markup, /Observed ask <b class="lab-depth__ask">unknown<\/b>/);
    }
  }
});

test('only withheld boundaries after the selected sample and before the clipped cutoff are disclosed', () => {
  const input = series([book(10, '1', { observed: 6n * second }), book(12, '2')], { basis: 'mono', step: '1', end: 12n * second,
    depthFences: [{ t: 9n * second, reason: 'earlier' }, { t: 10n * second, reason: 'equal-sample' },
      { t: 11n * second, reason: 'intervening-rejection' }, { t: 11_500_000_000n, reason: 'latest-rejection' },
      { t: 12n * second, reason: 'at-cutoff' }, { t: 13n * second, reason: 'future' }] });
  const selected = bin(10, 20);
  const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [selected], selected, onSelect: () => {} }));
  assert.match(markup, /Depth withheld after this sample and before cutoff/);
  assert.match(markup, /intervening-rejection/);
  assert.match(markup, /latest-rejection/);
  const inspection = markup.slice(markup.indexOf('aria-label="Selected depth evidence"'));
  const face = inspection.slice(0, inspection.indexOf('<details'));
  assert.match(face, /Depth withheld · latest \+11\.5s before cutoff/);
  assert.doesNotMatch(face, /intervening-rejection|latest-rejection/);
  assert.doesNotMatch(markup, /earlier|equal-sample|at-cutoff|future|block-12/);
  const rewind = renderToStaticMarkup(createElement(DepthMap, { series: { ...input, end: 11n * second }, bins: [selected], selected, onSelect: () => {} }));
  assert.doesNotMatch(rewind, /intervening-rejection|latest-rejection|Depth withheld/);
});

test('indexed rebound preserves decimal-equivalent prices, sides and measured zeros at dense retained caps', () => {
  const input = series(Array.from({ length: 48 }, (_, index) => book(index, '0', {
    bids: Array.from({ length: 128 }, (_, price) => [index % 2 ? `${100 + price}.00` : `${100 + price}e0`, index === 46 ? '0' : index === 47 ? '3' : '5'] as const),
    asks: Array.from({ length: 128 }, (_, price) => [String(100 + price), '7'] as const),
  })), { step: '1', basis: 'mono', end: 48n * second });
  const model = depthMapModel(input);
  for (const row of model.samples[47]!.rows) {
    const evidence = depthRebound(model, 47, row);
    if (row.side === 'bid') assert.deepEqual(evidence?.sizes, ['5', '0', '3']);
    else assert.equal(evidence, null);
  }
  assert.equal(model.samples[47]!.rows.length, 256);
  const geometry = depthGeometry(model);
  const first = geometry.cells[46]!.find(cell => cell.row.side === 'bid' && cell.row.price === '100e0')!;
  const last = geometry.cells[47]!.find(cell => cell.row.side === 'bid' && cell.row.price === '100.00')!;
  assert.equal(first.y, last.y);
  assert.ok(first.height > 0 && last.height > 0);
});

test('SVG titles contain complete single-string sample, cell, rebound and omission evidence', () => {
  const bids: [string, string][] = Array.from({ length: 100 }, (_, index) => [String(200 - index), '10']);
  const input = series([book(1, '10', { bids }), book(11, '4', { bids: bids.map(([price]) => [price, '4']) }),
    book(21, '8', { bids: bids.map(([price]) => [price, '8']) })]);
  const selected = bin(20, 30);
  const markup = renderToStaticMarkup(createElement(DepthMap, { series: input, bins: [selected], selected, onSelect: () => {} }));
  const titles = [...markup.matchAll(/<title>(.*?)<\/title>/g)].map(match => match[1]!);
  assert.ok(titles.some(title => title.includes('observed sample')));
  assert.ok(titles.some(title => title.includes('bid · price 200 USD · size 8 base units') && title.includes('decrease → rebound: 10 → 4 → 8')));
  assert.ok(titles.includes('Selected three-observation pattern · 4 base units'));
  assert.ok(titles.includes('4 observed rows omitted from this column by the render cap; included in sample totals. Omitted rows are not inferred zero or missing.'));
  assert.ok(titles.every(title => title.length > 0 && !title.includes('undefined') && !title.includes('[object')));
  assert.match(markup, /data-sample="2"/);
  assert.match(markup, /data-row="0"/);
});

test('selected evidence exposes exact price and real references without later diagnostic leakage', () => {
  const input = series(observed);
  const bins = [bin(0, 10), bin(10, 20), bin(20, 30), bin(30, 40)];
  const render = (selected: Bin) => renderToStaticMarkup(createElement(DepthMap, { series: input, bins, selected, onSelect: () => assert.fail('render must not select') }));
  const early = render(bins[0]);
  const selectedEvidence = early.slice(early.indexOf('aria-label="Selected depth evidence"'));
  assert.match(selectedEvidence, /block-1/);
  assert.doesNotMatch(selectedEvidence, /block-11|block-21|block-31/);
  assert.match(selectedEvidence, /100 USD/);
  assert.match(selectedEvidence, /resting size <b>10/);
  assert.match(selectedEvidence, /t=1000000000 ns/);
  const rebound = render(bins[2]);
  assert.match(rebound, /Observed same-price decrease/);
  assert.match(rebound, /10 → 4 → 8/);
});
