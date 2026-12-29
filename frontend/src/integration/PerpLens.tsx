import { useEffect, useId, useRef, useState } from 'react';
import type { Instrument, QuoteLane, QuoteMonitor, QuoteRow } from '../api';
import { quoteAt, quoteAge } from '../quote-model';

type Ratio = { n: bigint; d: bigint };
type Observation = { scope: string; clockId?: string; lane: QuoteLane };

function decimal(value: string | undefined): Ratio | null {
  if (value === undefined || !/^[+-]?\d+(?:\.\d*)?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return { n: BigInt(`${whole}${fraction}`), d: 10n ** BigInt(fraction.length) };
}

function subtract(a: Ratio | null, b: Ratio | null): Ratio | null {
  return a && b ? { n: a.n * b.d - b.n * a.d, d: a.d * b.d } : null;
}

function basisPoints(value: Ratio | null): Ratio | null {
  return value && { n: value.n * 10000n, d: value.d };
}

function premium(mark: string | undefined, reference: string | undefined): Ratio | null {
  const m = decimal(mark), r = decimal(reference);
  return m && r && m.n > 0n && r.n > 0n
    ? { n: (m.n * r.d - r.n * m.d) * 10000n, d: m.d * r.n } : null;
}

/** Exact terminating decimals; non-terminating ratios stay exact fractions, never rounded Numbers. */
function exact(value: Ratio | null): string | null {
  if (!value) return null;
  let a = value.n < 0n ? -value.n : value.n, b = value.d;
  while (b) [a, b] = [b, a % b];
  const n = value.n / a, d = value.d / a;
  let rest = d, twos = 0, fives = 0;
  while (rest % 2n === 0n) { rest /= 2n; twos++; }
  while (rest % 5n === 0n) { rest /= 5n; fives++; }
  if (rest !== 1n) return `${n}/${d}`;
  const places = Math.max(twos, fives);
  const scaled = n * 2n ** BigInt(places - twos) * 5n ** BigInt(places - fives);
  if (!places) return scaled.toString();
  const digits = (scaled < 0n ? -scaled : scaled).toString().padStart(places + 1, '0');
  return `${scaled < 0n ? '-' : ''}${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

/** Round only the presentation, using integer arithmetic even beyond Number precision. */
export function formatPerpBp(value: string | null): string {
  if (value === null) return '—';
  const parts = value.split('/');
  const ratio = parts.length === 2
    ? { n: BigInt(parts[0]!), d: BigInt(parts[1]!) }
    : decimal(value)!;
  const magnitude = ratio.n < 0n ? -ratio.n : ratio.n;
  const sign = ratio.n < 0n ? '-' : ratio.n > 0n ? '+' : '';
  const hundredths = (magnitude * 100n + ratio.d / 2n) / ratio.d;
  if (magnitude !== 0n && hundredths === 0n) return `≈ ${sign}<0.01 bp`;
  const rounded = hundredths * ratio.d !== magnitude * 100n;
  return `${rounded ? '≈ ' : ''}${sign}${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, '0')} bp`;
}

function BpMetric({ value }: { value: string | null | undefined }) {
  const [expanded, setExpanded] = useState(false);
  return <>
    <span className="perp-lens-bp" data-perp-rounded>{formatPerpBp(value ?? null)}</span>
    <details className="perp-lens-exact" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>Exact bp</summary>
      <span data-perp-exact>{value ?? '—'}</span>
    </details>
  </>;
}

/** Requalify original frame evidence and its budget at the action's monotonic time. */
export function perpContextAt(row: QuoteRow | undefined, instrument: Instrument, monitor: QuoteMonitor,
  available: boolean, receivedAt: number | null, remainingSeconds: number, now: number): QuoteLane | null {
  const withinBudget = receivedAt !== null && remainingSeconds * 1000 > Math.max(0, now - receivedAt);
  return quoteAt(row, instrument, monitor, available && withinBudget, receivedAt, now)?.context ?? null;
}

export function perpValues(lane: QuoteLane | null) {
  return {
    oraclePremium: exact(premium(lane?.mark, lane?.oracle)),
    indexPremium: exact(premium(lane?.mark, lane?.index)),
    fundingBp: exact(basisPoints(decimal(lane?.funding))),
  };
}

/** The caller supplies only the independently qualified quoteAt context, not book or trade data. */
export function comparePerp(pin: Observation | null, current: Observation | null) {
  if (!pin || !current || pin.scope !== current.scope
    || !pin.clockId || pin.clockId !== current.clockId || pin.lane.channel !== current.lane.channel
    || !pin.lane.received_mono_ns || !current.lane.received_mono_ns) return null;
  const elapsed = BigInt(current.lane.received_mono_ns) - BigInt(pin.lane.received_mono_ns);
  if (elapsed <= 0n) return null;
  return {
    seconds: exact({ n: elapsed, d: 1000000000n }),
    openInterest: exact(subtract(decimal(current.lane.open_interest), decimal(pin.lane.open_interest))),
    oraclePremium: exact(subtract(premium(current.lane.mark, current.lane.oracle), premium(pin.lane.mark, pin.lane.oracle))),
    indexPremium: exact(subtract(premium(current.lane.mark, current.lane.index), premium(pin.lane.mark, pin.lane.index))),
    fundingBp: exact(basisPoints(subtract(decimal(current.lane.funding), decimal(pin.lane.funding)))),
  };
}

function Clocks({ lane, pinned = false }: { lane: QuoteLane | null; pinned?: boolean }) {
  return <dl className="perp-lens-clocks">
    <div><dt>Receive wall · UTC ns</dt><dd data-perp-current-wall={!pinned ? '' : undefined}>{lane?.received_wall_ns ?? '—'}</dd></div>
    <div><dt>Exchange · UTC ns</dt><dd>{lane?.exchange_ns ?? 'Not supplied'}</dd></div>
    <div><dt>{pinned ? 'Context age at pin' : 'Context observation age'}</dt><dd>{lane ? quoteAge(lane) : 'Unavailable'}</dd></div>
    <div><dt>Receive monotonic · ns</dt><dd data-perp-current-mono={!pinned ? '' : undefined}
      data-perp-pin-mono={pinned ? '' : undefined}>{lane?.received_mono_ns ?? 'Not supplied'}</dd></div>
  </dl>;
}

export function PerpLens({ scope, clockId, lane, contextAt, base, quote, settlement, symbol, reason, synthetic }: {
  scope: string; clockId?: string; lane: QuoteLane | null; contextAt: (now: number) => QuoteLane | null;
  base: string; quote: string; settlement: string | null; symbol: string; reason: string | null; synthetic: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState<Observation | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useId();
  useEffect(() => {
    if (open && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [open]);
  const dismiss = () => {
    dialog.current?.close();
    setOpen(false);
    setPin(null);
    trigger.current?.focus({ preventScroll: true });
  };
  const unavailable = !lane ? `Context unavailable: ${reason ?? 'missing or stale native context'}. No values are carried forward.` : null;
  const launcher = <button ref={trigger} type="button" className="perp-lens-trigger" aria-haspopup="dialog" disabled={!lane}
    title={unavailable ?? 'Inspect native perpetual context and pin an observation to compare. No additional requests.'}
    onClick={() => setOpen(true)}>Perp lens</button>;
  // Closed lenses track qualification only: no rational reduction or observation-row allocation.
  if (!open) return launcher;
  const values = perpValues(lane);
  const previous = pin?.scope === scope && pin.clockId === clockId ? pin : null;
  const old = perpValues(previous?.lane ?? null);
  const comparison = comparePerp(previous, lane ? { scope, clockId, lane } : null);
  const clockEvidence = !!clockId && !!lane?.received_mono_ns && !!previous?.lane.received_mono_ns;
  const fields = [
    { name: 'Mark', field: 'mark', current: lane?.mark, pinned: previous?.lane.mark, unit: quote },
    { name: 'Oracle', field: 'oracle', current: lane?.oracle, pinned: previous?.lane.oracle, unit: quote },
    { name: 'Mark / oracle premium', field: 'oracle-premium', current: values.oraclePremium, pinned: old.oraclePremium, unit: 'bp', bp: true },
    ...(lane?.index !== undefined || previous?.lane.index !== undefined ? [
      { name: 'Index', field: 'index', current: lane?.index, pinned: previous?.lane.index, unit: quote },
      { name: 'Mark / index premium', field: 'index-premium', current: values.indexPremium, pinned: old.indexPremium, unit: 'bp', bp: true },
    ] : []),
    { name: 'Funding · raw fraction', field: 'funding', current: lane?.funding, pinned: previous?.lane.funding, unit: 'interval unknown' },
    { name: 'Funding · basis points', field: 'funding-bp', current: values.fundingBp, pinned: old.fundingBp, unit: 'interval unknown', bp: true },
    { name: 'Open interest', field: 'open-interest', current: lane?.open_interest, pinned: previous?.lane.open_interest, unit: `${base} · base` },
    { name: '24h volume · native notional', field: 'day-notional', current: lane?.day_notional_volume, pinned: previous?.lane.day_notional_volume, unit: quote },
  ];
  return <>
    {launcher}
    <dialog ref={dialog} className="perp-lens" role="dialog" aria-labelledby={title}
      onKeyDown={event => { if (event.key === '/') event.stopPropagation(); }}
      onCancel={event => { event.preventDefault(); dismiss(); }} onClose={dismiss}>
      <header><div><p className="perp-lens-eyebrow">Hyperliquid · default perpetual{synthetic ? ' · synthetic display' : ''}</p>
        <h2 id={title}>Perp lens</h2><p>{symbol} · native context only · same-session comparison</p>
        <p>Quotes: {quote} · Settlement: {settlement ?? 'unknown'} · no currency conversion</p></div>
        <button type="button" autoFocus onClick={dismiss} aria-label="Close Perp lens">Close</button></header>
      <div className="perp-lens-status" role="status" data-state={lane ? 'current' : 'unavailable'}>
        {unavailable ?? 'Independently current context · missing fields remain unavailable'}
      </div>
      <section aria-label="Current context clocks" data-perp-scope={scope} data-perp-clock-id={clockId}><Clocks lane={lane} /></section>
      <div className="perp-lens-table" role="region" aria-label="Native perpetual observations" tabIndex={0}>
        <table><thead><tr><th scope="col">Observation</th><th scope="col">Current</th>{previous && <th scope="col">Historical pin</th>}<th scope="col">Units / context</th></tr></thead>
          <tbody>{fields.map(field => <tr key={field.field} className={field.bp ? 'perp-lens-key' : undefined}><th scope="row">{field.name}</th>
            <td data-perp-field={field.field}>{field.bp ? <BpMetric value={field.current} /> : field.current ?? '—'}</td>
            {previous && <td>{field.bp ? <BpMetric value={field.pinned} /> : field.pinned ?? '—'}</td>}
            <td>{field.unit}</td></tr>)}</tbody></table>
      </div>
      <p className="perp-lens-note">≈ rounded to 0.01 bp; signed &lt;0.01 is nonzero. Exact values expand beside each metric.</p>
      <p className="perp-lens-note">Funding: raw-rate interval unknown; payment every 1h (documented). No annualization or realized cashflow.</p>
      <section className="perp-lens-comparison" aria-label="Pinned observation comparison">
        <div className="perp-lens-actions"><h3>Observation change</h3>
          <button type="button" disabled={!lane} onClick={() => {
            const current = contextAt(performance.now());
            if (current) setPin({ scope, clockId, lane: current });
          }}>{previous ? 'Replace pin with current' : 'Pin current observation'}</button>
          <button type="button" disabled={!previous} onClick={() => setPin(null)}>Reset pin</button></div>
        {previous ? <><details className="perp-lens-pin-clocks" data-perp-scope={previous.scope} data-perp-clock-id={previous.clockId}><summary>Pin clocks · receive wall ns <strong data-perp-pin-time>{previous.lane.received_wall_ns}</strong></summary>
          <Clocks lane={previous.lane} pinned /></details>
          {comparison ? <p data-perp-elapsed>{comparison.seconds} s between same-clock monotonic receipts; not continuous coverage.</p>
            : <p>{!lane ? 'Comparison blocked until current context is qualified.'
              : !clockEvidence ? 'Comparison unavailable: monitor clock identity or monotonic receipt is missing. No wall-clock fallback.'
                : lane.channel !== previous.lane.channel ? 'Comparison unavailable: context channel changed.'
                  : 'Waiting for a strictly later monotonic receipt. Equal or regressed monotonic timestamps are not compared.'}</p>}
          <dl className="perp-lens-deltas">
            <div><dt>Open interest change · {base} base</dt><dd data-perp-delta="open-interest">{comparison?.openInterest ?? '—'}</dd></div>
            <div key="oracle"><dt>Mark / oracle premium change</dt><dd data-perp-delta="oracle-premium"><BpMetric value={comparison?.oraclePremium} /></dd></div>
            {(lane?.index !== undefined || previous.lane.index !== undefined) && <div key="index"><dt>Mark / index premium change</dt><dd data-perp-delta="index-premium"><BpMetric value={comparison?.indexPremium} /></dd></div>}
            <div key="funding"><dt>Funding change · interval unknown</dt><dd data-perp-delta="funding-bp"><BpMetric value={comparison?.fundingBp} /></dd></div>
          </dl>
        </> : <p>Pin explicitly, then compare a later native observation. Nothing is pinned automatically.</p>}
      </section>
      <details className="perp-lens-method"><summary>Method &amp; limitations</summary>
        <p>Premium = (mark / reference − 1) × 10,000 bp. Mark and reference must be positive; each reference qualifies independently. Index is shown only when observed, not as spot basis. Exact inspection preserves terminating decimals and reduced fractions; only the prominent bp display is rounded.</p>
        <p>Funding bp = raw rate × 10,000. Rate interval is not supplied by this lane. Payment: every 1h (documented Hyperliquid frequency), not an inferred rate interval, next-payment time or realized payment. No annualization.</p>
        <p>OI is base quantity, not repriced notional; unchanged OI remains zero even when mark moves. Zero OI and funding are valid observations. These observations do not identify longs, shorts, positioning intent or settlement. Age includes browser residency, not exchange-to-screen latency. Pins clear on close, source/session/generation, market, metadata or quote epoch changes.</p>
        <p>Elapsed time uses strictly advancing monotonic receipts on the same monitor, configuration and channel. Wall and exchange times are provenance only; clock corrections cannot change elapsed time. Monitor clock: <span data-perp-monitor-id>{clockId ?? 'Not supplied'}</span>. Monitor identity or configuration changes clear pins.</p>
      </details>
      <footer>Native context only · local comparison · no persistence, extra watches or requests.</footer>
    </dialog>
  </>;
}
