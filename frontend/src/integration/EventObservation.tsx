import type { ReactNode } from 'react';
import type { Instrument } from '../api';
import { eventUnits } from './event-history';
import type { EventDescription, EventEnvelope, EventRow, EventScope } from './event-history';

function recordedReason(reason: unknown): string {
  switch (reason) {
    case 'duplicate_trade': return 'Recorded duplicate-trade exclusion; this acknowledgement is not an execution.';
    case 'unaccepted_trade_sequence': return 'Recorded trade-sequence exclusion; this acknowledgement is not an execution.';
    case 'sequence_gap': return 'A sequence gap was recorded at this boundary.';
    case 'transport_lost':
    case 'disconnect': return 'Transport loss was recorded at this boundary.';
    case 'synthetic_network_gap': return 'A synthetic network gap was recorded at this boundary.';
    case 'ws_connect': return 'A source connection was recorded at this boundary.';
    case 'rest_fallback': return 'A switch to snapshot fallback was recorded at this boundary.';
    case 'service_unavailable': return 'Service unavailability was recorded at this boundary.';
    case 'source_reset':
    case 'reset': return 'An observation reset was recorded at this boundary.';
    case 'gap':
    case 'continuity_lost': return 'Observation continuity was split at this recorded boundary.';
    case 'none':
    case null:
    case undefined: return 'No additional native reason reported.';
    default: return 'The recorded reason is retained in event evidence; it does not describe current connection status.';
  }
}

function receiveUTC(stamp: string): string | null {
  if (!/^\d+$/.test(stamp)) return null;
  const ns = BigInt(stamp), ms = ns / 1_000_000n;
  if (ms > 8_640_000_000_000_000n) return null;
  return new Date(Number(ms)).toISOString().replace(/\.\d{3}Z$/, `.${String(ns % 1_000_000_000n).padStart(9, '0')}Z`);
}

function publicationElapsed(event: EventEnvelope): string {
  if (event.publish_mono_ns === null || event.publish_mono_ns === undefined) return 'Unavailable · publication stamp missing';
  if (!event.clock_id || !/^\d+$/.test(event.receive_mono_ns) || !/^\d+$/.test(event.publish_mono_ns)) {
    return 'Unavailable · same-event monotonic clock evidence missing';
  }
  const elapsed = BigInt(event.publish_mono_ns) - BigInt(event.receive_mono_ns);
  if (elapsed < 0n) return 'Unavailable · publication stamp precedes receipt';
  return `${elapsed / 1_000_000_000n}.${String(elapsed % 1_000_000_000n).padStart(9, '0')}s (${elapsed} ns)`;
}

