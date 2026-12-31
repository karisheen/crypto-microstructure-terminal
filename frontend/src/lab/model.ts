import type { Reference, VisualColumn } from '../api';

export type Side = 'buy' | 'sell' | 'unknown';
/** segment is the browser eligibility key; gridSegment is the native grid's continuity digest, not an event segment. */
export interface Print { t: bigint; price: string; size: string; side: Side; segment: string; gridSegment?: string; asof?: Reference }
export interface Depth { t: bigint; observed: bigint; segment: string; bids: readonly (readonly [string, string, number?])[]; asks: readonly (readonly [string, string, number?])[]; ref: string; grid?: { low: string; high: string; bestBid: string | null; bestAsk: string | null; partial: boolean }; band?: VisualColumn['depth_1bp'] }
export interface Series { key: string; symbol: string; base?: string; quote: string; source: string; basis: 'utc' | 'mono'; start: bigint; end: bigint; coverageEnd?: bigint; prints: readonly Print[]; books: readonly Depth[]; warnings: readonly string[]; step: string | null; observedStart?: bigint; flowGaps?: readonly (readonly [bigint, bigint])[]; flowSegments?: readonly { t: bigint; segment: string }[]; depthFences?: readonly { t: bigint; reason: string }[] }
export interface Bin { start: bigint; end: bigint; closed: boolean; prints: readonly Print[]; buy: string; sell: string; unknown: string; volume: string; delta: string; cvd: string | null; cvdStart: bigint | null; cvdReason: 'extract_start' | 'window_start' | 'partial_start' | 'display_limit' | 'empty_bin' | 'prior_bin_empty' | 'unknown_side' | 'continuity_gap' | 'segment_change' | 'zero_volume' | null; vwap: string | null; finalTime: bigint | null; finalVwap: string | null; finalVolume: string | null; multiple: number | null; multipleThreshold?: 0 | 2 | 3 | 5; multipleNumerator?: bigint; multipleDenominator?: bigint; response: number | null; responseSubDisplay?: boolean; after: number | null; afterSubDisplay?: boolean; nextFromFinal: number | null; nextFromFinalSubDisplay?: boolean; burst: boolean; stalled: boolean; fading: boolean; segment: string | null }
export interface PlotProps { series: Series; bins: readonly Bin[]; selected: Bin | null; onSelect: (bin: Bin) => void }

interface Decimal { value: bigint; places: number }
interface Weighted { volume: Decimal; notional: Decimal }
interface Bucket extends Weighted {
  prints: Print[];
  buy: Decimal;
  sell: Decimal;
  unknown: Decimal;
  ambiguous: boolean;
  segment: string | null;
  rawSegment: string | null;
  mixed: boolean;
  gap: boolean;
  firstTime: bigint | null;
  lastTime: bigint | null;
  first: Weighted;
  last: Weighted;
  pricePlaces: number;
}

const ZERO: Decimal = { value: 0n, places: 0 };
const NS = 1_000_000_000n;

function decimal(text: string): Decimal {
  // Bound both the input and exponent before allocating any large bigint.
  if (text.length > 2048) throw new Error('Flow decimal exceeds display bounds');
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) throw new Error('Invalid flow decimal');
  const places = (match[3]?.length ?? 0) - Number(match[4] ?? 0);
  if (!Number.isSafeInteger(places) || Math.abs(places) > 1000) throw new Error('Flow decimal exceeds display bounds');
  const value = BigInt(`${match[1] === '-' ? '-' : ''}${match[2]}${match[3] ?? ''}`);
  return places < 0 ? { value: value * 10n ** BigInt(-places), places: 0 } : { value, places };
}

function add(a: Decimal, b: Decimal): Decimal {
  const places = Math.max(a.places, b.places);
  return { value: a.value * 10n ** BigInt(places - a.places) + b.value * 10n ** BigInt(places - b.places), places };
}
function negative(a: Decimal): Decimal { return { value: -a.value, places: a.places }; }
function multiply(a: Decimal, b: Decimal): Decimal { return { value: a.value * b.value, places: a.places + b.places }; }
function times(a: Decimal, n: bigint): Decimal { return { value: a.value * n, places: a.places }; }
function compare(a: Decimal, b: Decimal): number {
  const difference = add(a, negative(b)).value;
  return difference === 0n ? 0 : difference > 0n ? 1 : -1;
}
function absolute(a: Decimal): Decimal { return a.value < 0n ? negative(a) : a; }
function text(a: Decimal): string {
  if (a.value === 0n) return '0';
  const digits = absolute(a).value.toString().padStart(a.places + 1, '0');
  const fraction = a.places ? digits.slice(-a.places).replace(/0+$/, '') : '';
  return `${a.value < 0n ? '-' : ''}${a.places ? digits.slice(0, -a.places) : digits}${fraction ? `.${fraction}` : ''}`;
}

