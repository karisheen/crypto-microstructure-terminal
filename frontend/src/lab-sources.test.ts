import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Instrument, PlotTrade, Reference, Source, VisualColumn, VisualGrid } from './api.ts';
import type { StudyMarket } from './history/study-model.ts';
import { STUDY_END_MS, STUDY_START_MS, parseStudy, studyAt } from './history/study-model.ts';
import { nativeSeries, studySeries } from './lab/sources.ts';
import { analyze } from './lab/model.ts';
import { traceLevel } from './lab/level-model.ts';
import { explainEvent } from './lab/event-explanation.ts';

// Controlled slices authored for adapter behavior, not native recording receipts.
const origin = 9007199254740993000000000n;
const ns = (offset: number) => (origin + BigInt(offset)).toString();
const instrument: Instrument = {
  instrument_id: 'authored-market', venue: 'authored', api_family: 'perp', native_symbol: 'BTC-PERP',
  base: { asset_id: 'asset:btc', ticker: 'BTC', native_token_id: null },
  quote: { asset_id: 'asset:usd', ticker: 'USD', native_token_id: null }, settlement: null,
  market_type: 'perpetual', tick_size: '0.01', lot_size: '0.001', quantity_unit: 'base',
  status: 'active', data_access: 'public', execution_access: 'none', metadata_version: '1', metadata_status: 'verified',
};
const source: Source = { id: 'authored-source', mode: 'replay', label: 'Authored replay', status: 'paused',
  synthetic: false, recording: false, duration_ns: null, streams: 1, reasons: [] };
function reference(offset: number, patch: Partial<Reference> = {}): Reference {
  return { session_id: 'authored-session', clock_id: 'authored-clock', ingest_ordinal: String(offset), event_index: '0',
    receive_mono_ns: ns(offset), receive_wall_ns: '1800000000000000000', exchange_event_wall_ns: null, ...patch };
}
function column(offset: number, patch: Partial<VisualColumn> = {}): VisualColumn {
  return { id: `column-${offset}`, time_ns: ns(offset), end_ns: ns(offset + 10), segment_id: 'segment-a',
    asof: reference(offset - 1), eligible: true, reasons: [], liquidity_hash: `hash-${offset}`,
    cells: [['0', '2'], [null, '9007199254740993.000000000000000001']], best_bid: null, best_ask: null,
    cvd: null, ofi: null, candle: null, ...patch };
}
function trade(offset: number, patch: Partial<PlotTrade> = {}): PlotTrade {
  return { id: `trade-${offset}`, time_ns: ns(offset), price: '9007199254740993.00000001',
    base_quantity: '0.000000000000000001', taker_side: 'buy', asof: reference(offset), segment_id: 'segment-a',
    is_subscription_history: false, ...patch };
}
function grid(patch: Partial<VisualGrid> = {}): VisualGrid {
  return { version: '1', generation: 'generation-a', grid_id: 'grid-a', instrument_id: instrument.instrument_id,
    clock_id: 'authored-clock', view_id: 'view-a', published_mono_ns: ns(100),
    time_axis: { version: '1', basis: 'receive_mono_highwater', projection: 'piecewise_receive_pair_v1',
      source_identity: source.id, clock_id: 'authored-clock', scope_id: 'scope-a', available_start_ns: ns(0),
      available_end_ns: ns(100), offset_change_threshold_ns: '1000000', segments: [], last_unapplied_pair: null, reasons: [] },
    quantity_unit: instrument.base.asset_id, sampling: 'last_completed_observation_at_boundary_v1',
    price_step: '0.00000001', price_min: '9007199254740993.00000001',
    prices: ['9007199254740993.00000001', '9007199254740993.00000002'], rows: 2,
    bucket_ns: '10', start_ns: ns(0), end_ns: ns(100), now_ns: ns(100), retained_start_ns: ns(0), step_options: [],
    columns: [column(10), column(20)], trades: [trade(11), trade(21)], profile: [], footprints: [],
    reasons: [], truncated: false, complete_window: true, replace: true, next_after: null, ...patch };
}
const adapt = (view: VisualGrid) => nativeSeries(view, instrument, source);

const second = 1_000_000_000;
const flowOffset = Number((10_000_000_000n - origin % 10_000_000_000n) % 10_000_000_000n);
function flowGrid(patch: Partial<VisualGrid> = {}): VisualGrid {
  return grid({
    start_ns: ns(flowOffset), retained_start_ns: ns(flowOffset),
    end_ns: ns(flowOffset + 60 * second), now_ns: ns(flowOffset + 60 * second),
    bucket_ns: String(10 * second), price_step: '1', price_min: '99', prices: ['99', '100'],
    columns: [0, 10, 20, 30, 40, 50].map(t => column(flowOffset + t * second, {
      end_ns: ns(flowOffset + (t + 10) * second), cells: [['1', '0'], ['0', '2']],
    })),
    trades: [1, 11, 21, 31, 41, 42, 43, 51].map(t => trade(flowOffset + t * second, {
      price: '100', base_quantity: '1',
    })),
    ...patch,
  });
}

function market(): StudyMarket {
  return { symbol: 'BTC', quote: 'USDC', candles: [],
    books: [0, 1000, 2000, 3000, 4000].map(offset => [STUDY_START_MS + offset, String(offset),
      [['99.1234567890123456789', '0.000000000000000001', 1]], [['100', '3', 2]]] as const),
    trades: [[STUDY_START_MS + 100, 'buy', '100.000000000000000001', '9007199254740993.000000000000000001'],
      [STUDY_START_MS + 100, 'sell', '101', '0.000000000000000002'],
      [STUDY_START_MS + 200, 'buy', '102', '7']] };
}

