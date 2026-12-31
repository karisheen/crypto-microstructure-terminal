import { compareDepth, depthFraction } from '../depth-ladder-model';
import { addExact } from '../history/flow-bins';
import type { Bin, Depth, Series } from './model';

export type BookSide = 'bid' | 'ask';
export interface DepthRow { side: BookSide; price: string; size: string; key: string }
export interface DepthSample {
  book: Depth;
  id: string;
  rows: readonly DepthRow[];
  bid: string | null;
  ask: string | null;
  imbalance: number | null;
  imbalanceReason: string | null;
  band: { value: number | null; reason: string | null; bid: string | null; ask: string | null; low?: string; high?: string };
  lookup: ReadonlyMap<string, DepthRow>;
  omitted: number;
}
export interface DepthMapModel {
  samples: readonly DepthSample[];
  omitted: number;
  maximum: string;
  low: string | null;
  high: string | null;
}

export type ResolveDepth = (series: Series) => DepthMapModel;

/** Keep only this admitted series' projection; every other prefix is independent. */
export function makeDepthProjection(owner: Series): ResolveDepth {
  let projected: DepthMapModel | undefined;
  return request => request === owner
    ? (projected ??= depthMapModel(owner))
    : depthMapModel(request);
}

const SAMPLE_LIMIT = 48;
const SIDE_LIMIT = 96;
const NATIVE_SIDE_LIMIT = 128;
const negative = (value: string): string => value.startsWith('-') ? value.slice(1) : `-${value.replace(/^\+/, '')}`;
export const depthScope = (series: Series): string => JSON.stringify([series.key, series.symbol, series.quote, series.source, series.basis, series.step]);
export const depthIntervalKey = (bin: Bin | null): string => bin ? `${bin.start}:${bin.end}:${bin.segment ?? ''}` : '';

/** Economic ratios use exact signed subtraction, never the quantized pixel projector. */
function imbalance(bid: string, ask: string): number | null {
  const total = addExact(bid, ask);
  if (compareDepth(total, '0') <= 0) return null;
  const difference = addExact(bid, negative(ask));
  if (difference === '0') return 0;
  const magnitude = difference.replace(/^-/, '');
  const scientific = (value: string) => {
    const [whole, fraction = ''] = value.split('.');
    const digits = `${whole}${fraction}`.replace(/^0+/, '');
    const head = digits.slice(0, 16);
    return { mantissa: Number(head) / 10 ** (head.length - 1), exponent: digits.length - fraction.length - 1 };
  };
  const a = scientific(magnitude), b = scientific(total);
  return (difference.startsWith('-') ? -1 : 1) * Number(`${a.mantissa / b.mantissa}e${a.exponent - b.exponent}`);
}

function scaled(value: string, coefficient: bigint, places: number): string {
  const [whole, fraction = ''] = addExact(value, '0').split('.');
  return addExact(`${BigInt(`${whole}${fraction}`) * coefficient}e-${fraction.length + places}`, '0');
}

function gridReason(book: Depth, step: string): string | null {
  const grid = book.grid;
  if (!grid) return 'grid coverage unavailable';
  if (grid.partial) return 'incomplete grid cells';
  const count = addExact(grid.high, negative(grid.low));
  for (const levels of [book.bids, book.asks]) {
    const prices = new Set(levels.map(([price]) => addExact(price, '0')));
    if (prices.size !== levels.length || compareDepth(scaled(step, BigInt(prices.size), 0), count) !== 0) return 'incomplete grid cells';
    let price = grid.low;
    for (let index = 0; index < prices.size; index++, price = addExact(price, step)) {
      if (!prices.has(addExact(price, '0'))) return 'incomplete grid cells';
    }
  }
  return null;
}

function fixedBand(book: Depth, series: Series): DepthSample['band'] {
  const unavailable = (reason: string): DepthSample['band'] => ({ value: null, reason, bid: null, ask: null });
  if (series.step !== null) {
    if (!book.band) return unavailable('exact native band evidence unavailable');
    if (book.band === 'uncovered') return unavailable('observed edges do not reach both band boundaries');
    if (book.band === 'work_limit') return unavailable('existing depth work quota reached');
    const { bid_base: bid, ask_base: ask } = book.band;
    const value = imbalance(bid, ask);
    return { value, reason: value === null ? 'zero total size' : null, bid, ask };
  }
  // Only the exact Reservoir projection has the requisite top-20 snapshot semantics.
  if (series.basis !== 'utc' || !series.key.startsWith('["reservoir",')) return unavailable('exact Reservoir snapshot evidence unavailable');
  if (!book.bids.length || !book.asks.length) return unavailable('one or both observed sides absent');
  const bids = book.bids.map(([price]) => price), asks = book.asks.map(([price]) => price);
  const bestBid = bids.reduce((a, b) => compareDepth(a, b) > 0 ? a : b);
  const bestAsk = asks.reduce((a, b) => compareDepth(a, b) < 0 ? a : b);
  if (compareDepth(bestBid, bestAsk) >= 0) return unavailable('crossed or locked book');
  const midpoint = scaled(addExact(bestBid, bestAsk), 5n, 1);
  const radius = scaled(midpoint, 1n, 4);
  const low = addExact(midpoint, negative(radius)), high = addExact(midpoint, radius);
  if (!bids.some(price => compareDepth(price, low) <= 0) || !asks.some(price => compareDepth(price, high) >= 0)) {
    return { ...unavailable('observed edges do not reach both band boundaries'), low, high };
  }
  const sum = (levels: Depth['bids']) => levels.reduce((total, [price, size]) =>
    compareDepth(price, low) >= 0 && compareDepth(price, high) <= 0 ? addExact(total, size) : total, '0');
  const bid = sum(book.bids), ask = sum(book.asks), value = imbalance(bid, ask);
  return { value, reason: value === null ? 'zero total size' : null, bid, ask, low, high };
}

