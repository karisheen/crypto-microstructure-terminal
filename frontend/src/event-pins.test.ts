import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bookmarkEvent, EVENT_PIN_BUDGET, eventPinReadStatus, reconcileEventPins } from './integration/event-pins.ts';
import type { EventEnvelope, EventRow, EventSample, EventScope } from './integration/event-history.ts';

const scope: EventScope = { sessionId: 'terminal', generation: '1', sourceId: 'demo', sourceIdentity: 'source',
  clockId: 'clock', clockRevision: 1, highwater: '16', frontier: '16', instrumentId: 'BTC-USD', mode: 'demo' };
const metadata = 'metadata-v1';
function sample(): EventSample {
  const envelope: EventEnvelope = { session_id: 'native', segment_id: 'segment', stream_id: 'trades',
    key: { venue: 'venue', api_family: 'spot', instrument_id: scope.instrumentId, channel: 'trades', depth: null, aggregation: [] },
    instrument_metadata_version: '1', connection_id: 'connection', connection_epoch: '1', clock_id: 'clock',
    ingest_ordinal: '9007199254740993', event_index: '9007199254740995', receive_wall_ns: '1700000000000000001',
    receive_mono_ns: '9007199254740993001', exchange_event_wall_ns: null, exchange_time_kind: null, source_mode: 'demo',
    payload: { price: '100.000000000000000001', quantity: '0.000000000000000003', quantity_unit: 'contracts', taker_side: 'unknown' } };
  const row: EventRow = { delivery: '1', nativePosition: 0, envelope,
    request: { session_id: scope.sessionId, generation: scope.generation, start_delivery: '1', end_delivery: '1', limit: 1 },
    responseCursor: '16', responseTruncated: true, singletonComplete: false };
  return { scope, revision: 0, window: { start: '1', end: '16', limit: 1 }, rows: [row], examined: '1',
    completeThrough: null, complete: false, bytes: 1024, reason: 'Native singleton truncated' };
}

test('bookmarks retain exact partial evidence without converting native units or timestamps', () => {
  const source = sample(), row = source.rows[0]!;
  const pins = bookmarkEvent(null, source, row, scope, metadata);
  assert.deepEqual(pins.items[0]!.row, row);
  assert.equal(pins.items[0]!.row.envelope.receive_mono_ns, '9007199254740993001');
  assert.equal(pins.items[0]!.row.envelope.payload.quantity, '0.000000000000000003');
  assert.equal(pins.items[0]!.row.envelope.payload.quantity_unit, 'contracts');
  assert.equal(pins.items[0]!.complete, false);
  assert.equal(pins.items[0]!.row.singletonComplete, false);
  assert.equal(pins.items[0]!.completeThrough, null);
  assert.equal(pins.items[0]!.reason, source.reason);
  assert.equal(bookmarkEvent(pins, source, row, scope, metadata), pins);
});

test('owner, clock, primary, metadata and lost admission revoke bookmarks permanently', () => {
  const source = sample();
  const pins = bookmarkEvent(null, source, source.rows[0]!, scope, metadata);
  for (const changed of [null, { ...scope, sessionId: 'other' }, { ...scope, generation: '2' },
    { ...scope, sourceId: 'other' }, { ...scope, sourceIdentity: 'other' }, { ...scope, clockId: 'other' },
    { ...scope, clockRevision: 2 }, { ...scope, instrumentId: 'other' }, { ...scope, mode: 'live' as const },
    { ...scope, highwater: '15' }, { ...scope, frontier: '0', highwater: '0' }]) {
    const revoked = reconcileEventPins(pins, changed, metadata);
    assert.equal(revoked, null);
    assert.equal(reconcileEventPins(revoked, scope, metadata), null);
  }
  assert.equal(reconcileEventPins(pins, scope, 'metadata-v2'), null);
  const advanced = reconcileEventPins(pins, { ...scope, frontier: '30', highwater: '30' }, metadata);
  assert.ok(advanced);
  assert.equal(reconcileEventPins(advanced, { ...scope, frontier: '20', highwater: '20' }, metadata), null);
});