function quotient(a: Decimal, b: Decimal, places: number): string {
  const shift = places + b.places - a.places;
  const numerator = shift >= 0 ? a.value * 10n ** BigInt(shift) : a.value;
  const denominator = shift >= 0 ? b.value : b.value * 10n ** BigInt(-shift);
  return text({ value: numerator / denominator, places });
}

function ratio(a: Decimal, b: Decimal): number {
  if (!a.value) return 0;
  // Only dimensionless ratios cross into Number, after exact subtraction.
  const numerator = absolute(a).value.toString(), denominator = b.value.toString();
  const n = numerator.slice(0, 16), d = denominator.slice(0, 16);
  const exponent = numerator.length - denominator.length + b.places - a.places;
  const mantissa = (Number(n) / 10 ** (n.length - 1)) / (Number(d) / 10 ** (d.length - 1));
  const result = Number(`${mantissa}e${exponent}`);
  return (a.value < 0n ? -1 : 1) * Math.max(Number.MIN_VALUE, Math.min(Number.MAX_VALUE, result));
}

interface Movement { numerator: Decimal; denominator: Decimal }

function movement(first: Weighted, last: Weighted): Movement | null {
  if (first.volume.value <= 0n || last.volume.value <= 0n || first.notional.value <= 0n) return null;
  // Cross-multiply the two VWAPs: no rounded price ever enters a threshold.
  return {
    numerator: times(add(multiply(last.notional, first.volume), negative(multiply(first.notional, last.volume))), 10_000n),
    denominator: multiply(first.notional, last.volume),
  };
}

function subDisplay(change: Movement): boolean {
  return change.numerator.value !== 0n
    && compare(times(absolute(change.numerator), 10_000n), change.denominator) < 0;
}

function weighted(): Weighted { return { volume: ZERO, notional: ZERO }; }
function accumulate(target: Weighted, size: Decimal, notional: Decimal): void {
  target.volume = add(target.volume, size);
  target.notional = add(target.notional, notional);
}
function markSegment(bucket: Bucket, segment: string): void {
  if (bucket.segment === null) bucket.segment = segment;
  else if (bucket.segment !== segment) bucket.mixed = true;
}
function floorDiv(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return value < 0n && value % divisor !== 0n ? quotient - 1n : quotient;
}

/** Presence, not a nonzero total: observed zero and unknown-only are distinct. */
export function hasKnownSide(bin: Bin): boolean {
  for (const print of bin.prints) if (print.side !== 'unknown') return true;
  return false;
}

/** Descending exact multiple, descending volume, then chronological order. */
export function compareRankedBins(left: Bin, right: Bin): number {
  const leftAvailable = left.multipleNumerator !== undefined && left.multipleDenominator !== undefined;
  const rightAvailable = right.multipleNumerator !== undefined && right.multipleDenominator !== undefined;
  if (leftAvailable && rightAvailable) {
    const leftProduct = left.multipleNumerator! * right.multipleDenominator!;
    const rightProduct = right.multipleNumerator! * left.multipleDenominator!;
    if (leftProduct !== rightProduct) return leftProduct > rightProduct ? -1 : 1;
  } else if (leftAvailable !== rightAvailable) return leftAvailable ? -1 : 1;
  const volume = compare(decimal(right.volume), decimal(left.volume));
  if (volume !== 0) return volume;
  return left.start === right.start ? 0 : left.start < right.start ? -1 : 1;
}

/** Exact supported filter eligibility; the floating multiple is presentation only. */
export function meetsMultiple(bin: Bin, minimum: number): boolean {
  return minimum === 0 || (minimum === 2 || minimum === 3 || minimum === 5)
    && (bin.multipleThreshold ?? 0) >= minimum;
}