test('Reservoir uses the crossed prefix, exact decimals, UTC ns and the exclusive millisecond cursor fence', () => {
  const series = studySeries(studyAt(market(), STUDY_START_MS + 100));
  assert.equal(series.basis, 'utc');
  assert.equal(series.base, 'BTC');
  assert.ok(series.prints.every(print => print.asof === undefined));
  assert.match(series.warnings.join(' '), /not receipt, publication or settlement clocks/);
  assert.equal(series.start, BigInt(STUDY_START_MS) * 1_000_000n);
  assert.equal(series.end, BigInt(STUDY_START_MS + 101) * 1_000_000n);
  assert.equal(series.coverageEnd, BigInt(STUDY_END_MS + 1) * 1_000_000n);
  assert.deepEqual(series.prints.map(print => [print.t, print.price, print.size, print.side]), [
    [BigInt(STUDY_START_MS + 100) * 1_000_000n, '100.000000000000000001', '9007199254740993.000000000000000001', 'buy'],
    [BigInt(STUDY_START_MS + 100) * 1_000_000n, '101', '0.000000000000000002', 'sell'],
  ]);
  assert.equal(series.step, null);
  assert.match(series.source, /Hydromancer B\.V\..*Reservoir.*CC BY 4\.0/);
});

test('Reservoir keeps all five real snapshots sparse without filling the cursor or gaps', () => {
  const value = market();
  const first = studySeries(studyAt(value, STUDY_START_MS + 999));
  const all = studySeries(studyAt(value, STUDY_START_MS + 20_000));
  assert.deepEqual(first.books.map(book => book.t), [BigInt(STUDY_START_MS) * 1_000_000n]);
  assert.deepEqual(all.books.map(book => book.t), [0, 1000, 2000, 3000, 4000].map(offset => BigInt(STUDY_START_MS + offset) * 1_000_000n));
  assert.ok(all.books.every(book => book.observed === book.t));
  assert.deepEqual(all.books[0]!.bids, [['99.1234567890123456789', '0.000000000000000001', 1]]);
  assert.deepEqual(all.books[0]!.asks, [['100', '3', 2]]);
  assert.strictEqual(all.books[0]!.bids, value.books[0]![2]);
  assert.strictEqual(all.books[0]!.bids[0], value.books[0]![2][0]);
  assert.strictEqual(all.books[0]!.asks, value.books[0]![3]);
  assert.equal(all.key, first.key);
  assert.deepEqual(studySeries(studyAt(value, STUDY_START_MS + 999)), first);
  assert.deepEqual(studySeries({ ...studyAt(value, STUDY_START_MS + 999), book: null }).books, []);
});

test('Reservoir retains changing BTC 64922 order counts only after each sampled book is admitted', () => {
  const study = parseStudy(readFileSync(new URL('./history/reservoir.json', import.meta.url), 'utf8'));
  const market = study.markets.find(market => market.symbol === 'BTC')!;
  const before = studySeries(studyAt(market, Date.UTC(2026, 10, 17, 4, 9, 0, 4)));
  const after = studySeries(studyAt(market, Date.UTC(2026, 10, 17, 4, 9, 0, 5)));
  const firstBid = before.books.at(-1)!.bids.find(([price]) => price === '64922');
  const secondBid = after.books.at(-1)!.bids.find(([price]) => price === '64922');
  assert.equal(before.books.length, 3);
  assert.equal(before.books.at(-1)!.t, BigInt(Date.UTC(2026, 10, 17, 4, 8, 0, 21)) * 1_000_000n);
  assert.deepEqual(firstBid, ['64922', '2.0026', 5]);
  assert.equal(before.books.some(book => book.t === BigInt(Date.UTC(2026, 10, 17, 4, 9, 0, 5)) * 1_000_000n), false);
  assert.equal(after.books.length, before.books.length + 1);
  assert.deepEqual(secondBid, ['64922', '1.1048', 6]);
  assert.strictEqual(secondBid, market.books.find(([at]) => at === Date.UTC(2026, 10, 17, 4, 9, 0, 5))![2][0]);
});

test('Reservoir future suffix changes cannot affect results, keys or warnings before the cursor', () => {
  const original = market();
  const changed: StudyMarket = { ...original, books: [original.books[0]!,
    [STUDY_START_MS + 5000, 'future-only-block', [['1', '999999', 1]], []]],
  trades: [...original.trades.slice(0, 2), [STUDY_START_MS + 201, 'sell', '9999999', '8888888']] };
  assert.deepEqual(studySeries(studyAt(original, STUDY_START_MS + 100)), studySeries(studyAt(changed, STUDY_START_MS + 100)));
});

test('Reservoir coverage ends at the fixed inclusive study limit even when the retained prefix ends early', () => {
  const value = market();
  const initial = studySeries(studyAt(value, STUDY_START_MS));
  const terminal = studySeries(studyAt(value, STUDY_END_MS));
  const coverageEnd = BigInt(STUDY_END_MS + 1) * 1_000_000n;
  assert.equal(initial.end, BigInt(STUDY_START_MS + 1) * 1_000_000n);
  assert.equal(initial.coverageEnd, coverageEnd);
  assert.deepEqual(initial.prints, []);
  assert.equal(terminal.end, coverageEnd);
  assert.equal(terminal.coverageEnd, coverageEnd);
  assert.deepEqual(terminal.prints.map(print => print.t), value.trades.map(trade => BigInt(trade[0]) * 1_000_000n));
  assert.ok(terminal.prints.at(-1)!.t < coverageEnd - 1_000_000n);

  const withTerminalTrade: StudyMarket = { ...value, trades: [...value.trades, [STUDY_END_MS, 'buy', '103', '1']] };
  const before = studySeries(studyAt(withTerminalTrade, STUDY_END_MS - 1));
  assert.equal(before.coverageEnd, coverageEnd);
  assert.deepEqual(before.prints, terminal.prints);
  const complete = studySeries(studyAt(withTerminalTrade, STUDY_END_MS));
  assert.equal(complete.prints.at(-1)!.t, BigInt(STUDY_END_MS) * 1_000_000n);
  assert.equal(complete.prints.length, terminal.prints.length + 1);
});