/** Only delivered samples inside the prefix; an equal-time re-delivery is not a new observation. */
export function depthMapModel(series: Series): DepthMapModel {
  const ordered = series.books.filter(book => book.t >= series.start && book.t < series.end && book.observed < series.end)
    .sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 : a.observed < b.observed ? -1 : a.observed > b.observed ? 1 : 0);
  const unique: Depth[] = [];
  for (const book of ordered) {
    const previous = unique.at(-1);
    if (previous && previous.t === book.t && previous.observed === book.observed && previous.ref === book.ref && previous.segment === book.segment) continue;
    unique.push(book);
  }
  let maximum = '0', low: string | null = null, high: string | null = null;
  const sideLimit = series.step === null ? SIDE_LIMIT : NATIVE_SIDE_LIMIT;
  const samples = unique.slice(-SAMPLE_LIMIT).map(book => {
    const rows: DepthRow[] = [];
    const lookup = new Map<string, DepthRow>();
    let bid: string | null = null, ask: string | null = null;
    for (const side of ['bid', 'ask'] as const) {
      const levels = side === 'bid' ? book.bids : book.asks;
      let total: string | null = null;
      for (let index = 0; index < levels.length; index++) {
        const [price, size] = levels[index]!;
        // Totals describe all admitted evidence, independently of the bounded drawing.
        total = addExact(total ?? '0', size);
        if (index >= sideLimit) continue;
        const key = `${side}:${addExact(price, '0')}`;
        const row = { side, price, size, key };
        rows.push(row);
        // Preserve the first observed equivalent price, matching same-price inspection.
        if (!lookup.has(key)) lookup.set(key, row);
        if (compareDepth(size, maximum) > 0) maximum = size;
        if (low === null || compareDepth(price, low) < 0) low = price;
        if (high === null || compareDepth(price, high) > 0) high = price;
      }
      if (side === 'bid') bid = total; else ask = total;
    }
    rows.sort((a, b) => compareDepth(b.price, a.price) || a.side.localeCompare(b.side));
    const coverageReason = series.step === null ? null : gridReason(book, series.step);
    const value = !coverageReason && bid !== null && ask !== null ? imbalance(bid, ask) : null;
    return { book, id: `${book.t}:${book.observed}:${book.segment}:${book.ref}`, rows, lookup, bid, ask,
      imbalance: value, imbalanceReason: coverageReason ?? (bid === null || ask === null ? 'one or both observed sides absent' : value === null ? 'zero total size' : null),
      band: fixedBand(book, series),
      omitted: Math.max(0, book.bids.length - sideLimit) + Math.max(0, book.asks.length - sideLimit) };
  });
  return { samples, omitted: Math.max(0, unique.length - SAMPLE_LIMIT), maximum, low, high };
}

/** Latest observed sample strictly before the bucket's prefix-clipped end. No forward fill. */
export function priorDepthSample(model: DepthMapModel, series: Series, selected: Bin | null): number {
  if (selected && (selected.end <= series.start || selected.start >= series.end)) return -1;
  const cutoff = selected && selected.end < series.end ? selected.end : series.end;
  for (let index = model.samples.length - 1; index >= 0; index--) {
    const book = model.samples[index]!.book;
    if (book.t >= cutoff || book.observed >= cutoff) continue;
    return index;
  }
  return -1;
}

/** A native display step is a half-open price bin, not an exact exchange price. */
export function depthPriceLabel(series: Series, price: string): string {
  return series.step === null ? price : `[${price}, ${addExact(price, series.step)})`;
}

/** Price inspection never changes the shared interval, even for an older book. */
export function depthSelectionBin(selected: Bin | null, linked: Bin | undefined, priceOnly: boolean): Bin | null {
  return priceOnly ? selected : linked ?? null;
}

export interface DepthCellGeometry {
  row: DepthRow;
  x: number;
  y: number;
  width: number;
  height: number;
  fraction: number;
}

/** Reserve a complete 120px column beside the axis before using the split inspector. */
export function depthStackInspection(width: number, left: number): boolean {
  const inspector = Math.min(360, Math.max(280, width * 0.28));
  return width - inspector < left + 120;
}

