import { compareDepth } from '../depth-ladder-model';
import { addExact } from '../history/flow-bins';
import type { Bin, Print, Side } from './model';

export interface TapeLevel { price: string; volume: string; buy: string; sell: string; unknown: string; prints: readonly Print[] }
export interface TapeGroup { t: bigint; volume: string; buy: string; sell: string; unknown: string; max: string; levels: readonly TapeLevel[]; prints: readonly Print[] }
export interface TapeSummary { groups: readonly TapeGroup[]; largest: TapeGroup | null; median: string | null; p90: string | null; max: string | null; printsPerSecond: string | null; buyPerSecond: string | null; sellPerSecond: string | null }
export type TapeMode = 'groups' | 'prints';
export interface TapeFilter { mode: TapeMode; side: Side | 'all'; minimum: string; band?: { low: string; high: string } | null }
export interface TapeRow { group: TapeGroup; print: Print | null; ordinal: number | null }
export interface TapeResult { rows: readonly TapeRow[]; count: number; volume: string; invalid: boolean }
/** Ordinal is source enumeration within an exact timestamp, not venue sequence. */
export interface TapePin { t: bigint; price?: string; ordinal?: number }

interface Decimal { value: bigint; places: number }
interface Amount { buy: bigint; sell: bigint; unknown: bigint; prints: Print[] }
interface Level extends Amount { price: string }
interface Group extends Amount { t: bigint; max: bigint; levels: Map<string, Level> }

const INPUT_LIMIT = 2048;
const NS = 1_000_000_000n;

function normalize(value: string): string {
  // Check before regex/BigInt work in the shared parser. Its scale bound is 1000.
  if (value.length > INPUT_LIMIT) throw new Error('Tape decimal exceeds display bounds');
  return addExact(value, '0');
}

/** Only canonical, already bounded source values or their exact sums enter here. */
function decimal(value: string): Decimal {
  const point = value.indexOf('.');
  return { value: BigInt(point < 0 ? value : value.slice(0, point) + value.slice(point + 1)), places: point < 0 ? 0 : value.length - point - 1 };
}

function text(value: bigint, places: number): string {
  if (value === 0n) return '0';
  const sign = value < 0n ? '-' : '';
  const digits = (value < 0n ? -value : value).toString().padStart(places + 1, '0');
  if (places === 0) return sign + digits;
  const fraction = digits.slice(-places).replace(/0+$/, '');
  return `${sign}${digits.slice(0, -places)}${fraction ? `.${fraction}` : ''}`;
}

function units(value: Decimal, places: number): bigint {
  return value.value * 10n ** BigInt(places - value.places);
}

function atLeast(value: string, minimum: Decimal): boolean {
  const amount = decimal(value);
  const places = Math.max(amount.places, minimum.places);
  return units(amount, places) >= units(minimum, places);
}

function accumulate(amount: Amount, print: Print, size: bigint): void {
  amount[print.side] += size;
  amount.prints.push(print);
}

function totals(amount: Amount, places: number): Omit<TapeLevel, 'price'> {
  return {
    volume: text(amount.buy + amount.sell + amount.unknown, places), buy: text(amount.buy, places), sell: text(amount.sell, places),
    unknown: text(amount.unknown, places), prints: amount.prints,
  };
}

/** Preserve terminating rates; label six-place truncation of repeating rates. */
function rate(value: bigint, places: number, duration: bigint): string {
  if (value === 0n) return '0';
  const numerator = value * NS;
  // Supported 5/10/15/30s widths need at most one extra decimal place
  // whenever division terminates (the factor of three must cancel).
  const exact = numerator * 10n;
  if (exact % duration === 0n) return text(exact / duration, places + 1);
  const displayed = numerator * 1_000_000n / (duration * 10n ** BigInt(places));
  return displayed === 0n ? '<0.000001' : `≈${text(displayed, 6)}`;
}

