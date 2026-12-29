import { addExact } from '../history/flow-bins';
import type { Bin, Series } from './model';

export interface FootprintCell {
  readonly buy: string;
  readonly sell: string;
  readonly unknown: string;
  readonly volume: string;
  readonly delta: string;
  readonly count: number;
  readonly knownCount: number;
  readonly strength: number;
}

export interface FootprintRow {
  readonly low: string;
  readonly high: string;
  readonly profile: FootprintCell;
}

export interface FootprintColumn {
  readonly bin: Bin;
  readonly cells: readonly FootprintCell[];
  readonly pocRows: readonly number[];
  readonly maximum: string;
}

export interface FootprintGrid {
  readonly rows: readonly FootprintRow[];
  readonly columns: readonly FootprintColumn[];
  readonly step: string;
  readonly tick: string;
  readonly multiplier: string;
  readonly coarsened: boolean;
  readonly profileMaximum: string;
  readonly pocRows: readonly number[];
}

interface Decimal { value: bigint; places: number }
interface Amount { buy: bigint; sell: bigint; unknown: bigint; count: number; knownCount: number }

const MAX_ROWS = 96;
const MAX_COLUMNS = 120;
const EMPTY: FootprintCell = Object.freeze({ buy: '0', sell: '0', unknown: '0', volume: '0', delta: '0', count: 0, knownCount: 0, strength: 0 });

function decimal(text: string): Decimal {
  // Reuse the historical exact-decimal parser, including exponent support.
  const normalized = addExact(text, '0');
  const point = normalized.indexOf('.');
  return { value: BigInt(normalized.replace('.', '')), places: point < 0 ? 0 : normalized.length - point - 1 };
}

function units(value: Decimal, places: number): bigint {
  return value.value * 10n ** BigInt(places - value.places);
}

function text(value: bigint, places: number): string {
  const sign = value < 0n ? '-' : '';
  const digits = (value < 0n ? -value : value).toString().padStart(places + 1, '0');
  if (!places) return sign + digits;
  const fraction = digits.slice(-places).replace(/0+$/, '');
  return `${sign}${digits.slice(0, -places)}${fraction ? `.${fraction}` : ''}`;
}

function floor(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return value < 0n && value % divisor !== 0n ? quotient - 1n : quotient;
}

function niceMultiplier(minimum: bigint): bigint {
  let magnitude = 1n;
  while (magnitude * 10n < minimum) magnitude *= 10n;
  for (const factor of [1n, 2n, 5n, 10n]) {
    if (factor * magnitude >= minimum) return factor * magnitude;
  }
  return magnitude * 10n;
}

function volume(amount: Amount): bigint {
  return amount.buy + amount.sell + amount.unknown;
}

function cell(amount: Amount | undefined, places: number, maximum: bigint): FootprintCell {
  if (!amount) return EMPTY;
  const total = volume(amount);
  return {
    buy: text(amount.buy, places), sell: text(amount.sell, places), unknown: text(amount.unknown, places),
    volume: text(total, places), delta: text(amount.buy - amount.sell, places), count: amount.count, knownCount: amount.knownCount,
    strength: maximum > 0n ? Number(total * 1000n / maximum) / 1000 : 0,
  };
}

/** Seven-character plot labels, rounded without floating-point loss or false zero.
 * Exact quantities remain available in cell inspection.
 */
export function formatFootprintQty(value: string): string {
  const normalized = addExact(value, '0');
  if (normalized.length <= 7) return normalized;
  const sign = normalized.startsWith('-') ? '-' : '';
  const absolute = sign ? normalized.slice(1) : normalized;
  const point = absolute.indexOf('.');
  const digits = absolute.replace('.', '');
  const first = digits.search(/[1-9]/);
  if (first < 0) return '0';
  const exponent = (point < 0 ? digits.length : point) - first - 1;
  const significant = digits.slice(first);
  for (let precision = 6; precision >= 1; precision--) {
    let rounded = BigInt(significant.slice(0, precision).padEnd(precision, '0'));
    if (Number(significant[precision] ?? '0') >= 5) rounded++;
    let power = exponent;
    if (rounded.toString().length > precision) { rounded /= 10n; power++; }
    const suffixPower = power >= 3 && power < 15 ? Math.floor(power / 3) * 3 : 0;
    let label: string;
    if (suffixPower || (power >= -3 && power < 3)) {
      const places = precision - 1 - power + suffixPower;
      label = places >= 0 ? text(rounded, places) : rounded.toString() + '0'.repeat(-places);
      if (suffixPower) label += ['', 'K', 'M', 'B', 'T'][suffixPower / 3];
    } else {
      label = `${text(rounded, precision - 1)}e${power}`;
    }
    if (sign.length + label.length <= 7 || precision === 1) return sign + label;
  }
  return normalized;
}

/** A display fraction only; quantities and comparisons never use floating point. */
export function footprintFraction(numerator: string, denominator: string): number {
  const a = decimal(numerator), b = decimal(denominator);
  const places = Math.max(a.places, b.places);
  const n = units(a, places), d = units(b, places);
  return d > 0n && n > 0n ? Number((n < d ? n : d) * 10000n / d) / 10000 : 0;
}

/** Exact [low, high) price aggregation. Latest 120 columns × at most 96 rows.
 * Auto grouping fits the observed span; manual grouping is coarsened only at the hard row bound.
 * Empty time and price intervals remain explicit, and every tied positive-volume POC survives.
 */
