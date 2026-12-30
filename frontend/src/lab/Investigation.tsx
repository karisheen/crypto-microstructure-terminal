import { useEffect, useMemo, useRef, useState } from 'react';
import { compareDepth, depthFraction } from '../depth-ladder-model';
import { compareRankedBins, elapsedLabel, formatQty, formatResponse, hasKnownSide, meetsMultiple, timeLabel } from './model';
import type { Bin, PlotProps, Series } from './model';
import './investigation.css';

type Props = PlotProps & { onSeek?: (ns: bigint) => void };
type Filter = 'all' | 'burst' | 'stalled' | 'fading';
type Bookmark = { id: string; start: bigint; end: bigint };
const BOOKMARK_LIMIT = 8;
const PRINT_PAGE = 25;

function intervalId(bin: Bin): string { return `${bin.start}:${bin.end}`; }
function intervalLabel(series: Series, bin: Bin): string {
  return `${timeLabel(series, bin.start)}–${timeLabel(series, bin.end)}`;
}
function multiple(value: number | null): string { return value === null ? 'Unavailable' : `${value.toFixed(2)}×`; }
function observedValue(bin: Bin, value: string): string {
  return bin.prints.length ? value : 'Unavailable';
}
function vwapLabel(value: string | null): string {
  if (value === null) return 'Unavailable';
  const [whole = '0', fraction = ''] = value.split('.');
  const digits = whole + fraction;
  const first = digits.search(/[1-9]/);
  if (first < 0) return '≈ 0';
  const exponent = whole.length - first - 1;
  const significant = digits.slice(first, first + 8).replace(/0+$/, '');
  const formatted = exponent < -6 || exponent > 8
    ? `${significant[0]}${significant.length > 1 ? `.${significant.slice(1)}` : ''}e${exponent >= 0 ? '+' : ''}${exponent}`
    : exponent < 0
      ? `0.${'0'.repeat(-exponent - 1)}${significant}`
      : significant.length <= exponent + 1
        ? significant.padEnd(exponent + 1, '0')
        : `${significant.slice(0, exponent + 1)}.${significant.slice(exponent + 1)}`;
  return `≈ ${formatted}`;
}
function classifiable(bin: Bin): boolean {
  return bin.prints.length > 0 && bin.closed && bin.segment !== null && compareDepth(bin.unknown, '0') === 0;
}
function activity(bin: Bin): string {
  if (bin.prints.length === 0) return 'No observed prints';
  if (!bin.closed) return 'Partial · unclassified';
  if (!classifiable(bin)) return 'Unclassified';
  const flags = [];
  if (bin.burst) flags.push('Burst');
  if (bin.stalled) flags.push('Absorption proxy');
  if (bin.fading) flags.push('Exhaustion proxy');
  return flags.length ? flags.join(' · ') : 'Observed activity';
}
function pressure(bin: Bin, known: boolean): string {
  if (!known) return 'Unavailable';
  const buy = depthFraction(bin.buy, bin.volume), sell = depthFraction(bin.sell, bin.volume);
  if (buy === null || sell === null) return 'Unavailable';
  return `${(buy * 100).toFixed(1)}% buy / ${(sell * 100).toFixed(1)}% sell`;
}
function afterStatus(series: Series, bins: readonly Bin[], bin: Bin, field: 'after' | 'nextFromFinal'): string {
  const current = bins.find(item => item.start === bin.start && item.end === bin.end);
  if (!current) return 'Unavailable · outside current analysis window';
  const observedStart = series.observedStart !== undefined && series.observedStart > series.start ? series.observedStart : series.start;
  if (bin.start < observedStart) return 'Unavailable · interval starts before retained observations';
  if (bin.closed && !bin.prints.length) return 'Unavailable · no observed prints';
  if ((bin.cvd === null && (bin.cvdReason === 'continuity_gap' || bin.cvdReason === 'segment_change' || bin.cvdReason === 'unknown_side'))
    || (bin.prints.length > 0 && (bin.segment === null || compareDepth(bin.unknown, '0') !== 0 || compareDepth(bin.volume, '0') <= 0))) {
    return 'Unavailable · missing or incomparable event evidence';
  }
  const nextEnd = bin.end + (bin.end - bin.start);
  if (series.coverageEnd !== undefined && nextEnd > series.coverageEnd) {
    return 'Unavailable · next interval extends beyond historical extract';
  }
  if (!bin.closed) return series.basis === 'mono'
    ? 'Unavailable · partial interval in frozen native snapshot'
    : 'Pending · selected interval is partial';
  const next = bins.find(item => item.start === bin.end && item.end === nextEnd);
  if (next && ((next.cvd === null && (next.cvdReason === 'continuity_gap' || next.cvdReason === 'segment_change' || next.cvdReason === 'unknown_side'))
    || (next.prints.length > 0 && (next.segment !== bin.segment || compareDepth(next.unknown, '0') !== 0)))) {
    return 'Unavailable · missing or incomparable adjacent evidence';
  }
  if (series.end < nextEnd || (next && !next.closed)) return series.basis === 'mono'
    ? 'Unavailable · next interval not observed in frozen native snapshot'
    : 'Pending · next interval has not closed';
  if (next && current[field] !== null) return formatResponse(current, field);
  return 'Unavailable · missing or incomparable adjacent evidence';
}
function finalAge(series: Series, bin: Bin): string {
  const cutoff = bin.end < series.end ? bin.end : series.end;
  return bin.finalTime === null ? 'Unavailable · no comparable final group' : elapsedLabel(cutoff - bin.finalTime);
}
function finalCount(bin: Bin): string {
  if (bin.finalTime === null) return 'Unavailable';
  let count = 0;
  for (const print of bin.prints) if (print.t === bin.finalTime) count++;
  return String(count);
}
function responseRows(series: Series, bins: readonly Bin[]): readonly (readonly [string, (bin: Bin) => string])[] {
  return [
    ['Event VWAP → next VWAP', bin => afterStatus(series, bins, bin, 'after')],
    ['Final group → next VWAP', bin => afterStatus(series, bins, bin, 'nextFromFinal')],
    ['In-bin response', bin => bin.response === null ? 'Unavailable · needs two comparable timestamp groups' : formatResponse(bin, 'response')],
    ['Final group age', bin => finalAge(series, bin)],
    ['Prints', bin => String(bin.prints.length)],
  ];
}
function ResponseContext({ series }: { series: Series }) {
  return <p className="flow-invest-note">
    In-bin response: first → last timestamp-group VWAP. Age: to exclusive cutoff on {series.basis === 'utc' ? 'source UTC' : 'the native admission frontier, not receipt time'}.
    {' '}Benchmarks are not executable markouts.
  </p>;
}
function ExactInterval({ series, bin }: { series: Series; bin: Bin }) {
  const cutoff = bin.end < series.end ? bin.end : series.end;
  return <dl className="flow-invest-stats">
    <div><dt>Interval start · ns</dt><dd>{bin.start.toString()}</dd></div>
    <div><dt>Exclusive cutoff · ns</dt><dd>{cutoff.toString()}</dd></div>
    <div><dt>Final group · {series.basis === 'utc' ? 'source UTC' : 'admission frontier'}</dt><dd>{bin.finalTime === null ? 'Unavailable' : timeLabel(series, bin.finalTime)}</dd></div>
    <div><dt>Final group · ns</dt><dd>{bin.finalTime?.toString() ?? 'Unavailable'}</dd></div>
    <div><dt>Final group age · ns</dt><dd>{bin.finalTime === null ? 'Unavailable' : (cutoff - bin.finalTime).toString()}</dd></div>
    <div><dt>Event reference VWAP ({series.quote})</dt><dd>{vwapLabel(bin.vwap)}</dd></div>
    <div><dt>Final group reference VWAP ({series.quote})</dt><dd>{vwapLabel(bin.finalVwap)}</dd></div>
    <div><dt>Event VWAP · derived decimal</dt><dd>{bin.vwap ?? 'Unavailable'}</dd></div>
    <div><dt>Final group VWAP · derived decimal</dt><dd>{bin.finalVwap ?? 'Unavailable'}</dd></div>
    <div><dt>Final group size · {series.base ?? 'base'}</dt><dd>{bin.finalVolume ?? 'Unavailable'}</dd></div>
    <div><dt>Final group prints</dt><dd>{finalCount(bin)}</dd></div>
  </dl>;
}

