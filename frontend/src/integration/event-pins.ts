import { sampleIsAdmitted, sameEventScope } from './event-history';
import type { EventRow, EventSample, EventScope, EventWindow } from './event-history';

export const EVENT_PIN_BUDGET = 262_144;
export interface EventPin {
  row: EventRow;
  scope: EventScope;
  window: EventWindow;
  complete: boolean;
  examined: string | null;
  completeThrough: string | null;
  reason: string | null;
  bytes: number;
}
export interface EventPins {
  scope: EventScope;
  metadata: string;
  items: readonly EventPin[];
}

/** Revoke on any lost admission, including a rewind after forward progress. */
export function reconcileEventPins(pins: EventPins | null, scope: EventScope | null, metadata: string): EventPins | null {
  if (!pins) return null;
  if (!scope || scope.mode === 'live' || scope.highwater !== scope.frontier || scope.frontier === '0'
    || metadata !== pins.metadata || !sameEventScope(pins.scope, scope)
    || BigInt(scope.frontier) < BigInt(pins.scope.frontier) || BigInt(scope.highwater) < BigInt(pins.scope.highwater)) return null;
  return scope.frontier === pins.scope.frontier && scope.highwater === pins.scope.highwater ? pins : { ...pins, scope };
}

export function samePinnedEvent(pin: EventPin, row: EventRow): boolean {
  const a = pin.row, b = row;
  return a.delivery === b.delivery && a.nativePosition === b.nativePosition
    && a.envelope.session_id === b.envelope.session_id && a.envelope.segment_id === b.envelope.segment_id
    && a.envelope.stream_id === b.envelope.stream_id && a.envelope.clock_id === b.envelope.clock_id
    && a.envelope.connection_id === b.envelope.connection_id && a.envelope.connection_epoch === b.envelope.connection_epoch
    && a.envelope.ingest_ordinal === b.envelope.ingest_ordinal && a.envelope.event_index === b.envelope.event_index;
}

/** Requested delivery bounds do not establish that an exact event was retained. */
export function eventPinReadStatus(pin: EventPin, sample: EventSample | null): 'retained' | 'outside-window' | 'beyond-examined' | 'not-retained' {
  if (!sample) return 'outside-window';
  if (sample.rows.some(row => samePinnedEvent(pin, row))) return 'retained';
  const delivery = BigInt(pin.row.delivery);
  if (delivery < BigInt(sample.window.start) || delivery > BigInt(sample.window.end)) return 'outside-window';
  if (sample.examined === null || delivery > BigInt(sample.examined)) return 'beyond-examined';
  return 'not-retained';
}

/** Retain only two exact rows, never the original sample or its other envelopes. */
export function bookmarkEvent(pins: EventPins | null, sample: EventSample, row: EventRow, scope: EventScope | null, metadata: string): EventPins {
  if (!scope || scope.mode === 'live' || scope.frontier !== scope.highwater || !sampleIsAdmitted(sample, scope)
    || !sample.rows.includes(row) || BigInt(row.delivery) < 1n || BigInt(row.delivery) > BigInt(scope.highwater)) {
    throw new Error('Only an admitted selected replay event can be bookmarked.');
  }
  const current = reconcileEventPins(pins, scope, metadata);
  if (current?.items.some(pin => samePinnedEvent(pin, row))) return current;
  if (current?.items.length === 2) throw new Error('Two bookmarks retained. Remove one before bookmarking another event.');
  const evidence = { row, scope: sample.scope, window: sample.window, complete: sample.complete,
    examined: sample.examined, completeThrough: sample.completeThrough, reason: sample.reason };
  // Conservative UTF-16 accounting, including attribution and query coverage.
  const bytes = JSON.stringify(evidence).length * 2;
  if (bytes + (current?.items.reduce((total, pin) => total + pin.bytes, 0) ?? 0) > EVENT_PIN_BUDGET) {
    throw new Error('Bookmark exceeds the 256 KiB retained-evidence budget. No evidence was replaced.');
  }
  return { scope, metadata, items: [...(current?.items ?? []), { ...evidence, bytes }] };
}