test('native lower-edge cells preserve exact base amounts, measured zeros and observation references', () => {
  const series = adapt(grid());
  assert.equal(series.basis, 'mono');
  assert.equal(series.base, 'BTC');
  assert.equal(series.symbol, 'BTC-PERP');
  assert.equal(series.start, origin);
  assert.equal(series.end, origin + 100n);
  assert.equal(series.step, '0.00000001');
  assert.equal(series.books[0]!.t, origin + 10n);
  assert.equal(series.books[0]!.observed, origin + 9n);
  assert.deepEqual(series.books[0]!.bids, [['9007199254740993.00000001', '0']]);
  assert.deepEqual(series.books[0]!.asks, [
    ['9007199254740993.00000001', '2'], ['9007199254740993.00000002', '9007199254740993.000000000000000001'],
  ]);
  assert.ok(series.books.every(book => book.bids.every(row => row.length === 2 && row[2] === undefined)
    && book.asks.every(row => row.length === 2 && row[2] === undefined)));
  assert.equal(series.books[0]!.segment, series.books[1]!.segment);
  assert.deepEqual(series.books[0]!.grid, {
    low: '9007199254740993.00000001', high: '9007199254740993.00000003',
    bestBid: null, bestAsk: null, partial: true,
  });
  assert.equal(series.prints[0]!.size, '0.000000000000000001');
  assert.equal(series.prints[0]!.gridSegment, 'segment-a');
  assert.notEqual(series.prints[0]!.segment, '');
  assert.match(series.warnings.join(' '), /Partial native depth.*unknown, not zero/);
});

function asymmetricDepth(first: VisualColumn['cells'] = [[null, '0'], ['7', null], [null, null]]) {
  return adapt(grid({
    rows: 3, price_min: '99', price_step: '3', prices: ['99', '102', '105'],
    columns: [
      column(10, { cells: first }),
      column(20, { cells: [['0', null], [null, '7'], ['0', '7']] }),
    ],
    trades: ['99.00', '100.25', '102', '104.99', '105', '107', '108'].map((price, index) =>
      trade(11 + index, { price, base_quantity: String(index + 1) })),
  }));
}

test('native exact prints use only the requested side of the containing half-open bin at each endpoint', () => {
  const series = asymmetricDepth();
  const missing = 'bin unavailable', present = 'price bin';
  // Expected [before, after] for each side, independent of the print's aggressor.
  for (const [price, bid, ask] of [
    ['99.00', [missing, present], [present, missing]],
    ['100.25', [missing, present], [present, missing]],
    ['102', [present, missing], [missing, present]],
    ['104.99', [present, missing], [missing, present]],
    ['105', [missing, present], [missing, present]],
    ['107', [missing, present], [missing, present]],
    ['108', [missing, missing], [missing, missing]],
  ] as const) {
    const print = series.prints.find(row => row.price === price)!;
    for (const side of ['bid', 'ask'] as const) {
      const result = traceLevel(series, { kind: 'print', price, t: print.t }, side);
      assert.ok(result);
      assert.deepEqual([result.before?.status, result.after?.status], side === 'bid' ? bid : ask, `${side} at ${price}`);
      assert.deepEqual([result.before?.size, result.after?.size, result.change, result.residual], [null, null, null, null]);
      assert.deepEqual([result.grouped, result.high, result.narrow.prints, result.wider.prints], [false, null, [print], [print]]);
    }
  }
});

function assertMissingBin(observed: string, side: 'bid' | 'ask') {
  const requested = new RegExp(`\\b${side}\\b`, 'i');
  const missing = /\b(?:unavailable|absent|unknown|missing|unobserved|unreported|uncovered|no|not (?:report|observe|cover|available)\w*)\b/i;
  assert.ok(observed.split(/[.!?]\s+/).some(fact =>
    requested.test(fact) && /\bbin\b/i.test(fact) && missing.test(fact)), `Expected missing ${side} bin in: ${observed}`);
}

test('native print explanations distinguish missing side coverage from an observed opposite bin', () => {
  const series = asymmetricDepth();
  const zeros = asymmetricDepth([['0', '0'], ['7', '0'], [null, null]]);
  for (const [price, side, other] of [['100.25', 'bid', 'ask'], ['104.99', 'ask', 'bid']] as const) {
    const print = series.prints.find(row => row.price === price)!;
    const pin = { kind: 'print', price, t: print.t } as const;
    const absent = traceLevel(series, pin, side)!;
    const present = traceLevel(series, pin, other)!;
    const narrow = explainEvent(absent, false, 'BTC');
    const zero = traceLevel(zeros, pin, side)!;
    assert.deepEqual([zero.before?.status, zero.before?.size, zero.change, zero.residual], ['price bin', null, null, null]);
    const known = explainEvent(zero, false, 'BTC').observed;
    assert.match(known, new RegExp(`\\b${side}\\b`, 'i'));
    assert.match(known, /\bbin\b/i);
    assert.notEqual(known, narrow.observed, `measured zero and missing ${side} must read differently`);
    assertMissingBin(narrow.observed, side);
    assertMissingBin(explainEvent(absent, true, 'BTC').observed, side);
    assertMissingBin(explainEvent(present, true, 'BTC').observed, other);
    assert.deepEqual(narrow, explainEvent(traceLevel({ ...series, end: origin + 18n }, pin, side)!, false, 'BTC'));
    assert.doesNotMatch(narrow.observed, /\b(?:best (?:bid|ask)|residual|displayed change)\b/i);
  }
});

test('native book pins retain zero and positive bin quantities without borrowing opposite-side coverage', () => {
  const series = asymmetricDepth();
  const last = series.books[1]!;
  for (const [price, high, side, other, size, volume] of [
    ['99', '102', 'bid', 'ask', '0', '3'],
    ['102', '105', 'ask', 'bid', '7', '7'],
  ] as const) {
    const pin = { kind: 'book', t: last.t, ref: last.ref, price, side } as const;
    assert.equal(traceLevel(series, { ...pin, side: other }, other), null);
    for (const requested of [side, other]) {
      const result = traceLevel(series, pin, requested);
      assert.ok(result);
      assert.deepEqual([result.grouped, result.high, result.wider.volume], [true, high, volume]);
      const [absent, present] = requested === side ? [result.before, result.after] : [result.after, result.before];
      assert.deepEqual([absent?.status, absent?.size, absent?.opposite], ['bin unavailable', null, size]);
      assert.deepEqual([present?.status, present?.size, present?.opposite], ['price bin', size, null]);
      assert.deepEqual([result.change, result.residual], [null, null]);
      assertMissingBin(explainEvent(result, false, 'BTC').observed, requested);
    }
  }
});

