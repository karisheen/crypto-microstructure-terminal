import type { Instrument, Reference, Source, VisualColumn, VisualGrid } from '../api';
import { addExact } from '../history/flow-bins';
import { STUDY_END_MS, STUDY_REVISION, STUDY_START_MS } from '../history/study-model';
import type { StudyView } from '../history/study-model';
import type { Depth, Print, Series } from './model';

const MS = 1_000_000n;
// DTO depth/presentation bounds do not imply lost observed trades.
const NON_FLOW_REASONS: Record<string, true> = {
  display_quantum_not_native_tick: true,
  initial_partial_bucket: true,
  initial_partial_history: true,
  requested_history_unavailable: true,
  history_retention_truncated: true,
  column_output_limit: true,
  trailing_partial_history: true,
  ineligible_liquidity_samples: true,
  partial_depth_coverage: true,
  query_level_work_limit: true,
  column_byte_output_limit: true,
};
const identity = (...parts: (string | null)[]) => JSON.stringify(parts);
const referenceKey = (ref: Reference) => identity(ref.session_id, ref.clock_id, ref.ingest_ordinal, ref.event_index, ref.receive_mono_ns);
const order = (a: { t: bigint }, b: { t: bigint }) => a.t < b.t ? -1 : a.t > b.t ? 1 : 0;

/** Only crossed fills and actual published snapshots; publisher bars are not prints. */
export function studySeries(view: StudyView): Series {
  const key = identity('reservoir', STUDY_REVISION, view.market.symbol, view.market.quote);
  const start = BigInt(STUDY_START_MS) * MS;
  const end = (BigInt(view.atMs) + 1n) * MS;
  const coverageEnd = (BigInt(STUDY_END_MS) + 1n) * MS;
  const prints: Print[] = [];
  for (const [at, side, price, size] of view.trades) {
    const t = BigInt(at) * MS;
    if (t >= end) break;
    if (t >= start) prints.push({ t, price, size, side, segment: key });
  }
  const books: Depth[] = [];
  // StudyView exposes the last available book, not a fabricated book at the cursor.
  // The market's sorted snapshot prefix is the only historical depth source.
  if (view.book) for (const [at, block, bids, asks] of view.market.books) {
    if (at > view.atMs || at > view.book[0]) break;
    const t = BigInt(at) * MS;
    if (t < start) continue;
    books.push({ t, observed: t, segment: key, ref: identity(key, String(at), block),
      bids: bids.map(([price, size]) => [price, size] as const), asks: asks.map(([price, size]) => [price, size] as const) });
  }
  return { key, symbol: view.market.symbol, base: view.market.symbol, quote: view.market.quote,
    source: `Hydromancer B.V. · Hydromancer Reservoir (reservoir.hydromancer.xyz) · CC BY 4.0 · HF revision ${STUDY_REVISION}`,
    basis: 'utc', start, end, coverageEnd, prints, books, step: null,
    warnings: ['Historical extract, not live. Modified: selected perp / UTC window, crossed fills and top-20 L2 snapshots.',
      'Sparse source-timestamped depth snapshots only; no interpolation or held-book persistence between observations.',
      'Source UTC timestamps are not receipt, publication or settlement clocks; no such clocks are supplied by this extract.',
      'Base ticker identifies the supplied historical asset, not settlement. Observed base quantities, not complete-market coverage or venue event order. No account, funding, index or mark data.'] };
}

function referenceReason(ref: Reference | null, clock: string, time: bigint): string | null {
  if (!ref || !ref.session_id) return 'Native reference unavailable';
  if (ref.clock_id !== clock) return 'Native reference clock mismatch';
  if (BigInt(ref.receive_mono_ns) > time) return 'Native reference is newer than its observed boundary';
  return null;
}

function depthReason(column: VisualColumn, clock: string, time: bigint): string | null {
  if (!column.segment_id) return 'Native continuity segment unavailable';
  if (!column.eligible || column.reasons.some(reason => reason !== 'partial_depth_coverage')) {
    return `Unqualified native depth sample excluded${column.reasons.length ? `: ${column.reasons.join(', ')}` : ''}`;
  }
  if (BigInt(column.end_ns) <= time) return 'Invalid native sample interval excluded';
  return referenceReason(column.asof, clock, time);
}