export function analyze(series: Series, seconds: number): readonly Bin[] {
  if (![5, 10, 15, 30].includes(seconds)) throw new Error('Unsupported flow interval');
  if (series.end <= series.start) return [];
  const width = BigInt(seconds) * NS;
  const lastIndex = floorDiv(series.end - 1n, width);
  const firstIndex = floorDiv(series.start, width);
  const visibleIndex = firstIndex > lastIndex - 119n ? firstIndex : lastIndex - 119n;
  // Five hidden intervals preserve the oldest visible baseline and preceding burst.
  const retainedIndex = firstIndex > visibleIndex - 5n ? firstIndex : visibleIndex - 5n;
  const retainedStart = retainedIndex * width;
  const visibleOffset = Number(visibleIndex - retainedIndex);
  // Bound the clock span before allocation, independently of the epoch's magnitude.
  const count = Number(lastIndex - retainedIndex + 1n);
  const buckets: Bucket[] = Array.from({ length: count }, () => ({
    ...weighted(), prints: [], buy: ZERO, sell: ZERO, unknown: ZERO, ambiguous: false,
    segment: null, rawSegment: null, mixed: false, gap: false, firstTime: null, lastTime: null, first: weighted(), last: weighted(), pricePlaces: 0,
  }));
  for (const print of series.prints) {
    if (print.t < series.start || print.t < retainedStart || print.t >= series.end) continue;
    const bucket = buckets[Number((print.t - retainedStart) / width)]!;
    const size = decimal(print.size), price = decimal(print.price);
    if (size.value < 0n || price.value <= 0n) throw new Error('Flow prints require nonnegative size and positive price');
    const notional = multiply(price, size);
    bucket.prints.push(print);
    bucket[print.side] = add(bucket[print.side], size);
    bucket.ambiguous ||= print.side === 'unknown';
    bucket.pricePlaces = Math.max(bucket.pricePlaces, price.places);
    markSegment(bucket, print.segment);
    accumulate(bucket, size, notional);
    if (bucket.firstTime === null || print.t < bucket.firstTime) {
      bucket.firstTime = print.t;
      bucket.first = { volume: size, notional };
    } else if (print.t === bucket.firstTime) accumulate(bucket.first, size, notional);
    if (bucket.lastTime === null || print.t > bucket.lastTime) {
      bucket.lastTime = print.t;
      bucket.last = { volume: size, notional };
    } else if (print.t === bucket.lastTime) accumulate(bucket.last, size, notional);
  }
  // Raw column and print tokens must agree within the selected analysis width.
  // They do not supply missing references or replace scoped print continuity.
  for (const observation of series.flowSegments ?? []) {
    if (observation.t < series.start || observation.t < retainedStart || observation.t >= series.end) continue;
    const bucket = buckets[Number((observation.t - retainedStart) / width)]!;
    if (bucket.rawSegment === null) bucket.rawSegment = observation.segment;
    else if (bucket.rawSegment !== observation.segment) bucket.mixed = true;
  }
  // Half-open flow gaps also invalidate larger bins when the lost native bucket has no prints.
  for (const [gapStart, gapEnd] of series.flowGaps ?? []) {
    const retainedGapStart = gapStart > retainedStart ? gapStart : retainedStart;
    const start = retainedGapStart > series.start ? retainedGapStart : series.start;
    const end = gapEnd < series.end ? gapEnd : series.end;
    if (end <= start) continue;
    const first = Number((start - retainedStart) / width), last = Number((end - 1n - retainedStart) / width);
    for (let index = first; index <= last; index++) buckets[index]!.gap = true;
  }

  let cumulative = ZERO;
  let cumulativeSegment: string | null = null;
  let cumulativeStart: bigint | null = null;
  let cumulativeReason: Bin['cvdReason'] = null;
  let restartReason: Bin['cvdReason'] = null;
  const observedStart = series.observedStart !== undefined && series.observedStart > series.start
    ? series.observedStart : series.start;
  const bins: Bin[] = buckets.map((bucket, index) => {
    const start = retainedStart + BigInt(index) * width, end = start + width;
    const closed = start >= observedStart && end <= series.end;
    const segment = bucket.prints.length && !bucket.mixed && !bucket.gap && bucket.segment !== '' ? bucket.segment : null;
    const delta = add(bucket.buy, negative(bucket.sell));
    if (index === visibleOffset) {
      cumulative = ZERO;
      cumulativeSegment = null;
      cumulativeStart = null;
      cumulativeReason = null;
      restartReason = visibleIndex > firstIndex ? 'display_limit' : null;
    }
    // Loss takes precedence over silence: no prints during a known gap is not an empty observation.
    const invalidReason: Bin['cvdReason'] = bucket.gap ? 'continuity_gap'
      : bucket.mixed ? 'segment_change'
        : !bucket.prints.length ? 'empty_bin'
          : segment === null ? 'continuity_gap'
            : bucket.ambiguous ? 'unknown_side'
              : bucket.volume.value <= 0n ? 'zero_volume' : null;
    const unambiguous = invalidReason === null;
    let cvd: string | null = null;
    let cvdStart: bigint | null = null;
    let cvdReason: Bin['cvdReason'] = invalidReason;
    if (unambiguous) {
      if (cumulativeSegment !== segment) {
        cumulative = ZERO;
        cumulativeStart = start > observedStart ? start : observedStart;
        cumulativeReason = cumulativeSegment !== null ? 'segment_change' : restartReason
          ?? (cumulativeStart > start ? 'partial_start' : series.basis === 'utc' ? 'extract_start' : 'window_start');
      }
      cumulative = add(cumulative, delta);
      cumulativeSegment = segment;
      cvd = text(cumulative);
      cvdStart = cumulativeStart;
      cvdReason = cumulativeReason;
      restartReason = null;
    } else {
      cumulative = ZERO;
      cumulativeSegment = null;
      cumulativeStart = null;
      cumulativeReason = null;
      restartReason = invalidReason === 'empty_bin' ? 'prior_bin_empty' : invalidReason;
    }
    const change = unambiguous && bucket.firstTime !== bucket.lastTime ? movement(bucket.first, bucket.last) : null;
    const finalSupported = unambiguous && bucket.last.volume.value > 0n;
    const bin: Bin = {
      start, end, closed, prints: bucket.prints, buy: text(bucket.buy), sell: text(bucket.sell), unknown: text(bucket.unknown),
      volume: text(bucket.volume), delta: text(delta), cvd, cvdStart, cvdReason,
      // Recurring VWAPs need a display decimal; retain exact rationals for all math.
      vwap: bucket.volume.value > 0n ? quotient(bucket.notional, bucket.volume, bucket.pricePlaces + 24) : null,
      finalTime: bucket.lastTime,
      finalVwap: finalSupported ? quotient(bucket.last.notional, bucket.last.volume, bucket.pricePlaces + 24) : null,
      finalVolume: finalSupported ? text(bucket.last.volume) : null,
      multiple: null, multipleThreshold: 0, response: change ? ratio(change.numerator, change.denominator) : null,
      after: null, nextFromFinal: null, burst: false, stalled: false, fading: false, segment,
    };
    if (change && subDisplay(change)) bin.responseSubDisplay = true;
    return bin;
  });

  for (let index = 0; index < bins.length; index++) {
    const bin = bins[index]!, bucket = buckets[index]!;
    if (!bin.closed || bin.segment === null || bucket.ambiguous || bucket.volume.value <= 0n) continue;
    let baseline = ZERO;
    let priorCount = 0;
    // Four adjacent intervals, not four arbitrary earlier trades across a gap.
    for (let prior = index - 1; prior >= 0 && prior >= index - 4; prior--) {
      const previous = bins[prior]!, previousBucket = buckets[prior]!;
      if (!previous.closed || previous.segment !== bin.segment || previousBucket.ambiguous || previousBucket.volume.value <= 0n) break;
      baseline = add(baseline, previousBucket.volume);
      priorCount++;
    }
    if (priorCount === 4) {
      const numerator = times(bucket.volume, 4n);
      // Normalize once so ranking needs only integer cross-products, not display ratios.
      const shift = baseline.places - numerator.places;
      bin.multipleNumerator = shift > 0 ? numerator.value * 10n ** BigInt(shift) : numerator.value;
      bin.multipleDenominator = shift < 0 ? baseline.value * 10n ** BigInt(-shift) : baseline.value;
      bin.multiple = ratio(numerator, baseline);
      bin.multipleThreshold = compare(numerator, times(baseline, 5n)) >= 0 ? 5
        : compare(numerator, times(baseline, 3n)) >= 0 ? 3
          : compare(numerator, times(baseline, 2n)) >= 0 ? 2 : 0;
      const dominant = compare(bucket.buy, bucket.sell) >= 0 ? bucket.buy : bucket.sell;
      bin.burst = !bucket.ambiguous && bucket.prints.length >= 3
        && meetsMultiple(bin, 2)
        && compare(times(dominant, 10n), times(bucket.volume, 7n)) >= 0;
      const change = bin.burst && bucket.firstTime !== bucket.lastTime ? movement(bucket.first, bucket.last) : null;
      bin.stalled = change !== null && compare(absolute(change.numerator), change.denominator) <= 0;
    }
    const previous = bins[index - 1], previousBucket = buckets[index - 1];
    if (previous?.burst && previous.segment === bin.segment && previousBucket) {
      const side = compare(previousBucket.buy, previousBucket.sell) >= 0 ? 'buy' : 'sell';
      bin.fading = bucket[side].value > 0n && compare(times(bucket[side], 3n), previousBucket[side]) <= 0;
    }
    const next = bins[index + 1], nextBucket = buckets[index + 1];
    if (next?.closed && next.segment === bin.segment && nextBucket && !nextBucket.ambiguous) {
      const change = movement(bucket, nextBucket);
      if (change) {
        bin.after = ratio(change.numerator, change.denominator);
        if (subDisplay(change)) bin.afterSubDisplay = true;
      }
      const finalChange = movement(bucket.last, nextBucket);
      if (finalChange) {
        bin.nextFromFinal = ratio(finalChange.numerator, finalChange.denominator);
        if (subDisplay(finalChange)) bin.nextFromFinalSubDisplay = true;
      }
    }
  }
  return visibleOffset ? bins.slice(visibleOffset) : bins;
}