test('native trade history is independent of retained depth and receive-label bounds, with exclusive ends', () => {
  const value = grid({ start_ns: ns(0), retained_start_ns: ns(10), now_ns: ns(30),
    columns: [column(0), column(10), column(20), column(30), column(100)],
    trades: [trade(0), trade(10), trade(29), trade(30), trade(100)] });
  value.time_axis = { ...value.time_axis, available_start_ns: ns(20), available_end_ns: ns(21) };
  const series = adapt(value);
  assert.equal(series.start, origin);
  assert.equal(series.end, origin + 30n);
  assert.deepEqual(series.books.map(book => book.t), [origin + 10n, origin + 20n]);
  assert.deepEqual(series.prints.map(print => print.t), [origin, origin + 10n, origin + 29n]);
  assert.deepEqual(adapt({ ...value, end_ns: ns(20) }).books.map(book => book.t), [origin + 10n]);
});

test('healthy native depth and fully supported flow retain CVD, baseline and classifications together', () => {
  const value = flowGrid();
  const series = adapt(value);
  assert.equal(series.books.length, 6);
  assert.notEqual(series.books[0]!.segment, series.prints[0]!.segment);
  const bins = analyze(series, 10);
  assert.deepEqual(bins.map(bin => bin.volume), ['1', '1', '1', '1', '3', '1']);
  assert.deepEqual(bins.map(bin => bin.cvd), ['1', '2', '3', '4', '7', '8']);
  assert.ok(bins.every(bin => bin.closed && bin.segment !== null));
  assert.equal(bins[4]!.multiple, 3);
  assert.equal(bins[4]!.response, 0);
  assert.equal(bins[4]!.after, 0);
  assert.equal(bins[4]!.burst, true);
  assert.equal(bins[4]!.stalled, true);
  assert.equal(bins[5]!.fading, true);
  for (const columns of [[], value.columns.slice(3), ...[true, false].map(withReference => value.columns.map(column => ({
    ...column, asof: withReference ? column.asof : null, eligible: false, reasons: ['no_validated_book'],
  })))]) {
    for (const retained_start_ns of [value.retained_start_ns, ns(flowOffset + 30 * second)]) {
      const withoutCoverage = adapt({ ...value, columns, retained_start_ns,
        complete_window: false, reasons: ['requested_history_unavailable', 'ineligible_liquidity_samples'] });
      assert.deepEqual(analyze(withoutCoverage, 10), bins);
      assert.deepEqual(withoutCoverage.prints, series.prints);
    }
  }
});

test('later session evidence cannot invalidate an earlier matching grid boundary without a book', () => {
  const value = flowGrid();
  const columns = value.columns.map((sample, index) => index === 4 ? {
    ...sample, asof: null, eligible: false, reasons: ['no_validated_book'],
  } : index === 5 ? {
    ...sample, asof: reference(flowOffset + 50 * second - 1, { session_id: 'later-session' }),
  } : sample);
  const trades = value.trades.map((print, index) => index === value.trades.length - 1 ? {
    ...print, asof: reference(flowOffset + 51 * second, { session_id: 'later-session' }),
  } : print);
  const bins = analyze(adapt({ ...value, columns, trades }), 10);
  assert.equal(bins[4]!.cvd, '7');
  assert.equal(bins[4]!.multiple, 3);
  assert.equal(bins[4]!.burst, true);
  assert.equal(bins[5]!.cvd, '1');
  assert.equal(bins[5]!.fading, false);
});

test('initial partial history preserves early prints but cannot seed a fully observed baseline', () => {
  const value = flowGrid({ complete_window: false, reasons: ['initial_partial_history', 'requested_history_unavailable'] });
  const series = adapt({ ...value, columns: value.columns.slice(1), retained_start_ns: ns(flowOffset + 10 * second) });
  assert.equal(series.prints[0]!.t, BigInt(ns(flowOffset + second)));
  assert.equal(series.start, BigInt(value.start_ns));
  const bins = analyze(series, 10);
  assert.equal(bins[0]!.volume, '1');
  assert.equal(bins[0]!.closed, false);
  assert.equal(series.observedStart, BigInt(ns(flowOffset + second)));
  assert.ok(series.prints.every(print => print.gridSegment === 'segment-a'));
  assert.equal(bins[0]!.cvd, null);
  assert.equal(bins[1]!.cvd, '1');
  assert.equal(bins[4]!.multiple, null);
  assert.equal(bins[4]!.burst, false);
  assert.notEqual(bins[5]!.multiple, null);
  const partial = analyze(adapt(flowGrid({ start_ns: ns(flowOffset + second),
    complete_window: false, reasons: ['initial_partial_bucket'] })), 10);
  assert.equal(partial[0]!.closed, false);
  assert.equal(partial[0]!.volume, '1');
  assert.equal(partial[4]!.multiple, null);
});

test('initial temporal bounds remain conservative with concurrent unlocated loss or no observations', () => {
  const value = flowGrid();
  const trades = [trade(flowOffset + 3 * second, { price: '100', base_quantity: '9' }), ...value.trades.slice(1)];
  const series = adapt({ ...value, columns: value.columns.slice(1), trades,
    complete_window: false, reasons: ['initial_partial_history', 'trade_output_limit'] });
  assert.equal(series.start, BigInt(value.start_ns));
  assert.equal(series.observedStart, BigInt(ns(flowOffset + 3 * second)));
  const bins = analyze(series, 10);
  assert.equal(bins[0]!.closed, false);
  assert.equal(bins[0]!.volume, '9');
  assert.equal(bins[1]!.closed, true);
  assert.ok(bins.every(bin => bin.cvd === null && bin.multiple === null && !bin.burst));
  const empty = adapt({ ...value, columns: [], trades: [], complete_window: false,
    reasons: ['initial_partial_history', 'no_trade_evidence'] });
  assert.equal(empty.observedStart, empty.end);
  assert.ok(analyze(empty, 10).every(bin => !bin.closed && bin.volume === '0'));
});

