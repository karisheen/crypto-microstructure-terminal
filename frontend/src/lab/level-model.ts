import { compareDepth, formatDepthImbalance } from '../depth-ladder-model';
import { addExact } from '../history/flow-bins';
import { depthMapModel } from './depth-model';
import type { BookSide, DepthSample, ResolveDepth } from './depth-model';
import type { Series, Depth, Print } from './model';

export type LevelTarget = { kind: 'print'; t: bigint; price: string }
  | { kind: 'book'; t: bigint; price: string; side: BookSide; ref: string };
export interface LevelPoint {
  book: Depth; size: string | null; orders: number | null; opposite: string | null;
  status: 'best' | 'away' | 'other side' | 'not observed' | 'outside depth' | 'price bin' | 'bin unavailable' | 'ambiguous';
  bestBid: string | null; bestAsk: string | null; spread: string | null; touchImbalance: string | null;
}
export interface LevelFlow {
  prints: readonly Print[]; buy: string | null; sell: string | null; unknown: string | null; volume: string | null;
}
export interface LevelTrace {
  target: LevelTarget; side: BookSide; grouped: boolean; high: string | null;
  points: readonly LevelPoint[]; before: LevelPoint | null; after: LevelPoint | null;
  narrow: LevelFlow; wider: LevelFlow; boundary: readonly Print[];
  change: string | null; residual: string | null; reasons: readonly string[];
}

const negative = (value: string): string => value.startsWith('-') ? value.slice(1) : `-${value.replace(/^\+/, '')}`;
const equal = (left: string, right: string): boolean => compareDepth(left, right) === 0;
const admitted = (series: Series, t: bigint): boolean => t >= series.start && t < series.end;
const chronological = (left: Print, right: Print): number => left.t < right.t ? -1 : left.t > right.t ? 1 : 0;

function flow(prints: Print[]): LevelFlow {
  let buy = '0', sell = '0', unknown = '0', volume = '0', known = false;
  for (const print of prints) {
    volume = addExact(volume, print.size);
    if (print.side === 'buy') { buy = addExact(buy, print.size); known = true; }
    else if (print.side === 'sell') { sell = addExact(sell, print.size); known = true; }
    else unknown = addExact(unknown, print.size);
  }
  prints.sort(chronological);
  return { prints, buy: known ? buy : null, sell: known ? sell : null,
    unknown: prints.length ? unknown : null, volume: prints.length ? volume : null };
}

function distinct(levels: Depth['bids']): boolean {
  const prices = new Set<string>();
  for (const [price, size] of levels) {
    const key = addExact(price, '0');
    if (prices.has(key) || compareDepth(size, '0') < 0) return false;
    prices.add(key);
  }
  return true;
}

