import { compareDepth } from '../depth-ladder-model';
import type { LevelFlow, LevelPoint, LevelTrace } from './level-model';

export interface EventExplanation { observed: string; unresolved: string; needed: string }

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
  return `there ${flow.prints.length === 1 ? 'was' : 'were'} ${flow.prints.length} observed ${flow.prints.length === 1 ? 'print' : 'prints'}${parts.length ? `: ${parts.join(', ')}` : ' with side unavailable'}`;
}

function pointDescription(point: LevelPoint, side: LevelTrace['side'], unit: string): string {
  const label = side === 'bid' ? 'bid' : 'ask';
  switch (point.status) {
    case 'best': return point.size === null ? `reported the best ${label} without a size` : `reported the best ${label} of ${quantity(point.size, unit)}`;
    case 'away': return point.size === null ? `reported a ${label} away from the touch without a size` : `reported a ${label} of ${quantity(point.size, unit)} away from the touch`;
    case 'other side': return `reported only the opposite side at this price, not a ${label}`;
    case 'outside depth': return `did not cover this price in its reported depth (not an observed zero)`;
    case 'not observed': return `did not report a ${label} at this price (not an observed zero)`;
    case 'price bin': return `reported a price bin, not an exact ${label} size`;
    case 'bin unavailable': return `had no available price-bin evidence`;
    case 'ambiguous': return `had an ambiguous ${label} observation`;
  }
}

function observation(point: LevelPoint, trace: LevelTrace, unit: string): string {
  const offset = point.book.t === trace.target.t ? 'at the pin'
    : `${distance(point.book.t, trace.target.t)} ${point.book.t < trace.target.t ? 'before' : 'after'} the pin`;
  const receipt = point.book.observed === point.book.t ? ''
    : ` (receipt ${distance(point.book.observed, trace.target.t)} ${point.book.observed < trace.target.t ? 'before' : point.book.observed > trace.target.t ? 'after' : 'at'} the pin)`;
  return `The book sampled ${offset}${receipt} ${pointDescription(point, trace.side, unit)}`;
}

function limitation(trace: LevelTrace, bracket: boolean): string | null {
  if (trace.grouped) return trace.target.kind === 'print'
    ? 'Native book prices are bins; a print at an exact price does not establish its resting size'
    : 'A native price bin is not an exact resting price or queue';
  const statuses = [trace.before, ...(bracket ? [trace.after] : [])]
    .filter((point): point is LevelPoint => point !== null && (bracket || point.book.t < trace.target.t && point.book.observed < trace.target.t))
    .map(point => point.status);
  if (statuses.includes('ambiguous')) return 'Conflicting book observations prevent a unique price-level comparison';
  if (statuses.includes('price bin') || statuses.includes('bin unavailable')) return 'Price-bin coverage does not establish exact resting size';
  if (statuses.includes('outside depth') || statuses.includes('not observed') || statuses.includes('other side')) {
    return 'A missing or opposite-side price level is not a measured zero or a comparable resting quote';
  }
  if (!bracket) return null;
  const { before, after } = trace;
  if (trace.target.kind === 'print' && trace.points.some(point =>
    point.book.t === trace.target.t || point.book.observed === trace.target.t)) {
    return 'A book observation shares the pinned trade clock; neither can be ordered against the other';
  }
  if (before && after) {
    if (before.book.t === after.book.t || before.book.observed === after.book.observed) {
      return 'Book sample clocks tie; their before/after order is unavailable';
    }
    if (before.book.t > after.book.t || before.book.observed > after.book.observed
      || trace.target.kind === 'print'
      && (before.book.observed > trace.target.t || after.book.observed < trace.target.t)) {
      return 'Book sampling or receipt clocks regress across the comparison';
    }
    if (before.book.grid?.partial || after.book.grid?.partial) return 'Partial book coverage leaves the interval incomplete';
    if (!before.book.segment || before.book.segment !== after.book.segment) {
      return 'Book continuity changes between the two observations';
    }
  }
  // Diagnostics are safe to quote as a reason for withheld arithmetic, never to classify as evidence.
  if (before && after && trace.reasons.length) return trace.reasons[0]!;
  if (trace.boundary.length) return 'Prints at a book boundary cannot be ordered against that sample';
  return null;
}

function movement(trace: LevelTrace, unit: string): string | null {
  if (trace.change === null) return null;
  const sign = compareDepth(trace.change, '0');
  const amount = sign < 0 ? trace.change.slice(1) : trace.change;
  return `Displayed ${trace.side} ${sign > 0 ? 'increased' : sign < 0 ? 'decreased' : 'was unchanged'}${sign === 0 ? '' : ` by ${quantity(amount, unit)}`} between the two book samples`;
}