test('a trailing-partial-only candle preserves closed narrower bins but real loss still invalidates them', () => {
  const value = flowGrid();
  const end_ns = ns(flowOffset + 47 * second);
  const trades = [21, 26, 31, 36, 41, 42, 43, 46].map(t => trade(flowOffset + t * second, {
    price: '100', base_quantity: '1',
  }));
  const candle = { open: '100', high: '100', low: '100', close: '100', volume: '4',
    eligible: false, reasons: ['trailing_partial_history'] };
  const columns = value.columns.map((column, index) => index === 4 ? { ...column, candle } : column);
  const partial = { ...value, end_ns, now_ns: end_ns, trades, columns,
    complete_window: false, reasons: ['trailing_partial_history'] };
  const bins = analyze(adapt(partial), 5);
  assert.equal(bins[8]!.closed, true);
  assert.equal(bins[8]!.cvd, '7');
  assert.equal(bins[8]!.multiple, 3);
  assert.equal(bins[8]!.response, 0);
  assert.equal(bins[8]!.burst, true);
  assert.equal(bins[9]!.closed, false);
  assert.equal(bins[9]!.volume, '1');
  assert.equal(bins[9]!.multiple, null);
  assert.deepEqual(bins, analyze(adapt({ ...partial, columns: value.columns }), 5));
  const loss = analyze(adapt({ ...partial, columns: columns.map(column => column.candle ? {
    ...column, candle: { ...candle, reasons: ['trailing_partial_history', 'trade_capture_incomplete'] },
  } : column) }), 5);
  assert.equal(loss[8]!.volume, '3');
  assert.equal(loss[8]!.cvd, null);
  assert.equal(loss[8]!.burst, false);
  const unlocated = analyze(adapt({ ...partial, reasons: ['trailing_partial_history', 'trade_channel_unhealthy'] }), 5);
  assert.equal(unlocated[8]!.cvd, null);
  assert.equal(unlocated[8]!.burst, false);
});

test('unlocated native flow faults withhold analysis without deleting valid observations', () => {
  const value = flowGrid();
  const expected = adapt(value);
  for (const reason of [
    'interval_segment_discontinuity', 'unknown_trade_quantity', 'trade_output_limit',
    'trade_history_truncated', 'trade_channel_unavailable', 'no_trade_evidence',
    'trade_history_unanchored', 'trade_channel_unhealthy', 'no_validated_trade_observation',
    'stale_trade_channel', 'ambiguous_trade_stream', 'quiet_trade_interval_unproven',
    'analytics_incomplete', 'capture_gap', 'clock_mismatch', 'clock_regression',
    'instrument_mismatch', 'data_access_blocked',
  ]) {
    const series = adapt({ ...value, complete_window: false, reasons: [reason] });
    assert.deepEqual(series.prints.map(({ t, price, size, side, gridSegment }) => ({ t, price, size, side, gridSegment })),
      expected.prints.map(({ t, price, size, side, gridSegment }) => ({ t, price, size, side, gridSegment })), reason);
    assert.deepEqual(series.books, expected.books, reason);
    for (const bin of analyze(series, 10)) {
      assert.equal(bin.cvd, null, reason);
      assert.equal(bin.multiple, null, reason);
      assert.equal(bin.response, null, reason);
      assert.equal(bin.after, null, reason);
      assert.equal(bin.burst, false, reason);
      assert.equal(bin.stalled, false, reason);
      assert.equal(bin.fading, false, reason);
    }
  }
});

test('native truncated history keeps grid continuity segments without restoring scoped flow', () => {
  const value = grid({ now_ns: ns(30), complete_window: false, truncated: true,
    reasons: ['trade_history_truncated'],
    trades: [trade(11, { segment_id: 'segment-a' }),
      trade(21, { segment_id: 'segment-b' }),
      trade(29, { segment_id: 'segment-a' }),
      trade(30, { segment_id: 'future-segment' }),
      trade(12, { id: 'history', is_subscription_history: true, segment_id: 'history-segment' }),
      trade(13, { id: 'unvalued', base_quantity: null, segment_id: 'unvalued-segment' }),
      trade(14, { id: 'unscoped', segment_id: '' }),
      trade(15, { id: 'wrong-clock', asof: reference(15, { clock_id: 'other-clock' }),
        segment_id: 'wrong-clock-segment' })] });
  const series = adapt(value);
  assert.deepEqual(series.prints.map(print => [print.t, print.gridSegment, print.segment]), [
    [origin + 11n, 'segment-a', ''],
    [origin + 21n, 'segment-b', ''],
    [origin + 29n, 'segment-a', ''],
  ]);
  assert.ok(analyze(series, 10).every(bin => bin.cvd === null && bin.multiple === null && !bin.burst));
  const healthy = adapt({ ...value, reasons: [], truncated: false, trades: value.trades.slice(0, 4) });
  assert.deepEqual(healthy.prints.map(print => print.gridSegment), ['segment-a', 'segment-b', 'segment-a']);
  assert.ok(healthy.prints.every(print => print.segment !== '' && print.segment !== print.gridSegment));
  assert.deepEqual(adapt({ ...value, trades: value.trades.filter(print => print.time_ns !== ns(30)) }), series);
});

test('located unknown quantities and empty native loss buckets invalidate the enclosing flow bin only', () => {
  const value = flowGrid();
  for (const loss of ['quantity', 'candle'] as const) {
    const affected = flowOffset + 44 * second;
    const series = adapt({ ...value, bucket_ns: String(second),
      reasons: loss === 'quantity' ? ['unknown_trade_quantity'] : [],
      trades: loss === 'quantity' ? [...value.trades, trade(affected, { base_quantity: null })] : value.trades,
      columns: loss === 'candle' ? [...value.columns, column(affected, {
        end_ns: ns(affected + second), candle: { open: '100', high: '100', low: '100', close: '100', volume: '0',
          eligible: false, reasons: ['trade_capture_incomplete'] },
      })] : value.columns });
    const bins = analyze(series, 10);
    assert.equal(bins[3]!.cvd, '4', loss);
    assert.equal(bins[4]!.volume, '3', loss);
    assert.equal(bins[4]!.vwap, '100', loss);
    assert.equal(bins[4]!.segment, null, loss);
    assert.equal(bins[4]!.cvd, null, loss);
    assert.equal(bins[4]!.multiple, null, loss);
    assert.equal(bins[4]!.burst, false, loss);
    assert.equal(bins[5]!.cvd, '1', loss);
    assert.equal(bins[5]!.fading, false, loss);
  }
});