export function timeLabel(series: Series, t: bigint): string {
  if (series.basis === 'mono') {
    const elapsed = t - series.start;
    const magnitude = elapsed < 0n ? -elapsed : elapsed;
    const fraction = (magnitude % NS).toString().padStart(9, '0').replace(/0+$/, '') || '0';
    return `${elapsed < 0n ? '-' : '+'}${magnitude / NS}.${fraction}s`;
  }
  const seconds = ((floorDiv(t, NS) % 86_400n) + 86_400n) % 86_400n;
  const fraction = (((t % NS) + NS) % NS).toString().padStart(9, '0').replace(/0+$/, '');
  return [seconds / 3600n, seconds / 60n % 60n, seconds % 60n].map(part => part.toString().padStart(2, '0')).join(':')
    + (fraction ? `.${fraction}` : '');
}

export function formatResponse(bin: Bin, field: 'response' | 'after' | 'nextFromFinal'): string {
  const bp = bin[field];
  if (bp === null) return 'Unavailable';
  if (bp === 0) return '0.0000 bp';
  const sub = field === 'response' ? bin.responseSubDisplay
    : field === 'after' ? bin.afterSubDisplay : bin.nextFromFinalSubDisplay;
  return `${bp < 0 ? '-' : '+'}${sub ? '<0.0001' : Math.abs(bp).toFixed(4)} bp`;
}

export function elapsedLabel(ns: bigint): string {
  const magnitude = ns < 0n ? -ns : ns;
  const sign = ns < 0n ? '-' : '';
  if (magnitude > 0n && magnitude < 1_000_000n) return `${sign}<0.001s`;
  return `${sign}${magnitude / NS}.${(magnitude % NS / 1_000_000n).toString().padStart(3, '0')}s`;
}

export function formatQty(value: string): string {
  const amount = decimal(value), magnitude = absolute(amount);
  for (const [power, suffix] of [[12, 'T'], [9, 'B'], [6, 'M'], [3, 'K']] as const) {
    const divisor = { value: 10n ** BigInt(power), places: 0 };
    if (compare(magnitude, divisor) >= 0) {
      const compact = quotient(amount, divisor, 2);
      if (compact.length <= 12) return compact + suffix;
      break;
    }
  }
  const exact = text(amount);
  if (exact.length <= 14) return exact;
  const digits = magnitude.value.toString();
  const significant = digits.slice(1, 5).replace(/0+$/, '');
  return `${amount.value < 0n ? '-' : ''}${digits[0]}${significant ? `.${significant}` : ''}e${digits.length - amount.places - 1}`;
}