function point(series: Series, sample: DepthSample, target: LevelTarget, side: BookSide, normalizedPrice: string): LevelPoint {
  const book = sample.book;
  const result: LevelPoint = { book, size: null, orders: null, opposite: null, status: 'not observed',
    bestBid: null, bestAsk: null, spread: null, touchImbalance: null };
  const levels = side === 'bid' ? book.bids : book.asks;
  const row = sample.lookup.get(`${side}:${normalizedPrice}`);
  const other = sample.lookup.get(`${side === 'bid' ? 'ask' : 'bid'}:${normalizedPrice}`);
  // A complete native grid has already certified normalized unique coverage on both
  // sides. Its coverage check does not validate signed sizes; retain that gate here.
  const certifiedGrid = series.step !== null
    && (sample.imbalanceReason === null || sample.imbalanceReason === 'zero total size');
  const ambiguous = certifiedGrid
    ? book.bids.some(([, size]) => compareDepth(size, '0') < 0)
      || book.asks.some(([, size]) => compareDepth(size, '0') < 0)
    : !distinct(book.bids) || !distinct(book.asks);
  if (ambiguous) { result.status = 'ambiguous'; return result; }

  if (series.step !== null) {
    // A print is an exact price, never an observation of its enclosing bin's queue.
    if (target.kind === 'print') {
      result.status = sample.rows.some(candidate => compareDepth(candidate.price, target.price) <= 0
        && compareDepth(target.price, addExact(candidate.price, series.step!)) < 0) ? 'price bin' : 'bin unavailable';
      return result;
    }
    const high = addExact(target.price, series.step);
    if (!book.grid || compareDepth(target.price, book.grid.low) < 0 || compareDepth(high, book.grid.high) > 0) {
      result.status = 'bin unavailable';
      return result;
    }
    result.size = row?.size ?? null;
    result.opposite = other?.size ?? null;
    if (row) result.orders = levels.find(([price]) => equal(price, target.price))?.[2] ?? null;
    result.status = row ? 'price bin' : 'bin unavailable';
    return result;
  }

  result.size = row?.size ?? null;
  result.opposite = other?.size ?? null;
  if (row) {
    const level = levels.find(([price]) => equal(price, target.price));
    result.orders = level?.[2] ?? null;
  }
  let bid: Depth['bids'][number] | undefined, ask: Depth['asks'][number] | undefined;
  for (const level of book.bids) if (!bid || compareDepth(level[0], bid[0]) > 0) bid = level;
  for (const level of book.asks) if (!ask || compareDepth(level[0], ask[0]) < 0) ask = level;
  const valid = series.basis === 'utc' && bid && ask && compareDepth(bid[0], ask[0]) < 0 && !book.grid?.partial;
  if (valid && bid && ask) {
    result.bestBid = bid[0]; result.bestAsk = ask[0];
    result.spread = addExact(ask[0], negative(bid[0]));
    const imbalance = formatDepthImbalance(bid[1], ask[1]);
    result.touchImbalance = imbalance === 'Unavailable' ? null : imbalance;
  }
  if (row) result.status = valid ? equal(target.price, side === 'bid' ? result.bestBid! : result.bestAsk!) ? 'best' : 'away' : 'ambiguous';
  else if (other) result.status = 'other side';
  else if (levels.length) {
    let low = levels[0]![0], high = low;
    for (const [price] of levels) {
      if (compareDepth(price, low) < 0) low = price;
      if (compareDepth(price, high) > 0) high = price;
    }
    result.status = compareDepth(target.price, low) < 0 || compareDepth(target.price, high) > 0 ? 'outside depth' : 'not observed';
  }
  // An omitted drawing row remains unavailable; do not recover it from the raw book.
  return result;
}

function anchorSample(samples: readonly DepthSample[], target: Extract<LevelTarget, { kind: 'book' }>, normalizedPrice: string): number {
  return samples.findIndex(sample => sample.book.t === target.t && sample.book.ref === target.ref
    && sample.lookup.has(`${target.side}:${normalizedPrice}`));
}

export function suggestedSide(series: Series, target: LevelTarget, resolveDepth: ResolveDepth = depthMapModel): BookSide | null {
  if (!admitted(series, target.t)) return null;
  if (target.kind === 'book') return anchorSample(resolveDepth(series).samples, target, addExact(target.price, '0')) >= 0 ? target.side : null;
  let side: Print['side'] | null = null, found = false;
  for (const print of series.prints) {
    if (print.t !== target.t || !admitted(series, print.t)) continue;
    if (equal(print.price, target.price)) found = true;
    // Use the whole tied group, not only the selected constituent or price.
    if (print.side === 'unknown' || side !== null && side !== print.side) return null;
    side = print.side;
  }
  return found && side !== null ? side === 'sell' ? 'bid' : 'ask' : null;
}