test('raw native segment conflicts still withhold flow even though depth runs are independent', () => {
  const value = flowGrid();
  const columns = value.columns.map((column, index) => index === 4 ? { ...column, segment_id: 'segment-b' } : column);
  const bins = analyze(adapt({ ...value, columns }), 10);
  assert.equal(bins[4]!.volume, '3');
  assert.equal(bins[4]!.segment, null);
  assert.equal(bins[4]!.burst, false);
  assert.equal(bins[5]!.cvd, '1');
});

test('raw resets in finer native buckets withhold wider flow even without a later print', () => {
  const value = flowGrid();
  const trades = [...value.trades.slice(0, 4), ...[46, 47, 48].map(t => trade(flowOffset + t * second, {
    price: '100', base_quantity: '1',
  })), trade(flowOffset + 51 * second, { price: '100', base_quantity: '1', segment_id: 'segment-b' })];
  for (const eligible of [true, false]) {
    const columns = [...value.columns.slice(0, 5), column(flowOffset + 49 * second, {
      end_ns: ns(flowOffset + 50 * second), segment_id: 'segment-b',
      asof: eligible ? reference(flowOffset + 49 * second - 1) : null,
      eligible, reasons: eligible ? [] : ['no_validated_book'],
    })];
    const series = adapt({ ...value, bucket_ns: String(second), trades, columns });
    assert.deepEqual(series.prints, adapt({ ...value, trades }).prints);
    const bins = analyze(series, 10);
    assert.equal(bins[3]!.cvd, '4');
    assert.equal(bins[4]!.volume, '3');
    assert.equal(bins[4]!.cvd, null);
    assert.equal(bins[4]!.multiple, null);
    assert.equal(bins[4]!.response, null);
    assert.equal(bins[4]!.burst, false);
    assert.equal(bins[5]!.cvd, '1');
    assert.equal(bins[5]!.fading, false);
    // With a null book, the new raw segment has no scoped reference anywhere.
    const withoutLaterPrint = analyze(adapt({ ...value, bucket_ns: String(second),
      trades: trades.slice(0, -1), columns }), 10);
    assert.equal(withoutLaterPrint[4]!.volume, '3');
    assert.equal(withoutLaterPrint[4]!.cvd, null);
    assert.equal(withoutLaterPrint[4]!.burst, false);
  }
  for (const eligible of [true, false]) {
    const boundaryColumns = [...value.columns.slice(0, 5), column(flowOffset + 50 * second, {
      end_ns: ns(flowOffset + 51 * second), segment_id: 'segment-b',
      asof: eligible ? reference(flowOffset + 50 * second - 1) : null,
      eligible, reasons: eligible ? [] : ['no_validated_book'],
    })];
    const boundary = analyze(adapt({ ...value, bucket_ns: String(second), trades, columns: boundaryColumns }), 10);
    assert.equal(boundary[4]!.burst, true);
    assert.equal(boundary[4]!.cvd, '7');
    assert.equal(boundary[5]!.cvd, '1');
    assert.equal(boundary[5]!.fading, false);
  }
});

test('raw resets on analysis boundaries do not contaminate narrower bins in the same native bucket', () => {
  const value = flowGrid();
  const end_ns = ns(flowOffset + 50 * second);
  const columns = [...value.columns.slice(0, 5), column(flowOffset + 45 * second, {
    end_ns, segment_id: 'segment-b',
  })];
  const trades = [21, 26, 31, 36, 41, 42, 43, 46].map(t => trade(flowOffset + t * second, {
    price: '100', base_quantity: '1', segment_id: t < 45 ? 'segment-a' : 'segment-b',
  }));
  const series = adapt({ ...value, end_ns, now_ns: end_ns, columns, trades });
  const narrow = analyze(series, 5);
  assert.equal(narrow[8]!.burst, true);
  assert.equal(narrow[8]!.cvd, '7');
  assert.equal(narrow[9]!.cvd, '1');
  assert.equal(narrow[9]!.fading, false);
  const wide = analyze(series, 10);
  assert.equal(wide[4]!.volume, '4');
  assert.equal(wide[4]!.cvd, null);
  assert.equal(wide[4]!.burst, false);
});

test('native rejects incompatible scope and unverified or wrong base identity without fabricating quantities', () => {
  const value = grid();
  for (const changed of [
    { ...value, time_axis: { ...value.time_axis, scope_id: null } },
    { ...value, time_axis: { ...value.time_axis, clock_id: 'other-clock' } },
    { ...value, quantity_unit: 'unavailable' }, { ...value, instrument_id: 'different-market' },
  ]) {
    const series = adapt(changed);
    assert.deepEqual(series.books, []);
    assert.deepEqual(series.prints, []);
    assert.match(series.warnings.join(' '), /withheld/);
  }
  assert.deepEqual(nativeSeries(value, { ...instrument, metadata_status: 'streaming_only' }, source).prints, []);
});

test('unknown base and subscription history do not enter totals; unknown side is preserved', () => {
  const series = adapt(grid({ trades: [trade(11), trade(12, { base_quantity: null }),
    trade(13, { is_subscription_history: true, base_quantity: '9000' }), trade(21, { taker_side: 'not-known' })] }));
  assert.deepEqual(series.prints.map(print => [print.t, print.size, print.side]), [
    [origin + 11n, '0.000000000000000001', 'buy'], [origin + 21n, '0.000000000000000001', 'unknown'],
  ]);
  assert.equal(series.prints[0]!.segment, '');
  assert.equal(series.prints[0]!.gridSegment, 'segment-a');
  assert.notEqual(series.prints[1]!.segment, '');
  assert.equal(series.prints[1]!.gridSegment, 'segment-a');
  assert.match(series.warnings.join(' '), /Unknown base quantity excluded/);
  assert.match(series.warnings.join(' '), /Subscription-history prints excluded/);
});

