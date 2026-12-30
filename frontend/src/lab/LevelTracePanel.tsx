import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { elapsedLabel, timeLabel } from './model';
import type { Depth, Print, Series } from './model';
import { suggestedSide, traceLevel } from './level-model';
import type { LevelFlow, LevelPoint, LevelTarget, LevelTrace } from './level-model';
import type { BookSide, ResolveDepth } from './depth-model';
import { explainEvent } from './event-explanation';
import { snapshotSweep } from './snapshot-sweep';
import { PathLesson } from './PathLesson';
import './level-trace.css';

const PRINT_PAGE = 25;
const TRAIL_LIMIT = 48;
const missing = 'Unavailable';
const orderCount = (count: number) => `${count} ${count === 1 ? 'order' : 'orders'}`;

function clock(series: Series, t: bigint): string {
  if (series.basis === 'mono') return timeLabel(series, t);
  const date = new Date(Number(t / 1_000_000n)).toISOString().slice(0, 10);
  return `${date} ${timeLabel(series, t)} UTC`;
}
function signed(value: string | null): string {
  return value === null ? missing : value.startsWith('-') || value.startsWith('+') ? value : `+${value}`;
}
function size(value: string | null, unit: string): string {
  return value === null ? missing : `${value} ${unit}`;
}
function sampleClock(series: Series, t: bigint, anchor: bigint): string {
  if (series.basis === 'mono') return timeLabel(series, t);
  return new Date(Number(t / 1_000_000n)).toISOString().slice(0, 10)
    === new Date(Number(anchor / 1_000_000n)).toISOString().slice(0, 10)
    ? timeLabel(series, t) : clock(series, t);
}
function pointStatus(point: LevelPoint, side: BookSide, unit: string): string {
  if (point.bin) {
    const { low, high, size } = point.bin;
    return `Observed price bin · ${side} [${low}, ${high}) · ${size} ${unit} aggregate`;
  }
  if (point.status === 'other side') return `Other side at this price · ${side === 'bid' ? 'ask' : 'bid'} only`;
  const status = point.status === 'best' ? 'Best' : point.status === 'away' ? 'Away from best'
    : point.status === 'not observed' ? 'Price not observed'
      : point.status === 'outside depth' ? 'Outside supplied depth'
        : point.status === 'price bin' ? 'Observed price bin'
          : point.status === 'bin unavailable' ? 'Bin unavailable' : 'Ambiguous depth';
  return `${status} · ${side}`;
}
function observedAge(book: Depth, anchor: bigint): string {
  return anchor >= book.observed ? elapsedLabel(anchor - book.observed) : 'Unavailable · observation is later than anchor';
}
function BookObservation({ series, point, trace, anchor, label }: {
  series: Series; point: LevelPoint | null; trace: LevelTrace; anchor: bigint; label: string;
}) {
  const unit = series.base ?? 'base';
  const nativePrint = series.step !== null && trace.target.kind === 'print';
  return <div className="level-trace-observation">
    <div className="level-trace-observation-head"><strong>{label}</strong><span>{point ? sampleClock(series, point.book.t, anchor) : label === 'Later sample' ? 'No later sample' : 'No earlier sample'}</span></div>
    {point ? <>
      <div className="level-trace-observation-value">
        {nativePrint && <small>Exact {trace.side} size</small>}
        <b>{size(point.size, unit)}</b>
        <span>{pointStatus(point, trace.side, unit)}{!nativePrint && ` · ${point.orders === null ? 'Orders unavailable' : orderCount(point.orders)}`}</span>
      </div>
      <div className="level-trace-age">{(series.basis === 'mono' || point.book.observed !== point.book.t) && <>Source observation {sampleClock(series, point.book.observed, anchor)} · </>}age at {label === 'Earlier sample' ? 'selected event' : 'exclusive cutoff'} {observedAge(point.book, anchor)}</div>
    </> : <div className="level-trace-muted">Missing size is not zero.</div>}
  </div>;
}
function intervalBounds(series: Series, { before, after, target }: LevelTrace, reservoir: boolean): string {
  const start = before ? `After ${sampleClock(series, before.book.t, target.t)}`
    : `From admitted start ${sampleClock(series, series.start, target.t)}`;
  // Reservoir admits the inclusive millisecond playhead with a +1 ms exclusive limit.
  const end = after ? `before ${sampleClock(series, after.book.t, target.t)}`
    : reservoir ? `through playhead ${sampleClock(series, series.end - 1_000_000n, target.t)}`
      : `before admitted cutoff ${sampleClock(series, series.end, target.t)}`;
  return `${start} · ${end}`;
}
function FlowSummary({ flow, unit, label, bounds, includesPin }: {
  flow: LevelFlow; unit: string; label: string; bounds?: string; includesPin?: boolean;
}) {
  return <section className="level-trace-flow" role="region" aria-label={label}>
    <div className="level-trace-section-head"><strong>{label}</strong><span>{flow.prints.length} observed {flow.prints.length === 1 ? 'print' : 'prints'}</span></div>
    {includesPin && <div className="level-trace-contained">Cumulative · includes timestamp total; do not add</div>}
    {bounds && <div className="level-trace-bounds">{bounds}</div>}
    <dl className="level-trace-flow-values">
      <div><dt>Sell</dt><dd>{size(flow.sell, unit)}</dd></div>
      <div><dt>Buy</dt><dd>{size(flow.buy, unit)}</dd></div>
      <div><dt>Unknown side</dt><dd>{size(flow.unknown, unit)}</dd></div>
      <div><dt>All observed</dt><dd>{size(flow.volume, unit)}</dd></div>
    </dl>
  </section>;
}
function nativeReceiptAge(series: Series, print: Print): string {
  const received = print.asof?.receive_mono_ns;
  if (!received || !/^\d+$/.test(received)) return missing;
  const age = series.end - BigInt(received);
  return age > 0n ? elapsedLabel(age) : missing;
}
function PrintLedger({ series, prints, title }: { series: Series; prints: readonly Print[]; title: string }) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(prints.length / PRINT_PAGE));
  const current = Math.min(page, pages - 1);
  const first = current * PRINT_PAGE;
  return <details className="level-trace-disclosure">
    <summary>{title} · {prints.length} {prints.length === 1 ? 'print' : 'prints'}</summary>
    <div className="level-trace-table-scroll" role="region" tabIndex={0} aria-label={title}>
      <table><thead><tr><th scope="col">{series.basis === 'mono' ? 'Admission time' : 'Source UTC'}</th>{series.basis === 'mono' && <th scope="col">Original receipt · monotonic ns</th>}<th scope="col">Side</th><th scope="col">Price ({series.quote})</th><th scope="col">Size ({series.base ?? 'base'})</th></tr></thead>
        <tbody>{prints.slice(first, first + PRINT_PAGE).map((print, index) => <tr key={first + index}>
          <td>{clock(series, print.t)}</td>{series.basis === 'mono' && <td>{print.asof?.receive_mono_ns ?? missing}<small><br/>Age to cutoff {nativeReceiptAge(series, print)}</small></td>}<td>{print.side}</td><td>{print.price}</td><td>{print.size}</td>
        </tr>)}</tbody>
      </table>
      {!prints.length && <p className="level-trace-muted">No retained prints in this scope; not a zero-flow claim.</p>}
    </div>
    {series.basis === 'mono' && <p className="level-trace-muted">Original receipt is separate from admission; its age is not book age. Open each print in the main tape for source clocks and attribution.</p>}
    <div className="level-trace-pagination"><button type="button" disabled={current === 0} onClick={() => setPage(current - 1)}>Previous</button>
      <span>{prints.length ? first + 1 : 0}–{Math.min(first + PRINT_PAGE, prints.length)} / {prints.length}</span>
      <button type="button" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>Next</button></div>
    <p className="level-trace-muted">Rows sharing a timestamp have no established execution order or parent-order identity.</p>
  </details>;
}
function SampleTrail({ series, trace }: { series: Series; trace: LevelTrace }) {
  const points = trace.points.slice(-TRAIL_LIMIT);
  const unit = series.base ?? 'base';
  return <details className="level-trace-disclosure"><summary>Admitted sample trail · {trace.points.length} samples</summary>
    <p className="level-trace-muted">Dated observations only; gaps, side flips, missing rows and stale endpoints do not describe a continuous path. Showing at most the latest {TRAIL_LIMIT} admitted samples.</p>
    <div className="level-trace-table-scroll" role="region" tabIndex={0} aria-label="Admitted book samples"><table><thead><tr>
      <th scope="col">Sample / observation</th><th scope="col">{trace.grouped ? 'Bin' : 'Exact'} {trace.side} size ({unit})</th><th scope="col">{series.step === null ? 'Status / touch' : 'Bin status'}</th>
    </tr></thead><tbody>{points.map((point, index) => <tr key={`${point.book.ref}:${point.book.t}:${index}`}>
      <td>{clock(series, point.book.t)}<br/><small>Observed {clock(series, point.book.observed)} · age to cutoff {observedAge(point.book, series.end)}</small></td>
      <td>{point.size ?? missing}{point.orders !== null && <small><br/>{orderCount(point.orders)}</small>}</td>
      <td>{pointStatus(point, trace.side, unit)}{series.step === null && <small><br/>Bid {point.bestBid ?? missing} / ask {point.bestAsk ?? missing}
        {point.spread !== null && <> · spread {point.spread} {series.quote}</>}
        {point.touchImbalance !== null && <> · touch imbalance {point.touchImbalance}</>}</small>}</td>
    </tr>)}</tbody></table></div>
    {!points.length && <p className="level-trace-muted">No admitted book samples.</p>}
  </details>;
}
function useDisclosureScroll(open: boolean) {
  const disclosure = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = disclosure.current;
    if (!open || !element) return;
    const rail = element.closest<HTMLElement>('.level-trace');
    if (!rail) return;
    const header = rail.querySelector<HTMLElement>('.level-trace-anchor');
    const top = rail.getBoundingClientRect().top + rail.clientTop + (header?.offsetHeight ?? 0);
    // Reveal the opened body below the sticky identity, without scrolling any ancestor.
    rail.scrollTop += element.getBoundingClientRect().top - top;
  }, [open]);
  return disclosure;
}
function Explanation({ trace, wide, unit }: { trace: LevelTrace; wide: boolean; unit: string }) {
  const [open, setOpen] = useState(false);
  const disclosure = useDisclosureScroll(open);
  const explanation = open ? explainEvent(trace, wide, unit) : null;
  return <section className="level-trace-disclosure" ref={disclosure}>
    <button type="button" aria-label="Explain this event" aria-expanded={open} onClick={() => setOpen(!open)}>Explain this event</button>
    {explanation && <dl className="level-trace-explanation">
      <div><dt>Observed</dt> <dd>{explanation.observed}</dd></div>
      {explanation.calculated !== null && <div><dt>Calculated</dt> <dd>{explanation.calculated}</dd></div>}
      <div><dt>Unknown</dt> <dd>{explanation.unresolved}</dd></div>
      <div><dt>Evidence needed</dt> <dd>{explanation.needed}</dd></div>
    </dl>}
  </section>;
}
function SnapshotSweep({ series, t }: { series: Series; t: bigint }) {
  const [open, setOpen] = useState(false);
  const disclosure = useDisclosureScroll(open);
  const sweep = useMemo(() => open ? snapshotSweep(series, t) : null, [open, series, t]);
  return <section className="level-trace-disclosure" ref={disclosure}>
    <button type="button" aria-label="Snapshot sweep" aria-expanded={open} onClick={() => setOpen(!open)}>Snapshot sweep</button>
    {sweep && <div className="level-trace-sweep"><p>Counterfactual against one strictly earlier displayed snapshot; not a fill, execution sequence, parent order or executable cost.</p>
      {sweep.status === 'unavailable' ? <p>Unavailable · {sweep.reason}</p> : <>
        <p>Sample {clock(series, sweep.sample)} · age at group {elapsedLabel(t - sweep.sample)}. Whole timestamp group {sweep.side} size {sweep.requested} {series.base ?? 'base'}.</p>
        <dl className="level-trace-flow-values">
          <div><dt>Visible matched</dt><dd>{sweep.matched} {series.base ?? 'base'}</dd></div>
          <div><dt>Beyond supplied depth</dt><dd>{sweep.remainder} {series.base ?? 'base'}</dd></div>
          <div><dt>Levels traversed</dt><dd>{sweep.levels}</dd></div>
          <div><dt>Best → last ({series.quote})</dt><dd>{sweep.best} → {sweep.last}</dd></div>
          <div><dt>Display-only VWAP ({series.quote})</dt><dd>{sweep.vwap === null ? 'Unavailable · partial depth' : sweep.levels > 1 ? `≈${sweep.vwap}` : sweep.vwap}</dd></div>
        </dl>
        {sweep.status === 'partial' && <p>Partial: supplied depth cannot cover the full group. No extrapolated VWAP.</p>}
      </>}
    </div>}
  </section>;
}
function TraceContent({ series, target, onClose, resolveDepth }: { series: Series; target: LevelTarget; onClose: () => void; resolveDepth: ResolveDepth }) {
  const [manualSide, setManualSide] = useState<BookSide | null>(null);
  const suggested = useMemo(() => suggestedSide(series, target, resolveDepth), [series, target, resolveDepth]);
  const side = manualSide ?? suggested;
  const [wide, setWide] = useState(target.kind === 'book');
  const trace = useMemo(() => side === null ? null : traceLevel(series, target, side, resolveDepth), [series, target, side, resolveDepth]);
  const unit = series.base ?? 'base';
  const group = series.step !== null && target.kind === 'book';
  const high = trace?.high;
  const anchor = clock(series, target.t);
  const earlier = trace?.before ?? null;
  const later = trace?.after ?? null;
  const bracketed = earlier !== null && later !== null;
  const intervalLabel = target.kind === 'print'
    ? `${bracketed ? 'Between samples' : 'No bracket'} · same exact price`
    : `${bracketed ? 'Between book samples' : 'No bracket'} · ${group ? 'native price bin' : 'exact price'}`;
  const visibleEarlier = target.kind === 'print' && !wide && earlier && earlier.book.observed >= target.t ? null : earlier;
  const tied = target.kind === 'print' ? trace?.points.find(point =>
    (point.book.t === target.t || point.book.observed === target.t)
    && (wide || point.book.t <= target.t && point.book.observed <= target.t)) : null;
  const reason = trace?.reasons ?? [];
  const synthetic = /synthetic/i.test(series.source);
  const reservoir = series.basis === 'utc' && !synthetic && /reservoir/i.test(series.source);
  const aligned = side === 'bid' ? 'sells' : 'buys';
  return <aside className="level-trace" aria-label="Level investigation">
    <div className="level-trace-anchor">
      <div className="level-trace-top"><span>Level investigation · {series.symbol}{trace && ' · records below ↓'}</span><button type="button" onClick={onClose}>Back to events</button></div>
      <header className="level-trace-identity">
        <h2>{group ? `[${target.price}, ${high ?? 'unavailable'})` : target.price} <small>{series.quote}</small></h2>
        <p>{target.kind === 'print' ? 'Pinned timestamp + price' : 'Selected sample'} · {anchor}</p>
        {group && <p className="level-trace-muted">Half-open [low, high) native price bin · not an exact-price queue</p>}
        <p className="level-trace-muted">{series.basis === 'mono' ? `${synthetic ? 'Synthetic · ' : ''}monotonic admission, not UTC or source receipt` : `${reservoir ? 'Reservoir · ' : synthetic ? 'Synthetic · ' : ''}Source UTC`} · observed subset · {unit} sizes</p>
      </header>
    </div>
    <div className="level-trace-controls">
      <label>Resting side <select aria-label="Resting side" value={side ?? ''} onChange={event => setManualSide(event.target.value as BookSide)}>
        {side === null && <option value="" disabled>Choose bid or ask</option>}<option value="bid">Bid</option><option value="ask">Ask</option>
      </select></label>
      {target.kind === 'print' && <div className="level-trace-scope" role="group" aria-label="Evidence scope">
        <button type="button" aria-pressed={!wide} onClick={() => setWide(false)}>At timestamp</button>
        <button type="button" aria-pressed={wide} onClick={() => setWide(true)}>Between samples</button>
      </div>}
    </div>
    {side === null ? <p className="level-trace-prompt">Mixed or unknown trade sides cannot choose a resting side. Select bid or ask to inspect dated book evidence; this does not attribute trades to that queue.</p>
      : trace === null ? <p className="level-trace-prompt">This price and timestamp are no longer admitted in this source window. Return to events and pin an admitted level.</p>
        : <>
          {target.kind === 'print' && <FlowSummary flow={trace.narrow} unit={unit} label="At timestamp · exact price" />}
          {wide && <FlowSummary flow={trace.wider} unit={unit} bounds={intervalBounds(series, trace, reservoir)}
            label={intervalLabel} includesPin={target.kind === 'print'} />}
          <section className="level-trace-book" aria-label="Dated book evidence">
            <div className="level-trace-section-head"><strong>{!wide ? 'Closest strictly earlier book' : bracketed ? 'Dated book bracket' : 'Incomplete book bracket'}</strong><span>Observed, not a continuous quote</span></div>
            <div className="level-trace-endpoints">
              <BookObservation series={series} point={visibleEarlier} trace={trace} anchor={target.t} label="Earlier sample" />
              {wide && <BookObservation series={series} point={later} trace={trace} anchor={series.end}
                label={target.kind === 'print' && later ? `Later sample · ${elapsedLabel(later.book.t - target.t)} after pin` : 'Later sample'} />}
            </div>
            {target.kind === 'print' && !wide && earlier && !visibleEarlier && <p className="level-trace-prompt">Prior sample's source observation is at or after the pin; not a strictly earlier observation.</p>}
            {tied && <p className="level-trace-tied">{tied.book.observed === target.t ? 'Book observed at the pin' : 'Book sampled at the pin'} · sample {sampleClock(series, tied.book.t, target.t)}{tied.book.observed !== tied.book.t && ` · receipt ${sampleClock(series, tied.book.observed, target.t)}`} · {series.step !== null && 'Exact size: '}{size(tied.size, unit)} · {pointStatus(tied, side, unit)} · ordering with tied prints unresolved.</p>}
            {wide && <div className="level-trace-math"><div><span>Displayed {side} change (later − earlier)</span><strong>{signed(trace.change)}{trace.change !== null && ` ${unit}`}</strong></div>
              <div><span>Arithmetic residual (change + observed {aligned})</span><strong>{signed(trace.residual)}{trace.residual !== null && ` ${unit}`}</strong></div>
              {trace.residual !== null && <p>Assumes observed interval {aligned} removed displayed {side} size.</p>}
            </div>}
            <p className="level-trace-path">Path unknown · {!wide ? 'a prior sample cannot establish size at the print.'
              : !bracketed ? 'missing book endpoint.'
                : 'no proof of refill, cancellation or hidden liquidity.'}</p>
          </section>
          <Explanation trace={trace} wide={wide} unit={unit} />
          {wide && reason.length > 0 && <ul className="level-trace-reasons" aria-label="Comparison limits">{reason.map((item, index) => <li key={`${index}:${item}`}>{item}</li>)}</ul>}
          {target.kind === 'print' && <SnapshotSweep series={series} t={target.t} />}
          <PathLesson />
          {target.kind === 'print' && <PrintLedger series={series} prints={trace.narrow.prints} title="Pinned timestamp prints" />}
          {wide && <>
            <PrintLedger series={series} prints={trace.wider.prints} title={bracketed ? 'Between-sample prints at level' : 'Unbracketed prints at level'} />
            {trace.boundary.length > 0 && <PrintLedger series={series} prints={trace.boundary} title="Prints tied to sample boundary · excluded from interior" />}
            <SampleTrail series={series} trace={trace} />
          </>}
          <details className="level-trace-disclosure"><summary>Evidence and arithmetic</summary>
            <p className="level-trace-cutoff">Exclusive arithmetic cutoff · {series.end.toString()} ns · {series.basis === 'mono' ? 'monotonic' : 'source UTC'}; not a book observation</p>
            <p>{target.kind === 'print' ? 'Pinned exact print price' : group ? 'Pinned native book bin' : 'Pinned exact book price'} · {series.source}. {series.basis === 'mono' ? 'Monotonic elapsed admission time, not UTC or original receipt.' : 'Source UTC, not your current market header.'} Sizes in {unit}, prices in {series.quote}.</p>
            {series.step !== null && <p>{target.kind === 'print' ? 'Native price is exact for this print; sampled native bins cannot establish resting size at that exact price.' : 'Half-open [low, high) native price bin; aggregated size is not an exact-price queue.'}</p>}
            {[visibleEarlier, ...(wide ? [later] : [])].map((point, index) => point && <p className="level-trace-quote" key={`${point.book.ref}:${index}`}>
              {index === 0 ? 'Earlier' : 'Later'} sample {clock(series, point.book.t)} · source observation {clock(series, point.book.observed)}
              {point.book.t !== point.book.observed && ' (sample frontier differs from source receipt)'}.
              Best bid {point.bestBid ?? missing} / ask {point.bestAsk ?? missing} {series.quote}
              {point.spread !== null && <> · spread {point.spread} {series.quote}</>}
              {point.touchImbalance !== null && <> · touch imbalance {point.touchImbalance} (quote-derived, not OFI)</>}
              {series.basis === 'mono' && <>
                <span className="level-trace-provenance">Sampling frontier t={point.book.t.toString()} ns · original receipt observed={point.book.observed.toString()} ns · monotonic.</span>
                <span className="level-trace-provenance">Native reference [session, clock, ingest ordinal, event index, receipt ns] · {point.book.ref}</span>
                <span className="level-trace-provenance">Continuity segment · {point.book.segment}</span>
              </>}
            </p>)}
            {target.kind === 'print' && <p>At timestamp counts every admitted print at the pinned price and time, including ties. Between samples includes those prints, not the whole selected bucket.</p>}
            <p>Interval totals exclude prints tied to either book boundary. A missing endpoint extends the count to the admitted limit, not an observed sample. Equal times do not establish order.</p>
            <p>Residual = displayed {side} change + observed {aligned} in that interval, assuming those prints removed displayed size. It requires comparable adjacent samples and continuous observed flow, not proof of complete executions. It cannot identify additions, cancellations or hidden liquidity.</p>
            <p>Sizes and order counts apply only at the dated observations. Missing rows are not zero.{series.basis === 'mono' && ' Receipt and sampling frontier are separate monotonic times; age refers to receipt.'}</p>
          </details>
        </>}
  </aside>;
}
export function LevelTracePanel({ series, target, onClose, resolveDepth }: { series: Series; target: LevelTarget; onClose: () => void; resolveDepth: ResolveDepth }) {
  return <TraceContent key={`${target.kind}:${target.t}:${target.price}:${target.kind === 'book' ? `${target.side}:${target.ref}` : ''}`} series={series} target={target} onClose={onClose} resolveDepth={resolveDepth} />;
}