export function traceLevel(series: Series, target: LevelTarget, side: BookSide,
  resolveDepth: ResolveDepth = depthMapModel): LevelTrace | null {
  if (!admitted(series, target.t)) return null;
  const samples = resolveDepth(series).samples;
  const normalizedPrice = addExact(target.price, '0');
  const grouped = target.kind === 'book' && series.step !== null;
  const high = grouped ? addExact(target.price, series.step!) : null;
  const matches = (print: Print): boolean => high === null ? equal(print.price, target.price)
    : compareDepth(print.price, target.price) >= 0 && compareDepth(print.price, high) < 0;
  const narrowPrints = target.kind === 'print'
    ? series.prints.filter(print => print.t === target.t && admitted(series, print.t) && equal(print.price, target.price)) : [];
  if (target.kind === 'print' && !narrowPrints.length) return null;
  const anchor = target.kind === 'book' ? anchorSample(samples, target, normalizedPrice) : -1;
  if (target.kind === 'book' && anchor < 0) return null;
  const points = samples.map(sample => point(series, sample, target, side, normalizedPrice));
  let before: LevelPoint | null = null, after: LevelPoint | null = null;
  if (target.kind === 'book') {
    before = points[anchor - 1] ?? null;
    after = points[anchor]!;
  } else {
    for (const candidate of points) {
      if (candidate.book.t < target.t) before = candidate;
      else if (candidate.book.t > target.t) { after = candidate; break; }
    }
  }
  const reasons = new Set<string>();
  const reason = (text: string): void => { reasons.add(text); };
  const lowTime = before?.book.t ?? series.start;
  const highTime = after?.book.t ?? series.end;
  const widerPrints: Print[] = [], boundary: Print[] = [];
  let segment: string | null = null, grid: string | null = null, continuity = true;
  const gridToken = (value: string): void => {
    if (!value || grid !== null && grid !== value) continuity = false;
    grid = value;
  };
  for (const print of series.prints) {
    if (!admitted(series, print.t)) continue;
    if (print.t >= lowTime && print.t <= highTime) {
      if (!print.segment || segment !== null && segment !== print.segment) continuity = false;
      segment = print.segment;
      if (print.gridSegment !== undefined) gridToken(print.gridSegment);
    }
    if (!matches(print)) continue;
    if (before && print.t === before.book.t || after && print.t === after.book.t) boundary.push(print);
    if ((before ? print.t > lowTime : print.t >= lowTime) && print.t < highTime) widerPrints.push(print);
  }
  boundary.sort(chronological);
  const narrow = flow(narrowPrints), wider = flow(widerPrints);
  if (!before) reason('No strictly earlier retained book sample; the starting size is unavailable.');
  if (!after) reason('No later admitted book sample; the interval is not yet closed.');
  if (series.step !== null) reason(grouped
    ? 'Native price bins aggregate [low, high); exact-price book change and residual are unavailable.'
    : 'Native depth contains price bins, not the exact trade price; resting size, change and residual are unavailable.');
  else if (series.basis !== 'utc') reason('Exact same-clock sampled price-level evidence is unavailable.');
  if (samples.some(sample => (sample.book === before?.book || sample.book === after?.book)
    && (sample.book.grid?.partial || series.step !== null
      && (sample.imbalanceReason === 'incomplete grid cells' || sample.imbalanceReason === 'grid coverage unavailable')))) {
    reason('Partial or unavailable depth coverage; missing rows are not zero.');
  }

  let comparable = before !== null && after !== null && series.step === null && series.basis === 'utc';
  if (target.kind === 'print' && points.some(candidate => candidate.book.t === target.t || candidate.book.observed === target.t)) {
    reason('A book observation ties the event time; their causal order is unavailable.');
    comparable = false;
  }
  if (before && after) {
    if (before.book.t >= after.book.t) {
      reason(before.book.t === after.book.t
        ? 'Book sampling times tie; the bracket is not strictly ordered.'
        : 'Book sampling times regress; the bracket is not strictly ordered.');
      comparable = false;
    }
    if (before.book.observed >= after.book.observed) {
      reason(before.book.observed === after.book.observed
        ? 'Book receipt observations tie; the bracket is not strictly ordered.'
        : 'Book receipt observations regress; the bracket is not strictly ordered.');
      comparable = false;
    }
    if (before.book.ref === after.book.ref) {
      reason('A repeated book reference is a held observation, not a new comparison endpoint.');
      comparable = false;
    }
    if (target.kind === 'print' && (before.book.observed >= target.t || after.book.observed <= target.t)) {
      reason('Book receipt observations cannot be ordered strictly around the selected print.');
      comparable = false;
    }
    if (points.some(candidate => candidate !== before && candidate !== after
      && (candidate.book.t === before.book.t || candidate.book.t === after.book.t
        || candidate.book.observed === before.book.observed || candidate.book.observed === after.book.observed))) {
      reason('Multiple retained books share an endpoint time or observation; the bracket is ambiguous.');
      comparable = false;
    }
    if (!before.book.segment || before.book.segment !== after.book.segment) {
      reason('The book observations do not share a nonempty continuity segment.');
      comparable = false;
    }
    if (series.step === null && [before, after].some(endpoint => endpoint.size === null
      || endpoint.status !== 'best' && endpoint.status !== 'away')) {
      reason('Comparable same-side exact sizes are unavailable at one or both adjacent samples.');
      comparable = false;
    }
  }
  if (series.depthFences?.some(fence => admitted(series, fence.t) && fence.t >= lowTime && fence.t <= highTime)) {
    reason('A depth fence interrupts the sample interval; no comparison bridges it.');
    comparable = false;
  }
  if (series.observedStart !== undefined && lowTime < series.observedStart
    || series.coverageEnd !== undefined && (highTime > series.coverageEnd || after !== null && highTime === series.coverageEnd)) {
    reason('The sample interval exceeds the supplied observation coverage.');
    comparable = false;
  }
  const change = comparable ? addExact(after!.size!, negative(before!.size!)) : null;
  let executable = comparable;
  if (series.flowGaps?.some(([start, end]) => start < highTime && end > lowTime && start < series.end)) {
    reason('A flow gap interrupts the interval; observed prints are not a continuous record.');
    executable = false;
  }
  for (const observation of series.flowSegments ?? []) {
    if (admitted(series, observation.t) && observation.t >= lowTime && observation.t <= highTime) gridToken(observation.segment);
  }
  if (!continuity) {
    reason('Print or grid continuity is missing or changes within the interval.');
    executable = false;
  }
  if (boundary.length) {
    reason(grouped
      ? 'Prints inside this price bin tie a book boundary; their order at the endpoint is unknown.'
      : 'Prints at this exact price tie a book boundary; their order at the endpoint is unknown.');
    executable = false;
  }
  if (wider.prints.some(print => print.side === 'unknown')) {
    reason('Unknown-side prints at this level cannot be signed.');
    executable = false;
  }
  if (wider.prints.some(print => print.side === (side === 'bid' ? 'buy' : 'sell'))) {
    reason(grouped
      ? `Observed ${side === 'bid' ? 'buys' : 'sells'} in this native bin cannot be attributed to the selected ${side}.`
      : 'Opposite-side prints occur at this exact price; a single resting-side comparison is unavailable.');
    executable = false;
  }
  const relevant = side === 'bid' ? wider.sell : wider.buy;
  if (relevant === null || compareDepth(relevant, '0') <= 0) {
    reason(`No positive observed ${side === 'bid' ? 'sell' : 'buy'} print quantity ${grouped ? 'inside this native price bin' : 'at this exact price'}.`);
    executable = false;
  }
  if (wider.prints.some(print => compareDepth(print.size, '0') < 0)) {
    reason('Invalid observed execution quantity; residual unavailable.');
    executable = false;
  }
  return { target, side, grouped, high, points, before, after, narrow, wider, boundary, change,
    residual: executable ? addExact(change!, relevant!) : null, reasons: [...reasons] };
}