test('a different read window retains two independent exact rows but never silently evicts', () => {
  const first = sample();
  const one = bookmarkEvent(null, first, first.rows[0]!, scope, metadata);
  const second = sample();
  second.window = { start: '2', end: '2', limit: 100 };
  second.rows = [{ ...second.rows[0]!, delivery: '2', envelope: { ...second.rows[0]!.envelope, event_index: '7' } }];
  const two = bookmarkEvent(one, second, second.rows[0]!, scope, metadata);
  assert.deepEqual(two.items.map(pin => pin.row.delivery), ['1', '2']);
  assert.deepEqual(two.items.map(pin => pin.window), [first.window, second.window]);
  const third = sample();
  third.rows = [{ ...third.rows[0]!, delivery: '3' }];
  assert.throws(() => bookmarkEvent(two, third, third.rows[0]!, scope, metadata), /Remove one/);
  assert.deepEqual(two.items.map(pin => pin.row.delivery), ['1', '2']);
});

test('an overlapping truncated reread does not retain a bookmark beyond its examined prefix', () => {
  const original = sample();
  const row = { ...original.rows[0]!, delivery: '11' };
  original.rows = [row];
  original.examined = '11';
  const pin = bookmarkEvent(null, original, row, scope, metadata).items[0]!;
  const reread = sample();
  assert.equal(eventPinReadStatus(pin, reread), 'beyond-examined');
  assert.equal(eventPinReadStatus(pin, { ...reread, rows: [], examined: null }), 'beyond-examined');
  assert.equal(eventPinReadStatus(pin, { ...reread, window: { start: '13', end: '16', limit: 100 } }), 'outside-window');
  assert.equal(eventPinReadStatus(pin, null), 'outside-window');
  assert.equal(eventPinReadStatus(pin, { ...original, rows: [{ ...row, envelope: { ...row.envelope } }] }), 'retained');
});

test('examining a truncated singleton does not retain every exact event at that delivery', () => {
  const original = sample();
  const first = original.rows[0]!;
  const omitted = { ...first, nativePosition: 1, envelope: { ...first.envelope, event_index: '9007199254740996' } };
  original.rows = [first, omitted];
  const pin = bookmarkEvent(null, original, omitted, scope, metadata).items[0]!;
  const reread = { ...sample(), window: { start: '1', end: '1', limit: 1 } };
  assert.equal(eventPinReadStatus(pin, reread), 'not-retained');
  assert.equal(eventPinReadStatus(pin, { ...reread, rows: [{ ...omitted, envelope: first.envelope }] }), 'not-retained');
  assert.equal(eventPinReadStatus(pin, { ...reread, rows: [{ ...omitted, envelope: { ...omitted.envelope } }] }), 'retained');
});

test('oversized evidence is rejected without replacing retained evidence', () => {
  const first = sample();
  const pins = bookmarkEvent(null, first, first.rows[0]!, scope, metadata);
  const huge = sample();
  huge.rows[0]!.delivery = '2';
  huge.rows[0]!.envelope.payload.detail = 'x'.repeat(EVENT_PIN_BUDGET);
  assert.throws(() => bookmarkEvent(pins, huge, huge.rows[0]!, scope, metadata), /256 KiB/);
  assert.deepEqual(pins.items.map(pin => pin.row.delivery), ['1']);
});

test('unselected, obsolete or unadmitted rows cannot be bookmarked', () => {
  const source = sample();
  assert.throws(() => bookmarkEvent(null, source, { ...source.rows[0]! }, scope, metadata), /admitted selected/);
  assert.throws(() => bookmarkEvent(null, source, source.rows[0]!, { ...scope, generation: '2' }, metadata), /admitted selected/);
  assert.throws(() => bookmarkEvent(null, source, source.rows[0]!, { ...scope, highwater: '15' }, metadata), /admitted selected/);
  assert.throws(() => bookmarkEvent(null, source, source.rows[0]!, null, metadata), /admitted selected/);
});