function ObservedPrints({ series, bin, label = 'Matched observed prints' }: { series: Series; bin: Bin; label?: string }) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(bin.prints.length / PRINT_PAGE));
  const currentPage = Math.min(page, pages - 1);
  const offset = currentPage * PRINT_PAGE;
  return <details className="flow-invest-prints">
    <summary>{label} · {bin.prints.length}</summary>
    <div className="flow-invest-print-scroll" tabIndex={0} aria-label={label}>
      <table>
        <thead><tr>
          {series.basis === 'mono'
            ? <><th scope="col">Original Receipt (monotonic ns)</th><th scope="col">Admission Frontier (monotonic ns)</th></>
            : <><th scope="col">Source time (UTC)</th><th scope="col">Source time (UTC epoch ns)</th></>}
          <th scope="col">Side</th><th scope="col">Price ({series.quote})</th><th scope="col">Size ({series.base ?? 'base'})</th>
          {series.basis === 'mono' && <th scope="col">Exact evidence</th>}
        </tr></thead>
        <tbody>{bin.prints.slice(offset, offset + PRINT_PAGE).map((print, index) => <tr key={offset + index}>
          {series.basis === 'mono'
            ? <><td>{print.asof?.receive_mono_ns ?? 'Unavailable'}</td><td>{print.t.toString()}</td></>
            : <><td>{timeLabel(series, print.t)}</td><td>{print.t.toString()}</td></>}
          <td className={`flow-invest-${print.side}`}>{print.side}</td><td>{print.price}</td><td>{print.size}</td>
          {series.basis === 'mono' && <td><details className="flow-invest-print-evidence"><summary>Attribution & clocks</summary>
            <dl>
              <dt>Grid continuity segment</dt><dd>{print.gridSegment || 'Unavailable'}</dd>
              {print.asof && <>
                <dt>Session</dt><dd>{print.asof.session_id}</dd>
                <dt>Clock</dt><dd>{print.asof.clock_id}</dd>
                <dt>Ingest ordinal</dt><dd>{print.asof.ingest_ordinal}</dd>
                <dt>Event index</dt><dd>{print.asof.event_index}</dd>
                <dt>Original receipt wall · ns</dt><dd>{print.asof.receive_wall_ns}</dd>
                <dt>Source exchange event wall · ns</dt><dd>{print.asof.exchange_event_wall_ns ?? 'Unavailable'}</dd>
              </>}
            </dl>
          </details></td>}
        </tr>)}</tbody>
      </table>
      {!bin.prints.length && <p className="flow-invest-note">No observed prints in this interval; absence is not evidence of zero market activity.</p>}
    </div>
    <p className="flow-invest-note">{series.basis === 'mono'
      ? 'Original receipt is retained asof evidence, not source event time. Admission frontier controls grouping; distinct late receipts can share a frontier. Grid continuity segment is neither the original event segment nor the browser eligibility key; its presence does not restore withheld flow.'
      : 'Source UTC ties are one timestamp group; row order within a tie does not establish execution order.'}
      {' '}Unknown-side size is observed volume, not signed flow. Exact retained prices and base sizes are not parent orders.
    </p>
    <div className="flow-invest-pagination">
      <button type="button" aria-label="Previous print page" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</button>
      <span>{bin.prints.length ? offset + 1 : 0}–{Math.min(offset + PRINT_PAGE, bin.prints.length)} / {bin.prints.length}</span>
      <button type="button" aria-label="Next print page" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>Next</button>
    </div>
  </details>;
}

