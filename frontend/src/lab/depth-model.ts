import { compareDepth, depthFraction } from '../depth-ladder-model';
import { addExact } from '../history/flow-bins';
import type { Bin, Depth, Series } from './model';

export type BookSide = 'bid' | 'ask';
export interface DepthRow { side: BookSide; price: string; size: string }
export interface DepthSample {
  book: Depth;
  id: string;
  rows: readonly DepthRow[];
  bid: string | null;
  ask: string | null;
  imbalance: number | null;
  omitted: number;
}
export interface DepthMapModel {
  samples: readonly DepthSample[];
  omitted: number;
  maximum: string;
  low: string | null;
  high: string | null;
}

const SAMPLE_LIMIT = 48;
const SIDE_LIMIT = 96;
const NATIVE_SIDE_LIMIT = 128;
const negative = (value: string): string => value.startsWith('-') ? value.slice(1) : `-${value.replace(/^\+/, '')}`;
export const depthScope = (series: Series): string => JSON.stringify([series.key, series.symbol, series.quote, series.source, series.basis, series.step]);
export const depthIntervalKey = (bin: Bin | null): string => bin ? `${bin.start}:${bin.end}:${bin.segment ?? ''}` : '';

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
    let bid: string | null = null, ask: string | null = null;
    for (const side of ['bid', 'ask'] as const) {
      const levels = side === 'bid' ? book.bids : book.asks;
      let total: string | null = null;
      for (let index = 0; index < levels.length; index++) {
        const [price, size] = levels[index]!;
        // Totals describe all admitted evidence, independently of the bounded drawing.
        total = addExact(total ?? '0', size);
        if (index >= sideLimit) continue;
        rows.push({ side, price, size });
        if (compareDepth(size, maximum) > 0) maximum = size;
        if (low === null || compareDepth(price, low) < 0) low = price;
        if (high === null || compareDepth(price, high) > 0) high = price;
      }
      if (side === 'bid') bid = total; else ask = total;
    }
    rows.sort((a, b) => compareDepth(b.price, a.price) || a.side.localeCompare(b.side));
    const total = bid !== null && ask !== null ? addExact(bid, ask) : null;
    const share = total !== null && bid !== null ? depthFraction(bid, total) : null;
    return { book, id: `${book.t}:${book.observed}:${book.segment}:${book.ref}`, rows, bid, ask,
      imbalance: share === null ? null : 2 * share - 1,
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

/** Compute exact-decimal projections once per model, not on shared interval changes. */
export function depthGeometry(model: DepthMapModel) {
  const prices = [...new Set(model.samples.flatMap(sample => sample.rows.map(row => row.price)))].sort(compareDepth);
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
    y: positions.get(row.price)! - heights.get(row.price)! / 2,
    width: column / 2 - 15, height: heights.get(row.price)!,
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
  const quantities = [a, b, c].map(sample => sample.rows.find(candidate => candidate.side === row.side && compareDepth(candidate.price, row.price) === 0)?.size);
  const [first, middle, last] = quantities;
  if (first === undefined || middle === undefined || last === undefined
    || compareDepth(middle, first) >= 0 || compareDepth(last, middle) <= 0) return null;
  return { sizes: [first, middle, last], books: [a.book, b.book, c.book] };
}