export function buildFootprint(
  series: Series,
  bins: readonly Bin[],
  options: { rows?: number; group?: number } = {},
): FootprintGrid {
  const visible = bins.length > MAX_COLUMNS ? bins.slice(-MAX_COLUMNS) : bins;
  const prices = new Map<string, Decimal>();
  const quantities = new Map<string, Decimal>();
  const suppliedTick = series.step === null ? null : decimal(series.step);
  let pricePlaces = Math.max(0, suppliedTick?.places ?? 0), quantityPlaces = 0;
  const observed = (bin: Bin, t: bigint) => t >= bin.start && t < bin.end && t >= series.start && t < series.end;
  for (const bin of visible) {
    for (const print of bin.prints) {
      if (!observed(bin, print.t)) continue;
      if (!prices.has(print.price)) {
        const value = decimal(print.price);
        prices.set(print.price, value);
        pricePlaces = Math.max(pricePlaces, value.places);
      }
      if (!quantities.has(print.size)) {
        const value = decimal(print.size);
        quantities.set(print.size, value);
        quantityPlaces = Math.max(quantityPlaces, value.places);
      }
    }
  }
  let low: bigint | null = null, high: bigint | null = null;
  for (const value of prices.values()) {
    const price = units(value, pricePlaces);
    if (low === null || price < low) low = price;
    if (high === null || price > high) high = price;
  }
  const tick = suppliedTick && suppliedTick.value > 0n ? units(suppliedTick, pricePlaces) : 1n;
  if (low === null || high === null) return {
    rows: [], columns: visible.map(bin => ({ bin, cells: [], pocRows: [], maximum: '0' })),
    step: text(tick, pricePlaces), tick: text(tick, pricePlaces), multiplier: '1',
    coarsened: false, profileMaximum: '0', pocRows: [],
  };
  const requestedRows = options.rows ?? 18;
  const target = Number.isFinite(requestedRows) ? Math.max(2, Math.min(MAX_ROWS, Math.floor(requestedRows))) : 18;
  const manual = options.group !== undefined && Number.isSafeInteger(options.group) && options.group > 0;
  const requested = manual ? BigInt(options.group!) : 1n;
  const limit = manual ? MAX_ROWS : target;
  const baseRows = floor(high, tick) - floor(low, tick) + 1n;
  const minimum = (baseRows + BigInt(limit) - 1n) / BigInt(limit);
  let multiplier = manual && requested >= minimum ? requested : niceMultiplier(minimum);
  let step = tick * multiplier;
  let first = floor(low, step), last = floor(high, step);
  while (last - first + 1n > BigInt(limit)) {
    multiplier = niceMultiplier(multiplier + 1n);
    step = tick * multiplier;
    first = floor(low, step);
    last = floor(high, step);
  }
  const rowCount = Number(last - first + 1n);
  const profiles: (Amount | undefined)[] = new Array(rowCount);
  let maximum = 0n;
  const amounts = visible.map(bin => {
    const cells: (Amount | undefined)[] = new Array(rowCount);
    for (const print of bin.prints) {
      if (!observed(bin, print.t)) continue;
      const price = units(prices.get(print.price)!, pricePlaces);
      const row = Number(last - floor(price, step));
      const size = units(quantities.get(print.size)!, quantityPlaces);
      const amount = cells[row] ?? (cells[row] = { buy: 0n, sell: 0n, unknown: 0n, count: 0, knownCount: 0 });
      const profile = profiles[row] ?? (profiles[row] = { buy: 0n, sell: 0n, unknown: 0n, count: 0, knownCount: 0 });
      amount[print.side] += size;
      profile[print.side] += size;
      amount.count++;
      profile.count++;
      if (print.side !== 'unknown') { amount.knownCount++; profile.knownCount++; }
      const total = volume(amount);
      if (total > maximum) maximum = total;
    }
    return cells;
  });
  let profileMaximum = 0n;
  for (const amount of profiles) if (amount && volume(amount) > profileMaximum) profileMaximum = volume(amount);
  const pocRows: number[] = [];
  const rows = Array.from({ length: rowCount }, (_, row) => {
    const amount = profiles[row];
    if (amount && profileMaximum > 0n && volume(amount) === profileMaximum) pocRows.push(row);
    const edge = (last - BigInt(row)) * step;
    return { low: text(edge, pricePlaces), high: text(edge + step, pricePlaces), profile: cell(amount, quantityPlaces, profileMaximum) };
  });
  const columns = visible.map((bin, column) => {
    const cells = amounts[column]!;
    let columnMaximum = 0n;
    for (const amount of cells) if (amount && volume(amount) > columnMaximum) columnMaximum = volume(amount);
    const columnPoc: number[] = [];
    return {
      bin,
      cells: Array.from({ length: rowCount }, (_, row) => {
        const amount = cells[row];
        if (amount && columnMaximum > 0n && volume(amount) === columnMaximum) columnPoc.push(row);
        return cell(amount, quantityPlaces, maximum);
      }),
      pocRows: columnPoc,
      maximum: text(columnMaximum, quantityPlaces),
    };
  });
  return {
    rows, columns, step: text(step, pricePlaces), tick: text(tick, pricePlaces), multiplier: multiplier.toString(),
    coarsened: manual && multiplier > requested, profileMaximum: text(profileMaximum, quantityPlaces), pocRows,
  };
}