/** A frozen, already-presented native grid. No requests, clock projection or current-book substitution. */
export function nativeSeries(view: VisualGrid, instrument: Instrument, source: Source): Series {
  const axis = view.time_axis;
  // Deliberately excludes moving ranges, presentation tokens, payload hashes and future suffixes.
  const key = identity('native', source.id, source.mode, view.generation, view.instrument_id,
    instrument.metadata_version, axis.source_identity, axis.scope_id, view.clock_id);
  const requestedStart = BigInt(view.start_ns), requestedEnd = BigInt(view.end_ns), now = BigInt(view.now_ns);
  const retained = view.retained_start_ns === null ? requestedStart : BigInt(view.retained_start_ns);
  const horizon = requestedEnd < now ? requestedEnd : now;
  // retained_start_ns is the oldest depth sample, not a trade-history floor.
  const start = requestedStart < horizon ? requestedStart : horizon;
  const end = horizon;
  const warnings = new Set<string>([
    'Frozen presented native grid; source continues independently. Times are admission-frontier receive-monotonic ns, not UTC or venue event order.',
    'Original print receive references are retained separately; equal admission frontiers do not imply equal receipts.',
    'Grid published_mono_ns identifies this presentation, not historical event publication or settlement; decision-time publication is unavailable.',
    'Base ticker comes from verified instrument metadata, not its native symbol or settlement asset. Observed base quantities only; eligibility does not establish continuous or complete-market coverage.',
    'Depth is sampled at observed grid boundaries; receive references are exact observation times. No interpolation or persistence between samples.',
    `Depth prices are lower edges of native ${view.price_step}-wide bins; absent rows remain unknown, never zero.`,
  ]);
  if (source.synthetic) warnings.add('Synthetic source; not live market evidence.');
  if (view.truncated) warnings.add('Native output / history truncated; missing data is not zero activity.');
  if (!view.complete_window) warnings.add('Native window is partial; observed summaries are not a complete market record.');
  for (const reason of view.reasons) warnings.add(`Native: ${reason}`);
  const prints: Print[] = [], books: Depth[] = [];
  const flowGaps: (readonly [bigint, bigint])[] = [];
  const flowSegments: { t: bigint; segment: string }[] = [];
  const depthFences: { t: bigint; reason: string }[] = [];
  let observedStart = start;
  const result = (): Series => ({ key, symbol: instrument.native_symbol,
    base: instrument.metadata_status === 'verified' ? instrument.base.ticker : undefined, quote: instrument.quote.ticker,
    source: `${source.label} · ${source.mode}${source.synthetic ? ' · synthetic' : ''}`, basis: 'mono', start, end,
    prints, books, observedStart, flowGaps, flowSegments, depthFences, warnings: [...warnings], step: view.price_step });
  if (instrument.instrument_id !== view.instrument_id || instrument.metadata_status !== 'verified'
    || !instrument.base.asset_id || view.quantity_unit !== instrument.base.asset_id) {
    warnings.add('Exact verified instrument / base-quantity identity unavailable; native observations withheld.');
    return result();
  }
  if (!view.generation || !axis.source_identity || !axis.scope_id || !view.clock_id
    || axis.clock_id !== view.clock_id || axis.version !== '1' || axis.basis !== 'receive_mono_highwater'
    || axis.projection !== 'piecewise_receive_pair_v1') {
    warnings.add('Unambiguous native source / receive-clock scope unavailable; native observations withheld.');
    return result();
  }

  const columns = view.columns.filter(column => {
    const t = BigInt(column.time_ns);
    return t >= start && t < end;
  }).map(column => ({ column, t: BigInt(column.time_ns) })).sort(order);
  // Frozen geometry comes from the supplied grid, never the nonempty cells.
  // Missing trailing prices still occupy their declared bins.
  const low = view.price_min;
  const lastPrice = Math.min(view.prices.length, view.rows) - 1;
  let high = lastPrice >= 0 ? view.prices[lastPrice]! : low;
  for (let row = Math.max(0, lastPrice); row < view.rows; row++) high = addExact(high, view.price_step);
  const bucket = BigInt(view.bucket_ns);
  const bucketAt = (t: bigint) => bucket > 0n ? t / bucket : t;
  const ambiguous = new Set<bigint>();
  const seenBooks = new Set<string>();
  let previous: { column: VisualColumn; t: bigint } | null = null;
  let run = '';
  let priorObserved: bigint | null = null;
  for (const entry of columns) {
    const { column, t } = entry;
    // Raw boundaries survive missing books; never invent or borrow a reference.
    // Analysis compares these independently from scoped prints and depth runs.
    if (column.segment_id) flowSegments.push({ t, segment: column.segment_id });
    if (previous && BigInt(previous.column.end_ns) < t) {
      depthFences.push({ t: BigInt(previous.column.end_ns), reason: 'Native depth sample interval expired; next boundary unavailable' });
    }
    const reason = t < retained ? 'Native depth boundary expired from retained history' : depthReason(column, view.clock_id, t)
      ?? (column.cells.some((cell, row) => row < view.rows && view.prices[row] !== undefined
        && (cell[0] !== null || cell[1] !== null)) ? null : 'Native depth sample has no known price-side cells');
    if (reason) {
      depthFences.push({ t, reason });
      warnings.add(reason);
      for (const detail of column.reasons) warnings.add(`Native depth: ${detail}`);
      previous = null;
      priorObserved = null;
      continue;
    }
    const ref = column.asof!;
    const segment = identity(key, ref.session_id, ref.clock_id, column.segment_id);
    const observed = BigInt(ref.receive_mono_ns);
    const contiguous = previous && BigInt(previous.column.end_ns) === t
      && previous.column.segment_id === column.segment_id && previous.column.asof!.session_id === ref.session_id
      && priorObserved !== null && observed >= priorObserved;
    if (!contiguous) run = identity(segment, column.id, t.toString());
    previous = entry;
    priorObserved = observed;
    const reference = referenceKey(ref);
    // A held book is one observation, even across many sampling boundaries or a reset.
    if (seenBooks.has(reference)) continue;
    const bids: (readonly [string, string])[] = [], asks: (readonly [string, string])[] = [];
    let partial = column.cells.length !== view.rows || view.prices.length !== view.rows
      || column.reasons.includes('partial_depth_coverage');
    for (let row = 0; row < view.rows; row++) {
      const price = view.prices[row], cell = column.cells[row];
      if (price === undefined || !cell) { partial = true; continue; }
      if (cell[0] === null) partial = true;
      else bids.push([price, cell[0]]);
      if (cell[1] === null) partial = true;
      else asks.push([price, cell[1]]);
    }
    if (partial) warnings.add('Partial native depth rows / coverage; absent prices and sides are unknown, not zero.');
    seenBooks.add(reference);
    books.push({ t, observed, segment: run, bids, asks, ref: reference,
      grid: { low, high, bestBid: column.best_bid, bestAsk: column.best_ask, partial }, band: column.depth_1bp });
  }
  // No extrapolation through a missing suffix. At most two fences per supplied
  // column, plus this final expiry; no fabricated future sampling boundaries.
  if (previous && BigInt(previous.column.end_ns) < end) {
    depthFences.push({ t: BigInt(previous.column.end_ns), reason: 'Native depth sample interval expired; next boundary unavailable' });
  }

  const seenTrades = new Set<string>();
  let locatedUnknownQuantity = false;
  for (const trade of view.trades) {
    const t = BigInt(trade.time_ns);
    if (t < start || t >= end) continue;
    if (trade.is_subscription_history) { warnings.add('Subscription-history prints excluded from observed flow.'); continue; }
    if (trade.base_quantity === null) locatedUnknownQuantity = true;
    const reason = referenceReason(trade.asof, view.clock_id, t);
    if (reason || !trade.segment_id) {
      warnings.add(reason ?? 'Native print continuity segment unavailable');
      ambiguous.add(bucketAt(t));
      continue;
    }
    const segment = identity(key, trade.asof.session_id, trade.asof.clock_id, trade.segment_id);
    if (trade.base_quantity === null) {
      warnings.add('Unknown base quantity excluded from flow totals; affected intervals cannot establish flow continuity.');
      ambiguous.add(bucketAt(t));
      continue;
    }
    const reference = identity(trade.id, referenceKey(trade.asof));
    if (seenTrades.has(reference)) continue;
    seenTrades.add(reference);
    flowSegments.push({ t, segment: trade.segment_id });
    prints.push({ t, price: trade.price, size: trade.base_quantity, asof: trade.asof,
      side: trade.taker_side === 'buy' || trade.taker_side === 'sell' ? trade.taker_side : 'unknown',
      segment, gridSegment: trade.segment_id });
  }
  for (const { column, t } of columns) {
    if (column.candle && !column.candle.eligible) {
      // A partial native candle can contain fully observed, narrower analysis bins.
      // Only its trailing-time fault is superseded by the exclusive series end.
      if (!column.candle.reasons.length || column.candle.reasons.some(reason => reason !== 'trailing_partial_history')) {
        ambiguous.add(bucketAt(t));
      }
      for (const reason of column.candle.reasons) warnings.add(`Native flow: ${reason}`);
    }
  }
  // Other reasons can come from the trade gate (including arbitrary evidence reason codes);
  // without a location, neither a healthy candle nor a matching print proves their absence.
  const unlocatedLoss = view.reasons.some(reason => !Object.hasOwn(NON_FLOW_REASONS, reason)
    && !(reason === 'unknown_trade_quantity' && locatedUnknownQuantity));
  if (unlocatedLoss) flowGaps.push([start, end]);
  else {
    for (const stamp of ambiguous) {
      flowGaps.push(bucket > 0n ? [stamp * bucket, (stamp + 1n) * bucket] : [stamp, stamp + 1n]);
    }
  }
  if (view.reasons.includes('initial_partial_history')) {
    // The DTO does not expose first_ns. Keep the requested range, but use the earliest
    // valid observation as a conservative temporal bound even with concurrent loss.
    observedStart = end;
    for (const print of prints) if (print.t < observedStart) observedStart = print.t;
    for (const book of books) if (book.t < observedStart) observedStart = book.t;
    if (observedStart > start) flowGaps.push([start, observedStart]);
  }
  // Preserve exact observations; only continuity-dependent analysis is withheld.
  if (flowGaps.length) {
    warnings.add('Flow continuity is ambiguous where quantities, segments or loss coverage are unavailable; classification withheld there.');
    for (const print of prints) if (unlocatedLoss || ambiguous.has(bucketAt(print.t))) print.segment = '';
  }
  prints.sort(order);
  return result();
}
