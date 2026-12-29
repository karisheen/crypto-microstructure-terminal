import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DepthMap } from './lab/DepthMap.tsx';
import { depthGeometry, depthMapModel, depthPriceLabel, depthPricePosition, depthRebound, depthScope, depthSelectionBin, moveDepthSelection, priorDepthSample } from './lab/depth-model.ts';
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
    vwap: null, multiple: null, response: null, after: null, burst: false, stalled: false, fading: false, segment };
}

const observed = [book(1, '10'), book(11, '4'), book(21, '8'), book(31, '7')];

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
  const input = series([book(1, '0', { bids, asks })], { step: '1', basis: 'mono' });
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
  const input = series(Array.from({ length: 60 }, (_, index) => book(index, '0', { bids, asks })), { step: '1', basis: 'mono', end: 60n * second });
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
  assert.match(markup, /Normalized imbalance <b>-50\.0%/);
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