test('native held references are deduplicated and never support a rebound across bad columns', () => {
  const held = reference(9);
  const series = adapt(grid({ columns: [column(10, { asof: held }), column(20, { asof: held }),
    column(30, { eligible: false, reasons: ['capture_gap'] }), column(40, { asof: held }), column(50)] }));
  assert.deepEqual(series.books.map(book => book.t), [origin + 10n, origin + 50n]);
  assert.notEqual(series.books[0]!.segment, series.books[1]!.segment);
  assert.ok(series.depthFences!.some(fence => fence.t === origin + 30n && /capture_gap/.test(fence.reason)));
  assert.match(series.warnings.join(' '), /capture_gap/);
});

test('native depth continuity stops at missing boundaries, segment resets and backward references', () => {
  const series = adapt(grid({ columns: [column(10), column(30), column(40, { segment_id: 'segment-b' }),
    column(50, { segment_id: 'segment-b', asof: reference(38) })] }));
  assert.equal(new Set(series.books.map(book => book.segment)).size, 4);
});

test('native quality excludes invalid depth and wrong-clock prints without blending two scopes', () => {
  const series = adapt(grid({ columns: [column(10), column(20, { asof: reference(21) }),
    column(30, { asof: reference(29, { clock_id: 'other-clock' }) }),
    column(40, { reasons: ['query_level_work_limit'] }), column(50, { segment_id: '' })],
  trades: [trade(11), trade(12, { asof: reference(12, { clock_id: 'other-clock' }) }),
    trade(21, { segment_id: '' }), trade(31, { asof: reference(32) })] }));
  assert.deepEqual(series.books.map(book => book.t), [origin + 10n]);
  assert.deepEqual(series.prints.map(print => print.t), [origin + 11n]);
  assert.equal(series.prints[0]!.segment, '');
  assert.match(series.warnings.join(' '), /clock mismatch/);
});

test('partial depth is disclosed but real flow loss and ambiguous segment buckets withhold classification', () => {
  const partial = grid({ complete_window: false, reasons: ['partial_depth_coverage', 'initial_partial_history', 'trailing_partial_history'],
    columns: [column(10, { reasons: ['partial_depth_coverage'] }), column(20)] });
  assert.ok(adapt(partial).prints.every(print => print.segment !== ''));
  const loss = adapt({ ...partial, truncated: true, reasons: ['trade_output_limit'] });
  assert.ok(loss.prints.every(print => print.segment === ''));
  assert.match(loss.warnings.join(' '), /truncated.*missing data is not zero/);
  assert.ok(adapt({ ...partial, reasons: ['trade_capture_incomplete'] }).prints.every(print => print.segment === ''));
  const mixed = adapt(grid({ trades: [trade(11), trade(12, { segment_id: 'segment-b' }), trade(21)] }));
  assert.equal(mixed.prints.length, 3);
  assert.equal(analyze(mixed, 5)[0]!.segment, null);
  assert.equal(analyze(mixed, 5)[0]!.cvd, null);
  const badCandle = adapt(grid({ columns: [column(10, { candle: { open: '1', high: '1', low: '1', close: '1', volume: '1',
    eligible: false, reasons: ['trade_capture_incomplete'] } }), column(20)] }));
  assert.deepEqual(badCandle.prints.map(print => !!print.segment), [false, true]);
});

test('native stable owner keys do not include ticks or future suffixes, but clock changes replace the owner', () => {
  const value = grid({ now_ns: ns(30) });
  const first = adapt(value);
  const suffix = adapt({ ...value, columns: [...value.columns, column(40, { reasons: ['future-secret'] })],
    trades: [...value.trades, trade(40, { segment_id: 'future-segment', base_quantity: '999999999' })] });
  assert.deepEqual(suffix, first);
  assert.equal(adapt({ ...value, now_ns: ns(40), view_id: 'new-view', grid_id: 'new-grid', next_after: 'new-token' }).key, first.key);
  assert.notEqual(adapt({ ...value, time_axis: { ...value.time_axis, scope_id: 'new-scope' } }).key, first.key);
  assert.notEqual(nativeSeries(value, instrument, { ...source, id: 'new-owner' }).key, first.key);
  assert.notEqual(adapt({ ...value, generation: 'new-generation' }).key, first.key);
});

test('native duplicate prints remain one observation; tie order is not represented as venue order', () => {
  const first = trade(11);
  const series = adapt(grid({ trades: [trade(21), first, first, trade(11, { id: 'second-tie', taker_side: 'sell' })] }));
  assert.deepEqual(series.prints.map(print => [print.t, print.side]), [[origin + 11n, 'buy'], [origin + 11n, 'sell'], [origin + 21n, 'buy']]);
  assert.match(series.warnings.join(' '), /not UTC or venue event order/);
});

test('native frozen width-three grids retain full off-touch bounds and pre-grid band evidence', () => {
  const band = { bid_base: '0.000000000000000001', ask_base: '9007199254740993.000000000000000001' };
  for (const low of [66, 27, 99]) {
    const prices = Array.from({ length: 24 }, (_, row) => String(low + row * 3));
    const cells: VisualColumn['cells'] = prices.map(price => {
      const lower = Number(price);
      return [lower <= 98 && 98 < lower + 3 ? '1' : '0', lower <= 100 && 100 < lower + 3 ? '1' : '0'];
    });
    const value = grid({ rows: 24, price_min: String(low), price_step: '3', prices,
      columns: [column(10, { cells, best_bid: '98', best_ask: '100', depth_1bp: band })] });
    const book = adapt(value).books[0]!;
    assert.deepEqual(book.grid, { low: String(low), high: String(low + 72), bestBid: '98', bestAsk: '100', partial: false });
    assert.equal(book.band, band);
    assert.equal(book.bids.filter(([, size]) => size === '1').length, low === 99 ? 0 : 1);
    assert.equal(book.asks.filter(([, size]) => size === '1').length, low === 27 ? 0 : 1);
    assert.equal(book.bids.length, 24);
    assert.equal(book.asks.length, 24);

    const missing = adapt({ ...value, columns: [column(10, {
      cells: [[null, '0'], ...cells.slice(1, -1)], best_bid: '98', best_ask: '100',
      reasons: ['partial_depth_coverage'], depth_1bp: 'uncovered',
    })] }).books[0]!;
    assert.deepEqual(missing.grid, { ...book.grid, partial: true });
    assert.equal(missing.band, 'uncovered');
    assert.equal(missing.bids.length, 22);
    assert.equal(missing.asks.length, 23);
    assert.equal(missing.asks[0]![1], '0');
    assert.ok(!missing.bids.some(([price]) => price === prices[0]));

    const missingPrices = adapt({ ...value, prices: prices.slice(0, -2) }).books[0]!;
    assert.deepEqual(missingPrices.grid, { ...book.grid, partial: true });
    assert.equal(missingPrices.bids.length, 22);
    assert.equal(missingPrices.asks.length, 22);
  }
});