/** Shared row, selection and bookmark evidence; no browser state or stylesheet dependency. */
export function EventObservation({ row, scope, instrument, description, presentation, children, evidence }: {
  row: EventRow; scope: EventScope; instrument?: Instrument; description: EventDescription;
  presentation: 'row' | 'selected' | 'pinned'; children?: ReactNode; evidence?: ReactNode;
}) {
  const event = row.envelope, payload = event.payload;
  const exact = instrument?.instrument_id === event.key.instrument_id
    && instrument.metadata_version === event.instrument_metadata_version ? instrument : undefined;
  const trade = description.kind === 'Trade', reference = description.kind === 'Reference';
  const priceUnit = reference ? String(payload.currency ?? 'unavailable') : exact?.quote.ticker || 'price unit unavailable';
  const recordedQuantity = trade ? payload.quantity_unit : exact?.quantity_unit;
  const quantityUnit = recordedQuantity === 'base' && exact?.quantity_unit === 'base'
    ? `base${exact.base.ticker ? ` · ${exact.base.ticker}` : ''}` : String(recordedQuantity ?? 'quantity unit unavailable');
  const quantityConflict = trade && exact && payload.quantity_unit !== exact.quantity_unit;
  const priceConflict = reference && exact && payload.currency !== exact.quote.asset_id;
  let summary = description.summary;
  if (description.kind === 'Control') {
    const label = payload.kind === 'rejection' ? 'Native rejection' : payload.kind === 'ack' ? 'Recorded acknowledgement'
      : payload.kind === 'disconnect' ? 'Recorded disconnect' : payload.kind === 'source_change' ? 'Recorded source change'
        : payload.kind === 'reset' ? 'Recorded book reset' : 'Recorded stream control';
    summary = `${label} · native Control, not a trade or quote. ${recordedReason(payload.reason_code)}`;
  } else if (description.kind === 'Gap') {
    summary = `History gap · continuity lost: ${payload.continuity_lost === true ? 'yes' : payload.continuity_lost === false ? 'no' : 'unknown'} · capture loss reported: ${payload.capture_lost === true ? 'yes' : payload.capture_lost === false ? 'no' : 'unknown'}. ${recordedReason(payload.reason_code)}`;
  } else if (description.kind === 'Book' && Array.isArray(payload.changes)) {
    summary = `${payload.kind === 'snapshot' ? 'Book snapshot' : 'Book update'} · ${payload.changes.length} changes · depth ${payload.subscribed_depth ?? 'unknown'}${payload.reset_reason ? ` · ${recordedReason(payload.reset_reason)}` : ''}`;
  } else if (description.kind === 'Trade') {
    const quantity = payload.quantity_unit === 'base' && exact?.quantity_unit === 'base' ? exact.base.ticker || 'base (asset unavailable)'
      : payload.quantity_unit === 'base' ? 'base (asset unavailable for this metadata version)' : String(payload.quantity_unit ?? 'unavailable');
    summary = `${payload.taker_side ?? 'unknown'} · ${payload.quantity ?? 'unavailable'} ${quantity} @ ${payload.price ?? 'unavailable'} ${priceUnit} · subscription history: ${payload.is_subscription_history ?? 'unknown'}`;
  }
  const utc = receiveUTC(event.receive_wall_ns);
  const receipt = utc ? <time dateTime={utc}>{utc.replace('T', ' ').replace('Z', ' UTC')}</time> : 'Unavailable';
  const boundary = description.boundary ? `${payload.kind === 'rejection' ? 'Native rejection · ' : ''}Native boundary evidence. Do not join observations across it.` : null;
  const coverage = row.singletonComplete ? 'Complete singleton response' : 'Partial singleton; missing events unknown';
  if (presentation === 'row') return <>
    <span className="event-row-summary">{summary}</span>
    {boundary && <span className="event-boundary">{boundary}</span>}
    <span className="event-row-order">Receive UTC · {receipt} · wall provenance only</span>
    <span className="event-row-order">{coverage}</span>
  </>;
  const units = eventUnits(event, instrument);
  return <>
    <p className="event-observation-summary">{summary}</p>
    {boundary && <p className="event-boundary">{boundary}</p>}
    <dl className="event-observation-facts">
      <dt>Receive UTC</dt><dd>{receipt} · wall provenance only</dd>
      <dt>Price / quantity units</dt><dd>{priceUnit} / {quantityUnit}</dd>
      {quantityConflict && <>
        <dt>Instrument quantity metadata (conflicts with event)</dt>
        <dd>{exact.quantity_unit}{exact.quantity_unit === 'base' && exact.base.ticker ? ` · ${exact.base.ticker}` : ''}</dd>
      </>}
      {priceConflict && <>
        <dt>Instrument price metadata (conflicts with event)</dt><dd>{exact.quote.asset_id}</dd>
      </>}
      <dt>Receive → publish stamp elapsed</dt><dd>{publicationElapsed(event)}</dd>
      <dt>Singleton coverage</dt><dd>{coverage}</dd>
      <dt>Market / analytical coverage</dt><dd>Unknown</dd>
    </dl>
    <div role="group" aria-label="Event actions"
      aria-description="Stage fills Seek delivery only; press Seek to reconstruct. Inspect opens the current primary, not this event.">
      {children}
    </div>
    <details><summary>{presentation === 'pinned' ? 'Bookmarked event provenance and eligibility' : 'Event provenance and eligibility'}</summary>
      <p>Receive UTC is wall provenance only, not elapsed time or freshness. Publication is stamped before the consumer callback; this interval is not display or decision latency. Same-event monotonic stamps only; no wall-clock fallback.</p>
      <p>Read completion is not market completeness, continuity or per-event analytical eligibility. Inspect opens the current primary, not this event.</p>
      <dl>
        {evidence}
        {presentation === 'selected' ? <>
          <dt>Delivery attribution</dt><dd>Singleton D{row.delivery} · native position {row.nativePosition + 1}</dd>
          <dt>Native receive order</dt><dd>Ordinal {event.ingest_ordinal} · event index {event.event_index}</dd>
          <dt>Generation</dt><dd>{scope.generation}</dd>
          <dt>Event clock</dt><dd>{event.clock_id ?? 'unavailable'}{event.clock_id !== scope.clockId ? ' · differs from admission clock; no cross-clock subtraction' : ''}</dd>
        </> : <>
          <dt>Delivery / native position</dt><dd>D{row.delivery} / {row.nativePosition + 1}</dd>
          <dt>Ordinal / event index</dt><dd>{event.ingest_ordinal} / {event.event_index}</dd>
          <dt>Event / admission clock</dt><dd>{event.clock_id ?? 'unknown'} / {scope.clockId}{event.clock_id !== scope.clockId ? ' · different clocks; no subtraction across events' : ''}</dd>
        </>}
        <dt>Receive wall / monotonic (ns)</dt><dd>{event.receive_wall_ns ?? 'unknown'} / {event.receive_mono_ns ?? 'unknown'}</dd>
        <dt>Publish monotonic (ns)</dt><dd>{event.publish_mono_ns ?? 'unavailable'}</dd>
        <dt>Exchange wall (ns) / kind</dt><dd>{event.exchange_event_wall_ns ?? 'unknown'} / {event.exchange_time_kind ?? 'unknown'}</dd>
        <dt>Terminal session / generation</dt><dd>{scope.sessionId} / {scope.generation}</dd>
        <dt>Source / identity</dt><dd>{scope.sourceId} / {scope.sourceIdentity}</dd>
        <dt>Source session / segment</dt><dd>{event.session_id} / {event.segment_id}</dd>
        <dt>Stream / connection / epoch</dt><dd>{event.stream_id} / {event.connection_id} / {event.connection_epoch}</dd>
        <dt>{presentation === 'selected' ? 'Metadata version / source mode' : 'Metadata / source mode'}</dt><dd>{event.instrument_metadata_version} / {event.source_mode}</dd>
        <dt>Price / quantity / settlement units</dt><dd>{units.price} / {units.quantity} / {units.settlement}</dd>
        {(description.kind === 'Control' || description.kind === 'Gap' || !!payload.reset_reason) && <>
          <dt>Exact recorded reason</dt><dd>{String(payload.reason_code ?? payload.reset_reason ?? 'unavailable')}</dd>
          <dt>Exact recorded detail</dt><dd>{String(payload.detail ?? 'unavailable')}</dd>
        </>}
        <dt>Per-event analytical eligibility</dt><dd>Not reported by history. A normalized event is not proof of candle, profile or current-book eligibility.</dd>
      </dl>
    </details>
  </>;
}
