import { compareDepth } from '../depth-ladder-model';
import { addExact } from '../history/flow-bins';
import { depthMapModel, type DepthMapModel } from './depth-model';
import type { Depth, Series } from './model';

export type Sweep = { status: 'unavailable'; reason: string } | {
  status: 'covered' | 'partial'; side: 'buy' | 'sell'; sample: bigint;
  requested: string; matched: string; remainder: string; levels: number;
  best: string; last: string; vwap: string | null;
};

const unavailable = (reason: string): Sweep => ({ status: 'unavailable', reason });
// Exact arithmetic only. Normalize with the bounded historical decimal helper before
// converting to integer units; the notional may need twice the input precision.
function parts(value: string): { units: bigint; places: number } {
  const normalized = addExact(value, '0');
  const [whole, fraction = ''] = normalized.split('.');
  return { units: BigInt(`${whole}${fraction}`), places: fraction.length };
}

function average(notional: bigint, notionalPlaces: number, amount: string): string {
  const quantity = parts(amount);
  const numerator = notional * 10n ** BigInt(quantity.places);
  const denominator = quantity.units * 10n ** BigInt(notionalPlaces);
  const integer = numerator / denominator;
  let residue = numerator % denominator;
  if (!residue) return integer.toString();
  // Keep the source product's decimal precision and at least ten significant
  // digits. Positive prices bound leading zeros by that source precision, so
  // division stops within notionalPlaces + 10 digits even for repeating ratios.
  let fraction = '', significant = integer === 0n ? 0 : integer.toString().length;
  while (residue && (fraction.length < notionalPlaces || significant < 10)) {
    residue *= 10n;
    const digit = residue / denominator;
    residue %= denominator;
    fraction += digit.toString();
    if (significant || digit !== 0n) significant++;
  }
  const digits = fraction.replace(/0+$/, '');
  return `${integer}${digits ? `.${digits}` : ''}`;
}

/** Counterfactual traversal of one fixed historical snapshot, never an executable fill. */
export function snapshotSweep(series: Series, t: bigint): Sweep {
  if (series.basis !== 'utc' || series.step !== null || !series.key.startsWith('["reservoir",')) {
    return unavailable('Only exact Reservoir historical snapshots support this comparison.');
  }
  if (t < series.start || t >= series.end) return unavailable('Selected timestamp is outside the admitted prefix.');
  const group = series.prints.filter(print => print.t === t && print.t >= series.start && print.t < series.end);
  if (!group.length) return unavailable('No admitted prints at this timestamp.');
  const side = group[0]!.side;
  if (side === 'unknown' || group.some(print => print.side !== side)) {
    return unavailable('Timestamp contains mixed or unknown trade sides.');
  }
  try {
    if (group.some(print => print.segment !== series.key || compareDepth(print.size, '0') <= 0)) {
      return unavailable('Timestamp has unqualified or unknown trade size.');
    }
  } catch {
    return unavailable('Timestamp has invalid trade size.');
  }
  // Retention is relative to this event's admitted prefix. Later snapshots must
  // neither replace its prior observation nor influence the answer on rewind.
  let model: DepthMapModel;
  try {
    model = depthMapModel({ ...series, end: t + 1n });
  } catch {
    return unavailable('Snapshot levels contain invalid decimals.');
  }
  const candidates = model.samples.filter(sample => sample.book.t <= t).map(sample => sample.book);
  // A sample coincident with the prints cannot be placed before them. A nearer
  // sampling time with a later observation cannot be silently skipped either.
  const latest = candidates.at(-1);
  if (!latest) return unavailable(model.omitted ? 'Prior snapshot is outside retained depth.' : 'No prior snapshot is admitted.');
  if (latest.t === t) return unavailable('Sample and prints share a timestamp; their order is unknown.');
  if (latest.observed >= t) return unavailable('Nearest sample was not observed before the prints.');
  if (candidates.some(sample => sample.t === latest.t && sample !== latest)) {
    return unavailable('Nearest snapshot time has multiple observations.');
  }
  if (latest.segment !== series.key) return unavailable('Snapshot belongs to another continuity segment.');
  if (series.flowGaps?.some(([start, end]) => start <= t && end > latest.t)
    || series.depthFences?.some(fence => fence.t >= latest.t && fence.t <= t)
    || series.flowSegments?.some(segment => segment.t > latest.t && segment.t <= t)) {
    return unavailable('Continuity between snapshot and prints is unavailable.');
  }
  const book: Depth = latest;
  if (!book.ref || !book.bids.length || !book.asks.length || book.grid) {
    return unavailable('Exact two-sided snapshot is unavailable.');
  }
  try {
    for (const [levels, descending] of [[book.bids, true], [book.asks, false]] as const) {
      let prior: string | null = null;
      for (const [price, size] of levels) {
        if (compareDepth(price, '0') <= 0 || compareDepth(size, '0') < 0
          || (prior !== null && (descending ? compareDepth(prior, price) <= 0 : compareDepth(prior, price) >= 0))) {
          return unavailable('Snapshot contains invalid, repeated or unsorted levels.');
        }
        prior = price;
      }
    }
  } catch {
    return unavailable('Snapshot levels contain invalid decimals.');
  }
  if (compareDepth(book.bids[0]![0], book.asks[0]![0]) >= 0) {
    return unavailable('Snapshot is locked or crossed.');
  }
  const requested = group.reduce((sum, print) => addExact(sum, print.size), '0');
  const levels = side === 'sell' ? book.bids : book.asks;
  const best = levels[0]![0];
  let remainder = requested, matched = '0', last = best, count = 0;
  let notional = 0n, notionalPlaces = 0;
  for (const [price, size] of levels) {
    if (compareDepth(remainder, '0') === 0) break;
    const used = compareDepth(size, remainder) <= 0 ? size : remainder;
    if (compareDepth(used, '0') === 0) continue;
    const quantity = parts(used), rate = parts(price);
    const product = quantity.units * rate.units;
    const places = quantity.places + rate.places;
    const aligned = Math.max(notionalPlaces, places);
    notional = notional * 10n ** BigInt(aligned - notionalPlaces) + product * 10n ** BigInt(aligned - places);
    notionalPlaces = aligned;
    matched = addExact(matched, used);
    remainder = addExact(remainder, `-${used}`);
    last = price;
    count++;
  }
  const covered = compareDepth(remainder, '0') === 0;
  return { status: covered ? 'covered' : 'partial', side, sample: book.t, requested, matched,
    remainder, levels: count, best, last,
    vwap: covered ? count === 1 ? addExact(last, '0') : average(notional, notionalPlaces, matched) : null };
}