export function summarizeTape(bin: Bin): TapeSummary {
  const quantities: Decimal[] = [];
  let places = 0;
  for (const print of bin.prints) {
    const quantity = decimal(normalize(print.size));
    quantities.push(quantity);
    places = Math.max(places, quantity.places);
  }

  const byTime = new Map<bigint, Group>();
  const prices = new Map<string, string>();
  let buy = 0n, sell = 0n, unknown = false;
  for (let index = 0; index < bin.prints.length; index++) {
    // The bounded index exists in both arrays: one quantity was added per print.
    const print = bin.prints[index]!;
    const quantity = quantities[index]!;
    const size = units(quantity, places);
    // Reuse the quantity array for order statistics instead of copying prints.
    quantity.value = size;
    let group = byTime.get(print.t);
    if (!group) {
      group = { t: print.t, buy: 0n, sell: 0n, unknown: 0n, max: size, prints: [], levels: new Map() };
      byTime.set(print.t, group);
    }
    accumulate(group, print, size);
    if (size > group.max) group.max = size;
    let price = prices.get(print.price);
    if (price === undefined) {
      price = normalize(print.price);
      prices.set(print.price, price);
    }
    let level = group.levels.get(price);
    if (!level) {
      level = { price, buy: 0n, sell: 0n, unknown: 0n, prints: [] };
      group.levels.set(price, level);
    }
    accumulate(level, print, size);
    if (print.side === 'buy') buy += size;
    else if (print.side === 'sell') sell += size;
    else unknown = true;
  }

  const groups: TapeGroup[] = [];
  let largest: TapeGroup | null = null, largestVolume = 0n;
  for (const group of byTime.values()) {
    const levels = [...group.levels.values()];
    // Original spellings stay inside the shared parser's input-byte bound even
    // when exponent expansion makes the canonical price longer than its input.
    // Every level has its creating print accumulated before it reaches this sort.
    levels.sort((left, right) => compareDepth(right.prints[0]!.price, left.prints[0]!.price));
    const result: TapeGroup = {
      t: group.t, ...totals(group, places), max: text(group.max, places),
      levels: levels.map(level => ({ price: level.price, ...totals(level, places) })),
    };
    groups.push(result);
    const size = group.buy + group.sell + group.unknown;
    if (largest === null || size > largestVolume || size === largestVolume && group.t < largest.t) {
      largest = result;
      largestVolume = size;
    }
  }
  groups.sort((left, right) => left.t === right.t ? 0 : left.t > right.t ? -1 : 1);
  quantities.sort((left, right) => left.value === right.value ? 0 : left.value < right.value ? -1 : 1);
  const count = quantities.length;
  const duration = bin.end - bin.start;
  const eligible = count > 0 && bin.closed && bin.segment !== null && duration > 0n;
  return {
    groups, largest,
    // With count > 0, each nearest-rank index lies in [0, count - 1].
    median: count ? text(quantities[Math.ceil(count / 2) - 1]!.value, places) : null,
    p90: count ? text(quantities[Math.ceil(count * 9 / 10) - 1]!.value, places) : null,
    max: count ? text(quantities[count - 1]!.value, places) : null,
    printsPerSecond: eligible ? rate(BigInt(count), 0, duration) : null,
    buyPerSecond: eligible && !unknown ? rate(buy, places, duration) : null,
    sellPerSecond: eligible && !unknown ? rate(sell, places, duration) : null,
  };
}

type ExecutionFilter = Pick<TapeFilter, 'side' | 'band'>;

function matchesExecution(print: Print, { side, band }: ExecutionFilter): boolean {
  return (side === 'all' || print.side === side)
    && (!band || compareDepth(print.price, band.low) >= 0 && compareDepth(print.price, band.high) < 0);
}

/** Rows have already passed the minimum in their own unit. A retained group
 * can qualify via a different execution than the pinned record or price. */
export function resolveTapePin(rows: readonly TapeRow[], pin: TapePin, filter: ExecutionFilter) {
  const selected = (print: Print, ordinal: number) => (pin.ordinal === undefined || pin.ordinal === ordinal)
    && (pin.price === undefined || compareDepth(pin.price, print.price) === 0);
  const index = rows.findIndex(row => row.group.t === pin.t && (!row.print || selected(row.print, row.ordinal!)));
  const row = rows[index];
  if (row?.print === null && (pin.ordinal !== undefined || pin.price !== undefined)
    && (filter.side !== 'all' || filter.band)
    && !row.group.prints.some((print, ordinal) => selected(print, ordinal) && matchesExecution(print, filter))) {
    return { index, via: row.group.prints.find(print => matchesExecution(print, filter)) };
  }
  return { index, via: undefined };
}

export function filterTape(summary: TapeSummary, filter: TapeFilter): TapeResult {
  if (filter.minimum.length > INPUT_LIMIT) return { rows: [], count: 0, volume: '0', invalid: true };
  const input = filter.minimum.trim();
  const point = input.indexOf('.');
  if (input && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(input) || point >= 0 && input.length - point - 1 > 1000) {
    return { rows: [], count: 0, volume: '0', invalid: true };
  }
  const minimum = input ? decimal(addExact(input.startsWith('.') ? `0${input}` : input, '0')) : null;
  const matches = (print: Print) => matchesExecution(print, filter);
  const rows: TapeRow[] = [];
  let count = 0, total = '0';
  for (const group of summary.groups) {
    if (filter.mode === 'groups') {
      if (minimum && !atLeast(group.volume, minimum) || !group.prints.some(matches)) continue;
      rows.push({ group, print: null, ordinal: null });
      count += group.prints.length;
      total = addExact(total, group.volume);
    } else {
      for (let ordinal = 0; ordinal < group.prints.length; ordinal++) {
        const print = group.prints[ordinal]!; // Bounded source ordinal; filtering never mutates prints.
        if (!matches(print) || minimum && !atLeast(normalize(print.size), minimum)) continue;
        rows.push({ group, print, ordinal });
        count++;
        total = addExact(total, print.size);
      }
    }
  }
  return { rows, count, volume: total, invalid: false };
}

export function tapeShare(part: string, whole: string): string {
  // Totals can be longer than source inputs after bounded exponent expansion
  // and summation. Still bound parsing before invoking the shared helper.
  if (part.length > 4096 || whole.length > 4096) throw new Error('Tape share exceeds display bounds');
  const a = decimal(addExact(part, '0')), b = decimal(addExact(whole, '0'));
  const places = Math.max(a.places, b.places);
  const numerator = units(a, places), denominator = units(b, places);
  if (denominator === 0n) return '—';
  if (numerator === 0n) return '0%';
  if (numerator === denominator) return '100%';
  const scaled = numerator * 10_000n;
  if (numerator > 0n && scaled < denominator) return '<0.01%';
  if (numerator < denominator && scaled > denominator * 9999n) return '>99.99%';
  const rounded = (scaled + denominator / 2n) / denominator;
  return `${text(rounded, 2)}%`;
}