function Comparison({ series, bins, saved, selected }: { series: Series; bins: readonly Bin[]; saved: Bin; selected: Bin }) {
  const savedKnown = hasKnownSide(saved), selectedKnown = hasKnownSide(selected);
  const responses = responseRows(series, bins);
  const unit = series.base ?? 'base';
  const coreRows = [
    [`Known delta (${unit})`, savedKnown ? saved.delta : 'Unavailable', selectedKnown ? selected.delta : 'Unavailable'],
    ['Volume multiple', saved.prints.length ? multiple(saved.multiple) : 'Unavailable', selected.prints.length ? multiple(selected.multiple) : 'Unavailable'],
  ];
  const rows = [
    [`Volume (${unit})`, observedValue(saved, saved.volume), observedValue(selected, selected.volume)],
    ['Executed pressure', pressure(saved, savedKnown), pressure(selected, selectedKnown)],
    ['Activity', activity(saved), activity(selected)],
    [`Buy (${unit})`, savedKnown ? saved.buy : 'Unavailable', selectedKnown ? selected.buy : 'Unavailable'],
    [`Sell (${unit})`, savedKnown ? saved.sell : 'Unavailable', selectedKnown ? selected.sell : 'Unavailable'],
    [`Unknown (${unit})`, observedValue(saved, saved.unknown), observedValue(selected, selected.unknown)],
  ];
  return <>
    <h3>Interval comparison</h3>
    <div className="flow-invest-compare-scroll" tabIndex={0} aria-label="Exact interval comparison values">
      <table>
        <thead><tr><th scope="col">Measure</th>{([['A · bookmark', saved], ['B · selection', selected]] as const).map(([label, bin]) =>
          <th scope="col" key={label}><span className="flow-invest-column-label">{label}</span><span className="flow-invest-time">{timeLabel(series, bin.start)}–</span><span className="flow-invest-time">{timeLabel(series, bin.end)}</span></th>
        )}</tr></thead>
        <tbody className="flow-invest-response-rows">{responses.map(([label, value]) => <tr key={label}><th scope="row">{label}</th><td>{value(saved)}</td><td>{value(selected)}</td></tr>)}</tbody>
        <tbody>{coreRows.map(([label, left, right]) => <tr key={label}><th scope="row">{label}</th><td>{left}</td><td>{right}</td></tr>)}</tbody>
      </table>
    </div>
    <ResponseContext series={series} />
    <details className="flow-invest-inputs">
      <summary>Quantities & exact component inputs · A / B</summary>
      <div className="flow-invest-compare-scroll" tabIndex={0} aria-label="Comparison quantity inputs">
        <table>
          <thead><tr><th scope="col">Measure</th><th scope="col">A · bookmark</th><th scope="col">B · selection</th></tr></thead>
          <tbody>{rows.map(([label, left, right]) => <tr key={label}><th scope="row">{label}</th><td>{left}</td><td>{right}</td></tr>)}</tbody>
        </table>
      </div>
      <h4>A · bookmark evidence</h4><ExactInterval series={series} bin={saved} />
      <ObservedPrints key={`a:${intervalId(saved)}`} series={series} bin={saved} label="A · observed prints" />
      <h4>B · selection evidence</h4><ExactInterval series={series} bin={selected} />
    </details>
  </>;
}

