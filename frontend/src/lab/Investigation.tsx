import { useEffect, useMemo, useRef, useState } from 'react';
import { compareDepth, depthFraction } from '../depth-ladder-model';
import { compareRankedBins, formatQty, hasKnownSide, meetsMultiple, timeLabel } from './model';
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
function basisPoints(value: number | null): string {
  return value === null ? 'Unavailable' : `${value > 0 ? '+' : ''}${value.toFixed(2)} bp`;
}
function observedValue(bin: Bin, value: string): string {
  return bin.prints.length ? value : 'Unavailable';
}
function vwapLabel(bin: Bin): string {
  if (!bin.prints.length || bin.vwap === null) return 'Unavailable';
  const [whole = '0', fraction = ''] = bin.vwap.split('.');
  const digits = whole + fraction;
  const first = digits.search(/[1-9]/);
  if (first < 0) return '≈ 0';
  const exponent = whole.length - first - 1;
  const significant = digits.slice(first, first + 8).replace(/0+$/, '');
  const value = exponent < -6 || exponent > 8
    ? `${significant[0]}${significant.length > 1 ? `.${significant.slice(1)}` : ''}e${exponent >= 0 ? '+' : ''}${exponent}`
    : exponent < 0
      ? `0.${'0'.repeat(-exponent - 1)}${significant}`
      : significant.length <= exponent + 1
        ? significant.padEnd(exponent + 1, '0')
        : `${significant.slice(0, exponent + 1)}.${significant.slice(exponent + 1)}`;
  return `≈ ${value}`;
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
function afterStatus(series: Series, bins: readonly Bin[], bin: Bin): string {
  if (!bin.prints.length) return 'Unavailable · no observed prints';
  if (!bin.closed) return 'Pending · selected interval is partial';
  const current = bins.find(item => item.start === bin.start && item.end === bin.end);
  if (!current) return 'Unavailable · outside current analysis window';
  if (series.end < bin.end + (bin.end - bin.start)) return 'Pending · next interval has not closed';
  if (current.after !== null) return basisPoints(current.after);
  return 'Unavailable · missing or incomparable adjacent evidence';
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
        <thead><tr><th scope="col">Time ({series.basis === 'utc' ? 'UTC epoch' : 'monotonic'} ns)</th><th scope="col">Side</th><th scope="col">Price ({series.quote})</th><th scope="col">Size (base)</th><th scope="col">Segment</th></tr></thead>
        <tbody>{bin.prints.slice(offset, offset + PRINT_PAGE).map((print, index) => <tr key={offset + index}>
          <td title={timeLabel(series, print.t)}>{print.t.toString()}</td>
          <td className={`flow-invest-${print.side}`}>{print.side}</td><td>{print.price}</td><td>{print.size}</td><td><span className="flow-invest-segment" tabIndex={0} title={print.segment} aria-label={`Segment ${print.segment}`}>{print.segment}</span></td>
        </tr>)}</tbody>
      </table>
      {!bin.prints.length && <p className="flow-invest-note">No observed prints in this interval; absence is not evidence of zero market activity.</p>}
    </div>
    <div className="flow-invest-pagination">
      <button type="button" aria-label="Previous print page" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</button>
      <span>{bin.prints.length ? offset + 1 : 0}–{Math.min(offset + PRINT_PAGE, bin.prints.length)} / {bin.prints.length}</span>
      <button type="button" aria-label="Next print page" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>Next</button>
    </div>
  </details>;
}

function Comparison({ series, bins, saved, selected }: { series: Series; bins: readonly Bin[]; saved: Bin; selected: Bin }) {
  const savedKnown = hasKnownSide(saved), selectedKnown = hasKnownSide(selected);
  const responses = [
    ['In-bin response', saved.prints.length ? basisPoints(saved.response) : 'Unavailable', selected.prints.length ? basisPoints(selected.response) : 'Unavailable'],
    ['Later response', afterStatus(series, bins, saved), afterStatus(series, bins, selected)],
  ];
  const rows = [
    ['Volume multiple', saved.prints.length ? multiple(saved.multiple) : 'Unavailable', selected.prints.length ? multiple(selected.multiple) : 'Unavailable'],
    ['Known delta (base)', savedKnown ? saved.delta : 'Unavailable', selectedKnown ? selected.delta : 'Unavailable'],
    ['Volume (base)', observedValue(saved, saved.volume), observedValue(selected, selected.volume)],
    ['Executed pressure', pressure(saved, savedKnown), pressure(selected, selectedKnown)],
    ['Activity', activity(saved), activity(selected)],
    [`VWAP ≈ (${series.quote})`, vwapLabel(saved), vwapLabel(selected)],
    ['Buy (base)', savedKnown ? saved.buy : 'Unavailable', selectedKnown ? selected.buy : 'Unavailable'],
    ['Sell (base)', savedKnown ? saved.sell : 'Unavailable', selectedKnown ? selected.sell : 'Unavailable'],
    ['Unknown (base)', observedValue(saved, saved.unknown), observedValue(selected, selected.unknown)],
    ['Prints', String(saved.prints.length), String(selected.prints.length)],
  ];
  return <>
    <h3>Interval comparison</h3>
    <div className="flow-invest-compare-scroll" tabIndex={0} aria-label="Exact interval comparison values">
      <table>
        <thead><tr><th scope="col">Measure</th>{([['A · bookmark', saved], ['B · selection', selected]] as const).map(([label, bin]) =>
          <th scope="col" key={label}><span className="flow-invest-column-label">{label}</span><span className="flow-invest-time">{timeLabel(series, bin.start)}–</span><span className="flow-invest-time">{timeLabel(series, bin.end)}</span></th>
        )}</tr></thead>
        <tbody className="flow-invest-response-rows">{responses.map(([label, left, right]) => <tr key={label}><th scope="row">{label}</th><td>{left}</td><td>{right}</td></tr>)}</tbody>
        <tbody>{rows.map(([label, left, right]) => <tr key={label}><th scope="row">{label}</th><td>{left}</td><td>{right}</td></tr>)}</tbody>
      </table>
    </div>
    <details className="flow-invest-inputs">
      <summary>Exact component inputs · A / B</summary>
      <ObservedPrints key={`a:${intervalId(saved)}`} series={series} bin={saved} label="A · observed prints" />
      <ObservedPrints key={`b:${intervalId(selected)}`} series={series} bin={selected} label="B · observed prints" />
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
  useEffect(() => {
    if (!comparisonRequest) return;
    comparisonRef.current?.scrollIntoView({ block: 'nearest' });
    comparisonRef.current?.focus({ preventScroll: true });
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

  return <aside className="flow-investigation" aria-label="Event investigation">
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
      <div className="flow-invest-bookmark-heading"><h3>Bookmarks · compare A / B</h3><span>{bookmarks.length}/{BOOKMARK_LIMIT} · session only</span>
        <button type="button" disabled={!bookmarks.length} onClick={() => { setBookmarks([]); setComparisonId(null); }}>Clear bookmarks</button></div>
      <div className="flow-invest-bookmark-list">{visibleBookmarks.map(bookmark => <div key={bookmark.id}>
        <button type="button" aria-label={`Recall interval ${intervalLabel(series, bookmark.bin)}`} onClick={() => onSelect(bookmark.bin)}>{intervalLabel(series, bookmark.bin)}</button>
        <button type="button" aria-label={`Compare interval ${intervalLabel(series, bookmark.bin)}`} aria-pressed={comparisonId === bookmark.id} disabled={!inspected} onClick={() => { setComparisonId(bookmark.id); setComparisonRequest(request => request + 1); }}>Compare</button>
        <button type="button" aria-label={`Remove interval ${intervalLabel(series, bookmark.bin)}`} onClick={() => {
          setBookmarks(previous => previous.filter(item => item.id !== bookmark.id));
          if (comparisonId === bookmark.id) setComparisonId(null);
        }}>Remove</button>
      </div>)}</div>
      {!visibleBookmarks.length && <p className="flow-invest-note">{bookmarks.length ? 'Saved intervals are outside this scope, interval size, or no longer have observed prints.' : 'Bookmark a closed interval with observed prints, select another interval, then Compare.'}</p>}
      {bookmarks.length === BOOKMARK_LIMIT && <p className="flow-invest-note">Bookmark limit reached. Remove an interval or clear bookmarks to save another.</p>}
    </section>
    {comparison && <section className="flow-invest-comparison" aria-label="Interval comparison" ref={comparisonRef} tabIndex={-1}>
      <button className="flow-invest-compare-close" type="button" aria-label="Close interval comparison" onClick={() => setComparisonId(null)}>Close</button>
      {inspected && comparison.id !== inspectedId
        ? <Comparison series={series} bins={bins} saved={comparison.bin} selected={inspected} />
        : <p className="flow-invest-note">Select another interval to compare against this bookmark.</p>}
    </section>}
    <section className="flow-invest-selection" aria-label="Selected interval evidence">
      <div className="flow-invest-selection-heading"><h3>{inspected ? intervalLabel(series, inspected) : 'Select an interval'}</h3>
        <span>{inspected ? inspected.closed ? 'Closed' : 'Partial' : 'No selection'}</span></div>
      <div className="flow-invest-actions">
        <button type="button" disabled={!inspected?.closed || !inspected.prints.length || savedSelection || bookmarks.length >= BOOKMARK_LIMIT} onClick={bookmarkInterval}>Bookmark interval</button>
        {onSeek && <button type="button" disabled={!inspected?.closed} onClick={() => { if (inspected?.closed) onSeek(inspected.end - 1n); }}>Jump to interval</button>}
      </div>
      {inspected && <>
        <dl className="flow-invest-stats flow-invest-responses" aria-label="Price response">
          <div><dt>In-bin response</dt><dd>{inspected.prints.length ? basisPoints(inspected.response) : 'Unavailable'}</dd></div>
          <div><dt>Later response · separate</dt><dd>{afterStatus(series, bins, inspected)}</dd></div>
        </dl>
        <dl className="flow-invest-stats">
          <div><dt>Volume multiple</dt><dd>{inspected.prints.length ? multiple(inspected.multiple) : 'Unavailable'}</dd></div>
          <div><dt>Known delta · base</dt><dd className={inspectedDelta === 'Unavailable' ? '' : compareDepth(inspected.delta, '0') < 0 ? 'flow-invest-sell' : compareDepth(inspected.delta, '0') > 0 ? 'flow-invest-buy' : ''}>{inspectedDelta}</dd></div>
          <div><dt>Volume · base</dt><dd>{observedValue(inspected, inspected.volume)}</dd></div>
          <div><dt>VWAP · {series.quote}</dt><dd title="Approximate VWAP, truncated to 8 significant digits; exact price and size inputs in Matched observed prints.">{vwapLabel(inspected)}</dd></div>
          <div className="flow-invest-wide"><dt>Executed pressure</dt><dd>{pressure(inspected, inspectedKnown)}</dd></div>
          <div><dt>Buy · base</dt><dd className="flow-invest-buy">{inspectedKnown ? inspected.buy : 'Unavailable'}</dd></div>
          <div><dt>Sell · base</dt><dd className="flow-invest-sell">{inspectedKnown ? inspected.sell : 'Unavailable'}</dd></div>
          <div><dt>Unknown · base</dt><dd>{observedValue(inspected, inspected.unknown)}</dd></div>
        </dl>
        <div className="flow-invest-proxies"><span>Activity</span><strong>{activity(inspected)}</strong></div>
      </>}
    </section>
    {inspected && <ObservedPrints key={inspectedId} series={series} bin={inspected} />}
    <details className="flow-invest-method">
      <summary>Thresholds & interpretation</summary>
      <p>Executed activity is not resting liquidity, trader identity, intent, or a price prediction. These are observed summaries, not proof of complete market coverage.</p>
      <p>Volume multiple: interval size ÷ mean size of the previous four adjacent intervals. The current interval and all four baseline intervals must be closed, have positive volume, fully known sides and valid same-segment continuity. Missing or incomparable evidence is unavailable, not zero.</p>
      <p>Burst: ≥2× baseline, ≥3 prints, ≥70% same-side share of total size and no unknown side. Only closed, unambiguous intervals qualify.</p>
      <p>Absorption proxy: a burst with absolute in-bin response ≤1 bp. Exhaustion proxy: only the immediate next interval after a burst, with nonzero same-side size ≤⅓ of the burst and fully known sides. Neither proves absorption or exhaustion.</p>
      <p>In-bin response: 10,000 × (last timestamp-group VWAP ÷ first timestamp-group VWAP − 1). It requires two distinct timestamps, positive volume, fully known sides and valid continuity within one segment. A partial interval may show its observed in-bin response, but has no multiple, activity classification or later response.</p>
      <p>Later response: next adjacent interval VWAP versus selected VWAP, in basis points. Both intervals must be closed, have positive volume, fully known sides and valid same-segment continuity. Pending means the required interval has not closed; unavailable means the required evidence is missing or incomparable. Later response is separate from activity and never enters classification or ranking. All applicable activity flags are shown; a new burst and exhaustion of the preceding burst can coexist.</p>
      <p>Executed pressure uses total observed size as denominator, including unknown side. Unknown size contributes to volume and VWAP, never known delta. Without known-side prints, buy and sell totals, pressure and delta are unavailable; balanced observed buys and sells can have a known delta of zero. Empty intervals have no observed volume or signed activity; this is not evidence of zero market activity.</p>
      <p>Source prices, base sizes and totals are exact. VWAP ≈ is truncated to eight significant digits; multiples and responses are displayed to two decimals. Threshold gates use unrounded exact values, not the displayed figures. Observed prints are trades in the returned grid, not raw delivery receipts or reconstructed parent orders. Exact component inputs include timestamps in {series.basis === 'utc' ? 'UTC epoch' : 'monotonic'} nanoseconds and source segment identifiers.</p>
      <p>All interval boundaries are [start, end); only the explicit Jump to interval button seeks, targeting end − 1 nanosecond, including intervals without prints. Bookmarks retain coordinates only, up to eight per session. They are isolated by source owner and interval size, and hidden unless their closed interval has observed prints in the current analysis window. Comparison A is the bookmark and B is the selection, both using current observed evidence.</p>
    </details>
    <p className="flow-invest-caution">Activity proxies only · no inference of liquidity or intent.</p>
  </aside>;
}

export function Investigation(props: Props) {
  return <InvestigationSession key={props.series.key} {...props} />;
}