function contrastingFlow(trace: LevelTrace): string | null {
  if (trace.change === null || trace.residual === null) return null;
  const execution = trace.side === 'bid' ? trace.wider.sell : trace.wider.buy;
  if (execution === null || compareDepth(execution, '0') <= 0) return null;
  const sign = compareDepth(trace.change, '0');
  const residual = compareDepth(trace.residual, '0');
  const action = trace.side === 'bid' ? 'selling' : 'buying';
  const direction = 'fell';
  if (sign > 0) return `The displayed ${trace.side} rose despite observed ${action}; this does not identify when size changed`;
  if (sign === 0) return `The displayed ${trace.side} finished unchanged despite observed ${action}; this does not identify the intervening path`;
  if (residual > 0) return `The displayed ${trace.side} ${direction} less than the observed ${action} volume; this does not prove replenishment`;
  if (residual < 0) return `The displayed ${trace.side} ${direction} more than the observed ${action} volume; this does not prove cancellation`;
  return `The displayed change matched observed ${action} arithmetically, not as a queue reconstruction`;
}

/** Explain only the supplied, admitted observations; diagnostic reasons never become new facts. */
export function explainEvent(trace: LevelTrace, wide: boolean, unit: string): EventExplanation {
  const bracket = wide || trace.target.kind === 'book';
  const flowFacts: string[] = [], bookFacts: string[] = [];
  if (trace.target.kind === 'print') {
    flowFacts.push(`At the pinned price and timestamp, ${flowDescription(trace.narrow, unit)}`);
  }
  if (bracket) {
    flowFacts.push(`${trace.grouped ? 'In the admitted native price-bin interval' : 'Across the admitted exact-price interval'}, ${flowDescription(trace.wider, unit)}`);
  }
  if (bracket) {
    if (trace.before) bookFacts.push(observation(trace.before, trace, unit));
    if (trace.after) bookFacts.push(observation(trace.after, trace, unit));
    const change = movement(trace, unit);
    if (change) bookFacts.push(change);
  } else if (trace.before && trace.before.book.t < trace.target.t && trace.before.book.observed < trace.target.t) {
    bookFacts.push(observation(trace.before, trace, unit));
  }

  const limits: string[] = [];
  const primary = limitation(trace, bracket);
  if (primary) limits.push(primary);
  if (bracket && (!trace.before || !trace.after)) {
    limits.push(`${!trace.before ? 'No eligible earlier book observation' : 'No admitted later book observation'} brackets this price`);
  }
  const prints = (bracket ? trace.wider : trace.narrow).prints;
  const unknown = prints.some(print => print.side === 'unknown');
  const mixed = prints.some(print => print.side === 'buy') && prints.some(print => print.side === 'sell');
  if (unknown || mixed) limits.push('Unknown or mixed print sides do not identify a single resting queue');
  if (bracket && trace.boundary.length && !primary?.startsWith('Prints at a book boundary')) {
    limits.push('Prints tied to a book boundary cannot be ordered against that sample');
  }
  if (bracket && trace.residual !== null) {
    const sign = compareDepth(trace.residual, '0') > 0 && !trace.residual.startsWith('+') ? '+' : '';
    bookFacts.push(`The arithmetic residual (displayed change plus observed ${trace.side === 'bid' ? 'sells' : 'buys'}) was ${sign}${quantity(trace.residual, unit)}`);
    const contrast = contrastingFlow(trace);
    if (contrast) limits.push(contrast);
  }
  if (bracket && trace.wider.prints.length && trace.before && trace.after) {
    limits.push('Size could have arrived before or after the prints; unreported executions or cancellations could also change displayed size');
  }
  if (!limits.length) limits.push(bracket
    ? 'The sampled sizes and observed prints do not identify the intervening path'
    : trace.before && trace.before.book.t < trace.target.t && trace.before.book.observed < trace.target.t
      ? 'A prior book sample cannot establish the resting size or execution path at the print'
      : 'No strictly earlier book receipt establishes resting size or execution path at the print');
  const needed = bracket
    ? 'Complete, ordered exact-price book updates and complete, clock-aligned fills could distinguish displayed-state paths; neither identifies ownership or hidden liquidity.'
    : 'Admitted exact-price book observations and complete, clock-aligned fills could narrow the displayed-size comparison, not identify ownership or hidden liquidity.';
  return {
    observed: [...flowFacts, ...bookFacts].map(fact => `${fact}.`).join(' '),
    unresolved: `${limits.map(reason => reason.endsWith('.') ? reason.slice(0, -1) : reason).join('. ')}.`,
    needed,
  };
}
