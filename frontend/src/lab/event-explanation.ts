import { compareDepth } from '../depth-ladder-model';
import type { LevelFlow, LevelPoint, LevelTrace } from './level-model';

export interface EventExplanation { observed: string; calculated: string | null; unresolved: string; needed: string }

const NS = 1_000_000_000n;

function distance(from: bigint, to: bigint): string {
  const ns = from > to ? from - to : to - from;
  const fraction = (ns % NS).toString().padStart(9, '0').replace(/0+$/, '');
  return `${ns / NS}${fraction ? `.${fraction}` : ''} s`;
}

function quantity(value: string, unit: string): string { return `${value} ${unit}`; }

function flowDescription(flow: LevelFlow, unit: string): string {
  if (!flow.prints.length) return 'no prints were observed';
  const parts: string[] = [];
  if (flow.sell !== null && flow.prints.some(print => print.side === 'sell')) parts.push(`${quantity(flow.sell, unit)} sold`);
  if (flow.buy !== null && flow.prints.some(print => print.side === 'buy')) parts.push(`${quantity(flow.buy, unit)} bought`);
  if (flow.unknown !== null && flow.prints.some(print => print.side === 'unknown')) {
    parts.push(`${quantity(flow.unknown, unit)} with unknown side`);
  }
  return `${flow.prints.length} observed ${flow.prints.length === 1 ? 'print' : 'prints'}${parts.length ? ` (${parts.join(', ')})` : ' with side unavailable'}`;
}

function offset(time: bigint, pin: bigint): string {
  return time === pin ? 'at the pin' : `${distance(time, pin)} ${time < pin ? 'before' : 'after'} the pin`;
}

function observation(point: LevelPoint, trace: LevelTrace, unit: string): string {
  const { side } = trace;
  const { t, observed } = point.book;
  const receipt = observed === t ? '' : ` (receipt ${offset(observed, trace.target.t)})`;
  const sample = `book sampled ${offset(t, trace.target.t)}${receipt}`;
  const quote = side === 'bid' ? 'a bid' : 'an ask';
  switch (point.status) {
    case 'best': return `The ${sample} reported the best ${side}${point.size === null ? ' without a size' : ` of ${quantity(point.size, unit)}`}`;
    case 'away': return `The ${sample} reported ${quote}${point.size === null ? ' without a size' : ` of ${quantity(point.size, unit)}`} away from the touch`;
    case 'other side': return `For the ${sample}, only the opposite side is displayed at this price`;
    case 'outside depth': return `For the ${sample}, this price is outside the displayed ${side} depth`;
    case 'not observed': return `For the ${sample}, the ${side} row at this price is unavailable in the displayed evidence`;
    case 'price bin': {
      const bin = point.bin;
      const bounds = bin ? ` [${bin.low}, ${bin.high})` : trace.high !== null ? ` [${trace.target.price}, ${trace.high})` : '';
      const amount = bin?.size ?? point.size;
      return `The ${sample} reported the native ${side} bin${bounds}${amount === null ? '' : ` with ${quantity(amount, unit)}`}`;
    }
    case 'bin unavailable': return `For the ${sample}, the native ${side} bin at this price is unavailable in the displayed evidence`;
    case 'ambiguous': return `The ${sample} had an ambiguous ${side} observation`;
  }
}

function bookLimits(trace: LevelTrace, bracket: boolean, before: LevelPoint | null, after: LevelPoint | null): string[] {
  const limits: string[] = [];
  const { target } = trace;
  if (target.kind === 'print' && trace.points.some(({ book }) =>
    (book.t === target.t || book.observed === target.t)
    && (bracket || book.t <= target.t && book.observed <= target.t))) {
    limits.push('A book observation shares the pinned trade clock; neither can be ordered against the other');
  }

  const statuses = [before?.status, after?.status];
  if (trace.grouped || statuses.includes('price bin') || statuses.includes('bin unavailable')) {
    limits.push('Native bins do not establish resting size at an exact price');
  }
  if (statuses.includes('ambiguous')) limits.push('Conflicting book observations prevent a unique price-level comparison');
  if (statuses.includes('outside depth') || statuses.includes('not observed') || statuses.includes('other side')
    || statuses.includes('bin unavailable')) {
    limits.push('Missing or opposite-side coverage is not a measured zero');
  }
  if (before?.book.grid?.partial || after?.book.grid?.partial) limits.push('Book coverage is partial');
  if (!bracket) return limits;

  if (!before) limits.push('No eligible earlier book observation brackets this price');
  if (!after) limits.push('No admitted later book observation brackets this price');
  if (before && after) {
    if (before.book.t === after.book.t) limits.push('Book sample clocks tie; their order is unavailable');
    if (before.book.t > after.book.t) limits.push('Book sample clocks regress across the comparison');
    const first = before.book.observed, last = after.book.observed;
    if (first === last) limits.push('Book receipt clocks tie; their order is unavailable');
    if (first > last) limits.push('Book receipt clocks regress across the comparison');
    if (target.kind === 'print' && (first >= target.t || last <= target.t)) {
      const timing = first < target.t && last < target.t ? '; both receipts precede it'
        : first > target.t && last > target.t ? '; both receipts follow it' : '';
      limits.push(`Book receipts do not strictly bracket the pinned print in sample order${timing}`);
    }
    if (!before.book.segment || before.book.segment !== after.book.segment) {
      limits.push('Book continuity changes between the two observations');
    }
  }
  return limits;
}