function InvestigationSession({ series, bins, selected, onSelect, onSeek }: Props) {
  const [filter, setFilter] = useState<Filter>('all');
  const [minimum, setMinimum] = useState(0);
  const [bookmarks, setBookmarks] = useState<readonly Bookmark[]>([]);
  const [comparisonId, setComparisonId] = useState<string | null>(null);
  const [comparisonRequest, setComparisonRequest] = useState(0);
  const comparisonRef = useRef<HTMLElement>(null);
  const comparisonTrigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!comparisonRequest) return;
    const comparison = comparisonRef.current;
    if (!comparison) return;
    const workspace = comparison.closest<HTMLElement>('.flow-lab-workspace');
    comparison.scrollIntoView({ block: workspace && workspace.clientWidth <= 780 ? 'start' : 'nearest', inline: 'nearest' });
    comparison.focus({ preventScroll: true });
  }, [comparisonRequest]);
  const firstBin = bins[0];
  const width = firstBin ? firstBin.end - firstBin.start : 0n;
  const visibleBookmarks = bookmarks.flatMap(bookmark => {
    if (bookmark.end - bookmark.start !== width || bookmark.start < series.start || bookmark.end > series.end) return [];
    const bin = bins.find(item => item.start === bookmark.start && item.end === bookmark.end && item.closed && item.prints.length > 0);
    return bin ? [{ id: bookmark.id, bin }] : [];
  });
  const inspected = selected ? bins.find(bin => bin.start === selected.start && bin.end === selected.end) ?? null : null;
  const inspectedId = inspected ? intervalId(inspected) : null;
  const inspectedKnown = inspected !== null && hasKnownSide(inspected);
  const inspectedDelta = inspectedKnown ? inspected.delta : 'Unavailable';
  const savedSelection = bookmarks.some(bookmark => bookmark.id === inspectedId);
  const comparison = visibleBookmarks.find(bookmark => bookmark.id === comparisonId);
  const comparing = comparison !== undefined && inspected !== null && comparison.id !== inspectedId;
  const ranked = useMemo(() => bins.filter(bin => {
    if (!bin.prints.length) return false;
    if (!meetsMultiple(bin, minimum)) return false;
    if (filter === 'all') return true;
    return classifiable(bin) && bin[filter];
  }).sort(compareRankedBins), [bins, filter, minimum]);

  function bookmarkInterval() {
    if (!inspected?.prints.length || !inspected.closed || savedSelection || bookmarks.length >= BOOKMARK_LIMIT) return;
    const id = intervalId(inspected);
    // Coordinates survive lens changes; outcomes always come from current bins.
    setBookmarks(previous => [...previous, { id, start: inspected.start, end: inspected.end }]);
    setComparisonId(id);
  }

  function closeComparison() {
    const trigger = comparisonTrigger.current;
    setComparisonId(null);
    trigger?.focus();
  }

  const selectionControls = <>
    <div className="flow-invest-selection-heading"><h3>{inspected ? intervalLabel(series, inspected) : 'Select an interval'}</h3>
      <span>{inspected ? inspected.closed ? 'Closed' : 'Partial' : 'No selection'}</span></div>
    <div className="flow-invest-actions">
      <button type="button" disabled={!inspected?.closed || !inspected.prints.length || savedSelection || bookmarks.length >= BOOKMARK_LIMIT} onClick={bookmarkInterval}>Bookmark interval</button>
      {onSeek && <button type="button" disabled={!inspected?.closed} onClick={() => { if (inspected?.closed) onSeek(inspected.end - 1n); }}>Jump to interval</button>}
    </div>
  </>;

  return <aside className="flow-investigation" aria-label="Event investigation">
    {comparison && <section className="flow-invest-comparison" aria-label="Interval comparison" ref={comparisonRef} tabIndex={-1} onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeComparison(); }
    }}>
      <button className="flow-invest-compare-close" type="button" aria-label="Close interval comparison" onClick={closeComparison}>Close</button>
      {inspected && comparing
        ? <Comparison series={series} bins={bins} saved={comparison.bin} selected={inspected} />
        : <p className="flow-invest-note">Select another interval to compare against this bookmark.</p>}
    </section>}
    {comparing && <section className="flow-invest-selection" aria-label="Selected interval evidence">{selectionControls}</section>}
    <div className="flow-invest-filters">
      <label>Activity<select aria-label="Event filter" value={filter} onChange={event => setFilter(event.target.value as Filter)}>
        <option value="all">All activity</option><option value="burst">Bursts</option><option value="stalled">Absorption proxy</option><option value="fading">Exhaustion proxy</option>
      </select></label>
      <label>Magnitude<select aria-label="Minimum volume multiple" value={minimum} onChange={event => setMinimum(Number(event.target.value))}>
        <option value="0">Any multiple</option><option value="2">≥2× baseline</option><option value="3">≥3× baseline</option><option value="5">≥5× baseline</option>
      </select></label>
    </div>
    <div className="flow-invest-rank-heading"><span>Ranked by multiple, then volume</span><span>{ranked.length} intervals</span></div>
    <ol className="flow-invest-events" aria-label="Ranked intervals">
      {ranked.map((bin, index) => <li key={intervalId(bin)}><button type="button"
        aria-label={`Inspect interval ${intervalLabel(series, bin)}`}
        aria-pressed={inspectedId === intervalId(bin)} onClick={() => onSelect(bin)}>
        <span className="flow-invest-rank">{index + 1}</span>
        <span className="flow-invest-event-main"><span>{intervalLabel(series, bin)}</span><small>{activity(bin)}</small></span>
        <span className="flow-invest-event-value"><b>{bin.multiple === null ? '—' : multiple(bin.multiple)}</b><small title={`${bin.volume} base units`}>{formatQty(bin.volume)} base</small></span>
      </button></li>)}
    </ol>
    {!ranked.length && <p className="flow-invest-note">No observed intervals match this filter.</p>}
    <section className="flow-invest-bookmarks" aria-label="Session bookmarks">
      <div className="flow-invest-bookmark-heading"><h3>Bookmarks · compare A / B</h3><span>{visibleBookmarks.length} relevant · {bookmarks.length}/{BOOKMARK_LIMIT} slots · session only</span>
        <button type="button" disabled={!bookmarks.length} onClick={() => { setBookmarks([]); setComparisonId(null); }}>Clear bookmarks</button></div>
      <div className="flow-invest-bookmark-list">{visibleBookmarks.map(bookmark => <div key={bookmark.id}>
        <button type="button" aria-label={`Recall interval ${intervalLabel(series, bookmark.bin)}`} onClick={() => onSelect(bookmark.bin)}>{intervalLabel(series, bookmark.bin)}</button>
        <button type="button" aria-label={`Compare interval ${intervalLabel(series, bookmark.bin)}`} aria-pressed={comparisonId === bookmark.id} ref={comparisonId === bookmark.id ? comparisonTrigger : null} disabled={!inspected} onClick={() => { setComparisonId(bookmark.id); setComparisonRequest(request => request + 1); }}>Compare</button>
        <button type="button" aria-label={`Remove interval ${intervalLabel(series, bookmark.bin)}`} onClick={() => {
          setBookmarks(previous => previous.filter(item => item.id !== bookmark.id));
          if (comparisonId === bookmark.id) setComparisonId(null);
        }}>Remove</button>
      </div>)}</div>
      {!visibleBookmarks.length && <p className="flow-invest-note">{bookmarks.length ? 'Saved intervals are outside this scope, interval size, or no longer have observed prints.' : 'Bookmark a closed interval with observed prints, select another interval, then Compare.'}</p>}
      {bookmarks.length === BOOKMARK_LIMIT && <p className="flow-invest-note">Bookmark limit reached. Remove an interval or clear bookmarks to save another.</p>}
    </section>
    {!comparing && <section className="flow-invest-selection" aria-label="Selected interval evidence">
      {selectionControls}
      {inspected && <>
        <dl className="flow-invest-stats flow-invest-responses" aria-label="Price response">
          {responseRows(series, bins).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value(inspected)}</dd></div>)}
        </dl>
        <ResponseContext series={series} />
        <dl className="flow-invest-stats">
          <div><dt>Volume multiple</dt><dd>{inspected.prints.length ? multiple(inspected.multiple) : 'Unavailable'}</dd></div>
          <div><dt>Known delta · {series.base ?? 'base'}</dt><dd className={inspectedDelta === 'Unavailable' ? '' : compareDepth(inspected.delta, '0') < 0 ? 'flow-invest-sell' : compareDepth(inspected.delta, '0') > 0 ? 'flow-invest-buy' : ''}>{inspectedDelta}</dd></div>
          <div><dt>Volume · {series.base ?? 'base'}</dt><dd>{observedValue(inspected, inspected.volume)}</dd></div>
          <div className="flow-invest-wide"><dt>Executed pressure</dt><dd>{pressure(inspected, inspectedKnown)}</dd></div>
          <div><dt>Buy · {series.base ?? 'base'}</dt><dd className="flow-invest-buy">{inspectedKnown ? inspected.buy : 'Unavailable'}</dd></div>
          <div><dt>Sell · {series.base ?? 'base'}</dt><dd className="flow-invest-sell">{inspectedKnown ? inspected.sell : 'Unavailable'}</dd></div>
          <div><dt>Unknown · {series.base ?? 'base'}</dt><dd>{observedValue(inspected, inspected.unknown)}</dd></div>
        </dl>
        <div className="flow-invest-proxies"><span>Activity</span><strong>{activity(inspected)}</strong></div>
        <details className="flow-invest-inputs"><summary>Exact interval evidence</summary><ExactInterval series={series} bin={inspected} /></details>
      </>}
    </section>}
    {inspected && <ObservedPrints key={inspectedId} series={series} bin={inspected} label={comparing ? 'B · observed prints' : 'Matched observed prints'} />}
    <details className="flow-invest-method">
      <summary>Thresholds & interpretation</summary>
      <p>Executed activity is not resting liquidity, trader identity, intent, or a price prediction. These are observed summaries, not proof of complete market coverage.</p>
      <p>Volume multiple: interval size ÷ mean size of the previous four adjacent intervals. The current interval and all four baseline intervals must be closed, have positive volume, fully known sides and valid same-segment continuity. Missing or incomparable evidence is unavailable, not zero.</p>
      <p>Burst: ≥2× baseline, ≥3 prints, ≥70% same-side share of total size and no unknown side. Only closed, unambiguous intervals qualify.</p>
      <p>Absorption proxy: a burst with absolute in-bin response ≤1 bp. Exhaustion proxy: only the immediate next interval after a burst, with nonzero same-side size ≤⅓ of the burst and fully known sides. Neither proves absorption or exhaustion.</p>
      <p>In-bin response: 10,000 × (last timestamp-group VWAP ÷ first timestamp-group VWAP − 1). Groups combine all prints at exactly the same {series.basis === 'utc' ? 'source UTC timestamp' : 'admission frontier'}, without ordering ties or replacing the frontier with original receipt time. It requires two distinct timestamps, positive volume, fully known sides and valid continuity within one segment. A partial interval may show its observed in-bin response, but has no multiple, activity classification or next-interval comparison.</p>
      <p>Event VWAP → next VWAP: 10,000 × (next adjacent interval VWAP ÷ selected interval VWAP − 1). Final group → next VWAP instead divides by the selected interval’s final timestamp-group VWAP. Both intervals must be closed, have positive volume, fully known sides and valid same-segment continuity. Pending means a reachable historical interval has not closed at the cutoff; unavailable means missing or incomparable evidence, a next interval beyond the historical extract, or an unobserved next interval in a frozen native snapshot. Both benchmarks are withheld until adjacent close, separate from activity, and never enter classification or ranking. A new burst and exhaustion of the preceding burst can coexist.</p>
      <p>Final group age is the event’s exclusive observed cutoff minus its final group time, not the current wall clock or the next interval’s end. Native age measures admission-frontier distance, not receipt age or exchange-event age. The final group’s base size and reference VWAP expose benchmark sensitivity: a small last group is not a fresh executable quote. These are descriptive comparisons, not markouts, available fills or net returns.</p>
      <p>Executed pressure uses total observed size as denominator, including unknown side. Unknown size contributes to volume and VWAP, never known delta. Without known-side prints, buy and sell totals, pressure and delta are unavailable; balanced observed buys and sells can have a known delta of zero. Empty intervals have no observed volume or signed activity; this is not evidence of zero market activity.</p>
      <p>Source prices, base sizes and totals are exact. VWAP ≈ is truncated to eight significant digits; derived VWAP decimals are not exact rational prices. Multiples use two decimals and responses four; nonzero responses below visible precision retain their sign as &lt;0.0001 bp. Threshold gates use unrounded exact values, not displayed figures. Exact evidence retains integer {series.basis === 'utc' ? 'UTC epoch' : 'monotonic'} nanoseconds without floating-point conversion{series.basis === 'mono' ? ', and the Grid continuity segment supplied by the visualization, not the original event segment or browser eligibility key' : ''}.</p>
      <p>Data context: {series.source}. {series.basis === 'utc' ? 'Historical crossed fills and sparse top-20 book samples do not supply contemporaneous executable quotes or intra-tie ordering.' : 'Native prints belong to the frozen admitted snapshot, with original asof references distinct from admission grouping.'} These bounded observations cannot establish passive absorption, exhaustion, ownership, hidden liquidity or the cause of a price path. No new observations are acquired by inspection.</p>
      <p>All interval boundaries are [start, end). Selecting an interval or pinning Tape evidence never seeks. Jump to interval targets end − 1 nanosecond, including intervals without prints; Tape’s Jump to group targets its observed group timestamp. Both pause historical replay through the existing clock. Bookmarks retain coordinates only, up to eight per session. They are isolated by source owner and interval size, and hidden unless their closed interval has observed prints in the current analysis window. Comparison A is the bookmark and B is the selection, both using current observed evidence.</p>
    </details>
    <p className="flow-invest-caution">Activity proxies only · no inference of liquidity or intent.</p>
  </aside>;
}

export function Investigation(props: Props) {
  return <InvestigationSession key={props.series.key} {...props} />;
}