/** Half-open sample window with one column of overscan; the axis may scroll on tiny plots. */
export function depthColumnWindow(count: number, left: number, column: number,
  viewport: { width: number; scrollLeft: number; stickyAxis?: boolean } | null) {
  // Static rendering has no viewport: retain every supplied sample and its evidence.
  if (viewport === null) return { start: 0, end: count };
  if (count === 0 || viewport.width <= 0) return { start: 0, end: 0 };
  const maximum = Math.max(0, left + count * column + 14 - viewport.width);
  const scroll = Math.max(0, Math.min(maximum, viewport.scrollLeft));
  if (viewport.stickyAxis === false && scroll + viewport.width <= left) return { start: 0, end: 0 };
  if (viewport.stickyAxis !== false && viewport.width <= left) return { start: 0, end: 0 };
  const first = Math.max(0, Math.min(count, Math.floor((scroll - (viewport.stickyAxis === false ? left : 0)) / column)));
  const end = Math.max(0, Math.min(count, Math.ceil((scroll + viewport.width - left) / column)));
  return { start: Math.max(0, first - 1), end: Math.min(count, end + 1) };
}

/** Compute exact-decimal projections once per model, not on shared interval changes. */
export function depthGeometry(model: DepthMapModel) {
  // Equivalent decimal spellings share a position; otherwise their zero spacing
  // would collapse hit targets even though they identify the same exact price.
  const canonical = new Map<string, string>();
  for (const sample of model.samples) for (const row of sample.rows) {
    if (!canonical.has(row.price)) canonical.set(row.price, row.key.slice(row.side.length + 1));
  }
  const prices = [...new Set(canonical.values())].sort(compareDepth);
  const left = Math.max(94, ...prices.map(price => price.length * 6.5 + 20));
  const top = 44, bottom = top + Math.max(230, Math.min(1600, prices.length * 4));
  const column = 156, width = left + Math.max(1, model.samples.length) * column + 14;
  const positions = new Map(prices.map(price => [price, model.low !== null && model.high !== null
    ? top + depthPricePosition(price, model.low, model.high) * (bottom - top) : top]));
  const heights = new Map(prices.map((price, index) => {
    const center = positions.get(price)!;
    const before = prices[index - 1], after = prices[index + 1];
    const spacing = Math.min(before === undefined ? Infinity : Math.abs(center - positions.get(before)!),
      after === undefined ? Infinity : Math.abs(center - positions.get(after)!));
    return [price, Math.min(5, spacing * 0.8)];
  }));
  const axis: { price: string; y: number }[] = [];
  let last = -Infinity;
  for (let index = prices.length - 1; index >= 0; index--) {
    const price = prices[index]!;
    const y = positions.get(price)!;
    if (y - last < 28) continue;
    axis.push({ price, y });
    last = y;
  }
  const cells: DepthCellGeometry[][] = model.samples.map((sample, index) => sample.rows.map(row => ({
    row, x: left + index * column + (row.side === 'bid' ? 12 : column / 2 + 3),
    y: positions.get(canonical.get(row.price)!)! - heights.get(canonical.get(row.price)!)! / 2,
    width: column / 2 - 15, height: heights.get(canonical.get(row.price)!)!,
    fraction: depthFraction(row.size, model.maximum) ?? 0,
  })));
  return { left, top, bottom, column, width, height: bottom + 65, axis, cells };
}
/** Bounded local-origin projection keeps adjacent large exact prices distinct. */
export function depthPricePosition(price: string, low: string, high: string): number {
  if (compareDepth(low, high) === 0) return 0.5;
  return depthFraction(addExact(high, negative(price)), addExact(high, negative(low))) ?? 0.5;
}

export function moveDepthSelection(index: number, length: number, key: string): number {
  if (!length) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  return Math.max(0, Math.min(length - 1, index + (key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1)));
}

export interface DepthRebound {
  sizes: readonly [string, string, string];
  books: readonly [Depth, Depth, Depth];
}

/** Descriptive decrease then increase at three consecutive comparable observations only. */
export function depthRebound(model: DepthMapModel, index: number, row: DepthRow): DepthRebound | null {
  if (index < 2 || index >= model.samples.length) return null;
  const a = model.samples[index - 2], b = model.samples[index - 1], c = model.samples[index];
  if (!a || !b || !c || !a.book.segment || a.book.segment !== b.book.segment || b.book.segment !== c.book.segment
    || a.book.t >= b.book.t || b.book.t >= c.book.t
    || a.book.observed >= b.book.observed || b.book.observed >= c.book.observed) return null;
  const quantities = [a, b, c].map(sample => sample.lookup.get(row.key)?.size);
  const [first, middle, last] = quantities;
  if (first === undefined || middle === undefined || last === undefined
    || compareDepth(middle, first) >= 0 || compareDepth(last, middle) <= 0) return null;
  return { sizes: [first, middle, last], books: [a.book, b.book, c.book] };
}