test('native equal-frontier prints retain distinct original receipts without changing admission grouping', () => {
  const first = reference(flowOffset + second, { exchange_event_wall_ns: '1799999999999999999' });
  const secondRef = reference(flowOffset + 2 * second, { receive_wall_ns: '1800000060000000000' });
  const boundary = flowOffset + 3 * second;
  const value = flowGrid({ trades: [
    trade(boundary, { id: 'late-buy', asof: first, price: '100', base_quantity: '2' }),
    trade(boundary, { id: 'late-sell', asof: secondRef, price: '103', base_quantity: '1', taker_side: 'sell' }),
    trade(flowOffset + 60 * second, { asof: reference(flowOffset + 4 * second) }),
  ] });
  const series = adapt(value);
  assert.deepEqual(series.prints.map(print => print.t), [BigInt(ns(boundary)), BigInt(ns(boundary))]);
  assert.equal(series.prints[0]!.asof, first);
  assert.equal(series.prints[1]!.asof, secondRef);
  assert.equal(analyze(series, 10)[0]!.vwap, '101');
  assert.equal(analyze(series, 10)[0]!.response, null);
  assert.deepEqual(analyze(adapt({ ...value, trades: [...value.trades].reverse() }), 10).map(bin =>
    [bin.vwap, bin.response, bin.delta, bin.cvd]), analyze(series, 10).map(bin => [bin.vwap, bin.response, bin.delta, bin.cvd]));
  assert.deepEqual(adapt({ ...value, published_mono_ns: ns(999) }), series);
  assert.match(series.warnings.join(' '), /not historical event publication or settlement/);
});

test('native withheld and expired depth boundaries survive without books, independently of flow', () => {
  const value = flowGrid();
  const bad = value.columns.map((sample, index) => {
    if (index === 1) return { ...sample, eligible: false, asof: null, reasons: ['no_validated_book'] };
    if (index === 2) return { ...sample, end_ns: sample.time_ns };
    if (index === 3) return { ...sample, cells: [[null, null], [null, null]] as VisualColumn['cells'] };
    if (index === 4) return { ...sample, asof: value.columns[0]!.asof };
    return sample;
  });
  const series = adapt({ ...value, columns: bad });
  assert.deepEqual(series.books.map(book => book.t), [BigInt(value.columns[0]!.time_ns), BigInt(value.columns[5]!.time_ns)]);
  assert.deepEqual(series.depthFences!.map(fence => fence.t), [10, 20, 30].map(t => BigInt(ns(flowOffset + t * second))));
  assert.match(series.depthFences![0]!.reason, /no_validated_book/);
  assert.match(series.depthFences![1]!.reason, /Invalid native sample interval/);
  assert.match(series.depthFences![2]!.reason, /no known price-side cells/);
  assert.deepEqual(series.flowGaps, []);
  assert.deepEqual(analyze(series, 10), analyze(adapt(value), 10));

  const gap = adapt({ ...value, columns: [value.columns[0]!, value.columns[3]!] });
  assert.deepEqual(gap.depthFences!.map(fence => fence.t), [10, 40].map(t => BigInt(ns(flowOffset + t * second))));
  assert.ok(gap.depthFences!.every(fence => /interval expired/.test(fence.reason)));
  assert.deepEqual(analyze(gap, 10), analyze(adapt(value), 10));

  const retained = adapt({ ...value, retained_start_ns: ns(flowOffset + 20 * second) });
  assert.deepEqual(retained.depthFences!.map(fence => fence.t), [0, 10].map(t => BigInt(ns(flowOffset + t * second))));
  assert.ok(retained.depthFences!.every(fence => /retained history/.test(fence.reason)));
  assert.deepEqual(analyze(retained, 10), analyze(adapt(value), 10));
});

test('native depth fences exclude future boundaries and never restore a held pre-fence reference', () => {
  const held = reference(9);
  const value = grid({ columns: [column(10, { asof: held }),
    column(20, { asof: null, eligible: false, reasons: ['stale_book'] }), column(30, { asof: held }),
    column(40, { asof: null, eligible: false, reasons: ['future-only-fault'] })], now_ns: ns(40) });
  const series = adapt(value);
  assert.deepEqual(series.books.map(book => book.t), [origin + 10n]);
  assert.deepEqual(series.depthFences, [{ t: origin + 20n, reason: 'Unqualified native depth sample excluded: stale_book' }]);
  assert.deepEqual(adapt({ ...value, columns: value.columns.slice(0, -1) }), series);
  assert.deepEqual(adapt({ ...value, end_ns: ns(20) }).depthFences, []);
  assert.deepEqual(adapt({ ...value, now_ns: ns(20) }).depthFences, []);
  assert.equal(series.prints.length, 2);
  assert.deepEqual(series.flowGaps, []);
  const unknownHeld = adapt({ ...value, columns: [column(10, { asof: held }),
    column(20, { asof: held, cells: [[null, null], [null, null]] }), column(30, { asof: held })] });
  assert.deepEqual(unknownHeld.books.map(book => book.t), [origin + 10n]);
  assert.deepEqual(unknownHeld.depthFences, [{ t: origin + 20n, reason: 'Native depth sample has no known price-side cells' }]);
});