function calculation(trace: LevelTrace, unit: string): string | null {
  if (trace.change === null) return null;
  const sign = compareDepth(trace.change, '0');
  const amount = sign < 0 ? trace.change.slice(1) : trace.change;
  const change = sign === 0 ? 'was unchanged' : `${sign > 0 ? 'increased' : 'decreased'} by ${quantity(amount, unit)}`;
  const movement = `Displayed ${trace.side} ${change} between samples.`;
  if (trace.residual === null) return movement;
  const prefix = compareDepth(trace.residual, '0') > 0 && !trace.residual.startsWith('+') ? '+' : '';
  const flow = trace.side === 'bid' ? 'sells' : 'buys';
  return `${movement} Arithmetic residual (displayed change plus observed ${flow}): ${prefix}${quantity(trace.residual, unit)}.`;
}

function contrastingFlow(trace: LevelTrace): string | null {
  if (trace.change === null || trace.residual === null) return null;
  const execution = trace.side === 'bid' ? trace.wider.sell : trace.wider.buy;
  if (execution === null || compareDepth(execution, '0') <= 0) return null;
  const sign = compareDepth(trace.change, '0');
  const residual = compareDepth(trace.residual, '0');
  const action = trace.side === 'bid' ? 'selling' : 'buying';
  const displayed = `Displayed size at the ${trace.side}`;
  if (sign > 0) return `${displayed} rose despite observed ${action}; the timing of size changes is unknown`;
  if (sign === 0) return `${displayed} finished unchanged despite observed ${action}; the intervening path is unknown`;
  if (residual > 0) return `${displayed} fell less than the observed ${action} volume; this does not prove replenishment`;
  if (residual < 0) return `${displayed} fell more than the observed ${action} volume; this does not prove cancellation`;
  return `The displayed change matched observed ${action} arithmetically, not as a queue reconstruction`;
}

/** Explain only the supplied, admitted observations; diagnostic reasons never become new facts. */
export function explainEvent(trace: LevelTrace, wide: boolean, unit: string): EventExplanation {
  const bracket = wide || trace.target.kind === 'book';
  const before = bracket || trace.before && trace.before.book.t < trace.target.t && trace.before.book.observed < trace.target.t
    ? trace.before : null;
  const after = bracket ? trace.after : null;
  const facts: string[] = [];
  if (trace.target.kind === 'print') {
    facts.push(`At the pinned price and timestamp: ${flowDescription(trace.narrow, unit)}.`);
  }
  if (bracket) {
    const interval = trace.grouped ? 'native price-bin' : 'exact-price';
    // The interval includes every print at the pinned price and timestamp.
    if (trace.target.kind === 'print' && trace.wider.prints.length === trace.narrow.prints.length) {
      facts.push('No other prints were observed in the admitted exact-price interval.');
    } else {
      facts.push(`Across the admitted ${interval} interval: ${flowDescription(trace.wider, unit)}.`);
    }
  }
  if (before) facts.push(`${observation(before, trace, unit)}.`);
  if (after) facts.push(`${observation(after, trace, unit)}.`);

  const limits = bookLimits(trace, bracket, before, after);
  if (bracket) {
    // A continuity or coverage limit can coexist with mixed sides and boundary ties.
    if (!limits.length && trace.reasons.length) limits.push(trace.reasons[0]!);
    if (trace.boundary.length) limits.push('Prints tied to a book boundary cannot be ordered against that sample');
  }
  const prints = (bracket ? trace.wider : trace.narrow).prints;
  const unknown = prints.some(print => print.side === 'unknown');
  const mixed = prints.some(print => print.side === 'buy') && prints.some(print => print.side === 'sell');
  if (unknown || mixed) {
    const sides = mixed ? (unknown ? 'Buys, sells and prints with unknown sides' : 'Buys and sells') : 'Prints with unknown sides';
    limits.push(`${sides} cannot establish execution order or a single resting side`);
  }
  if (bracket && trace.residual !== null) {
    const contrast = contrastingFlow(trace);
    if (contrast) {
      limits.push(contrast);
      limits.push('Samples cannot distinguish additions, cancellations and unreported executions');
    }
  }
  if (!limits.length) limits.push(bracket
    ? 'Samples do not identify the intervening path'
    : before
      ? 'A prior book sample cannot establish resting size or execution path at the print'
      : 'No strictly earlier book receipt establishes resting size or execution path at the print');
  return {
    observed: facts.join(' '),
    calculated: bracket ? calculation(trace, unit) : null,
    unresolved: `${limits.map(reason => reason.endsWith('.') ? reason.slice(0, -1) : reason).join('. ')}.`,
    needed: bracket
      ? 'Complete, ordered exact-price book updates and complete, clock-aligned fills could distinguish displayed-size paths.'
      : 'Earlier exact-price observations and clock-aligned fills could narrow the comparison, not establish ownership or hidden liquidity.',
  };
}
