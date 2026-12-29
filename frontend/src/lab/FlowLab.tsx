import { memo, useCallback, useMemo, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { compareDepth } from '../depth-ladder-model';
import { DepthMap } from './DepthMap';
import { Footprint } from './Footprint';
import { Investigation } from './Investigation';
import { Timeline } from './Timeline';
import { analyze, timeLabel } from './model';
import type { Bin, Series } from './model';
import './timeline.css';
import './lab.css';
import './depth-map.css';

const StableFootprint = memo(Footprint);
const StableDepthMap = memo(DepthMap);
const StableTimeline = memo(Timeline);
const StableInvestigation = memo(Investigation);

// Freeze ordinary hidden playback updates, not evidence invalidation. Rewinds
// refresh outcomes while mounted bookmark coordinates remain operator-owned.
const RetainedPanel = memo(function RetainedPanel({ active, children }: { active: boolean; series: Series; children: ReactNode }) {
  const [mounted, setMounted] = useState(active);
  if (active && !mounted) setMounted(true);
  return active || mounted ? children : null;
}, (previous, next) => !next.active
  && previous.series.key === next.series.key
  && previous.series.basis === next.series.basis
  && previous.series.start === next.series.start
  && previous.series.observedStart === next.series.observedStart
  && next.series.end >= previous.series.end);

function initialBin(bins: readonly Bin[]): Bin | null {
  let burst: Bin | null = null;
  let closed: Bin | null = null;
  let populated: Bin | null = null;
  for (const bin of bins) {
    if (bin.prints.length === 0) continue;
    if (populated === null || compareDepth(bin.volume, populated.volume) > 0) populated = bin;
    if (!bin.closed || !bin.segment || bin.vwap === null) continue;
    if (closed === null || compareDepth(bin.volume, closed.volume) > 0) closed = bin;
    if (bin.burst && (burst === null || compareDepth(bin.volume, burst.volume) > 0)) burst = bin;
  }
  return burst ?? closed ?? populated ?? bins[bins.length - 1] ?? null;
}

function selectionPoint(bin: Bin | null, end: bigint): bigint | null {
  return bin === null ? null : (bin.end < end ? bin.end : end) - 1n;
}

export function FlowLab({ series, onSeek }: { series: Series; onSeek?: (ns: bigint) => void }) {
  const [seconds, setSeconds] = useState(10);
  const [view, setView] = useState<'footprint' | 'depth'>('footprint');
  const [layout, setLayout] = useState<'split' | 'stacked'>('split');
  const [showTimeline, setShowTimeline] = useState(true);
  const [showInvestigation, setShowInvestigation] = useState(true);
  const bins = useMemo(() => {
    const result = analyze(series, seconds);
    return result.length > 120 ? result.slice(-120) : result;
  }, [series, seconds]);
  const [selection, setSelection] = useState(() => ({
    key: series.key, basis: series.basis, point: selectionPoint(initialBin(bins), series.end),
  }));
  // Resolve the same admitted nanosecond into each aligned half-open bucket.
  // Do not replace it with the wider bucket's end: width roundtrips must not drift.
  const selectedPoint = selection.point;
  const retained = selection.key === series.key && selection.basis === series.basis
    && selectedPoint !== null && selectedPoint >= series.start && selectedPoint < series.end
    ? bins.find(bin => selectedPoint >= bin.start && selectedPoint < bin.end)
    : undefined;
  const selected = retained ?? initialBin(bins);
  const point = retained ? selection.point : selectionPoint(selected, series.end);
  // Eviction, rewind and scope changes discard unadmitted intent immediately.
  if (selection.key !== series.key || selection.basis !== series.basis || selection.point !== point) {
    setSelection({ key: series.key, basis: series.basis, point });
  }
  const onSelect = useCallback((bin: Bin) => {
    setSelection({ key: series.key, basis: series.basis, point: selectionPoint(bin, series.end) });
  }, [series.key, series.basis, series.end]);
  const selectedIndex = selected === null ? -1 : bins.indexOf(selected);
  const observed = useMemo(() => {
    let closed = 0;
    let prints = 0;
    let bursts = 0;
    let ambiguous = false;
    for (const bin of bins) {
      if (bin.closed) closed++;
      if (bin.burst) bursts++;
      if (bin.prints.length > 0 && !bin.segment) ambiguous = true;
      prints += bin.prints.length;
    }
    return { closed, prints, bursts, ambiguous };
  }, [bins]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let index: number;
    if (event.key === 'ArrowLeft') index = Math.max(0, selectedIndex - 1);
    else if (event.key === 'ArrowRight') index = Math.min(bins.length - 1, selectedIndex + 1);
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = bins.length - 1;
    else return;
    const bin = bins[index];
    if (bin) {
      event.preventDefault();
      onSelect(bin);
    }
  }

  const plotProps = { series, bins, selected, onSelect };
  const first = bins[0];
  const observedStart = series.observedStart !== undefined && series.observedStart > series.start ? series.observedStart : series.start;
  const observedRange = observedStart < series.end ? `${timeLabel(series, observedStart)}–${timeLabel(series, series.end)}` : 'unavailable';
  const requestedRange = `${timeLabel(series, series.start)}–${timeLabel(series, series.end)}`;
  const selectedEnd = selected && selected.end < series.end ? selected.end : series.end;
  const incomplete = observed.ambiguous || Boolean(series.flowGaps?.length)
    || series.warnings.some(warning => /truncat|withheld|unknown base quantity|Native window is partial/i.test(warning));
  const sourceLabel = onSeek ? series.source.split(' · ', 1)[0] : series.source;
  const nativeWithheld = !onSeek && selected !== null && selected.cvd === null
    && (selected.prints.length > 0 || Boolean(series.flowGaps?.some(([start, end]) => start < selected.end && end > selected.start)));
  const truncatedTrades = series.warnings.includes('Native: trade_history_truncated');
  const withheldReason = truncatedTrades
    ? 'Trade history truncated (trade_history_truncated): missing trades cannot be located within this snapshot.'
    : selected?.segment === null
      ? 'Selected interval continuity is ambiguous: quantities, continuity segments or loss coverage are unavailable.'
      : selected?.prints.some(print => print.side === 'unknown')
        ? 'Selected interval contains unknown-side prints.'
        : 'Selected interval has no positive observed base volume.';
  const withheldGuidance = truncatedTrades
    ? 'Close Flow Lab, choose a shorter Range in chart More, then reopen. The new snapshot may still be truncated; recovery is not guaranteed.'
    : 'Inspect Source & method warnings and interval evidence. Reopening captures a new snapshot, but does not repair missing evidence.';

  return (
    <section className="flow-lab" aria-label="Flow Lab" data-layout={layout} data-investigation={showInvestigation} data-timeline={showTimeline}>
      <header className="flow-lab-header">
        <div className="flow-lab-identity">
          <h2>Flow Lab <span>{series.symbol}</span></h2>
          <span className="flow-lab-source">{onSeek ? 'Reservoir extract' : 'Native visible subset'} · {sourceLabel}</span>
          <span className="flow-lab-clock">{series.basis === 'utc' ? 'Source UTC' : 'Elapsed · admission frontier'}</span>
          <span className="flow-lab-quality" data-incomplete={incomplete}>{incomplete ? 'Incomplete continuity' : 'Observed subset'}</span>
        </div>
        <details className="flow-lab-disclosure flow-lab-method">
          <summary>Source &amp; method</summary>
          <div className="flow-lab-disclosure-body">
            <h3>Source &amp; coverage</h3>
            <p className="flow-lab-provenance">{series.source}</p>
            <p>{onSeek ? 'Historical crossed fills and sparse top-20-per-side depth snapshots from Hydromancer Reservoir, not a live feed. The source credit above identifies the publisher, pinned revision and CC BY 4.0 adaptation.' : 'Only the visible native grid painted at open, not the full native stream. The source continues independently.'} Observed data only; interval eligibility does not establish continuous coverage.</p>
            <p>{onSeek ? 'Requested window' : 'Opening chart window'} {requestedRange}; observed range {observedRange} · {series.basis === 'utc' ? 'source UTC' : 'receive-monotonic elapsed time'}. Start inclusive, end exclusive. {onSeek ? 'The inclusive millisecond playhead becomes an exclusive cutoff by adding 1 ms.' : 'The cutoff is the earlier of the native current frontier and requested end; no millisecond is added.'}</p>
            <p className="flow-lab-secondary-details">Displayed intervals: {bins.length} · {observed.prints.toLocaleString()} eligible prints · {observed.closed} closed / {bins.length - observed.closed} partial · {series.books.length.toLocaleString()} source-window depth samples · {observed.bursts} bursts. {first && first.start > series.start && <>Latest {bins.length} intervals from {timeLabel(series, first.start)}.</>}</p>
            <p>{series.basis === 'utc' ? 'Print groups and sparse book samples use source UTC, not local receipt time. Book receipt age is unavailable; sample lag measures only source-sample-to-cutoff time.' : 'Print grouping uses the receive-monotonic admission frontier, not exchange execution time or original receipt order. Exact native print evidence retains original receipts separately; late receipts can share one frontier. Book receipt age uses the original receipt; sample lag uses the grid sampling boundary. Elapsed labels stay anchored to the source window, not the selected interval.'} Publication-before-cutoff timing is not observed. Neither clock establishes decision-time availability, delivery latency or persistence.</p>
            {series.basis === 'mono' && <p>Grid continuity segment is the server digest of continuity identity plus a counter. Identity uses session, segment, clock and connection epoch from the book when present, otherwise the event. A continuity break can change this digest without changing the original event segment. It is not the event’s source segment or the browser eligibility key; retaining it does not restore withheld flow.</p>}
            {!onSeek && <p>The chart Range defines the opening snapshot, not the analytical display limit. Flow interval changes bucket width inside that frozen snapshot; it does not request a shorter chart window or repair truncation. Unlocated trade-history loss withholds continuity-dependent analysis across the entire opening window, even where prints remain visible.</p>}
            {nativeWithheld && <><h3>CVD &amp; burst classification withheld</h3><p>{withheldReason} Observed prints and known-side totals can remain visible without establishing continuity. {withheldGuidance}</p></>}
            {series.warnings.length > 0 && <ul className="flow-lab-quality-details">{series.warnings.map((warning, index) => <li key={`${index}:${warning}`}>{warning}</li>)}</ul>}
            <h3>What should I ask?</h3>
            <p>Where did observed size concentrate? Which timestamp groups account for the price comparison? How old and how broad is the sampled depth? Select activity to inspect its exact evidence, then compare with a bookmark. Coincidence does not establish a price cause or replenishment event.</p>
            <h3>What the measures mean</h3>
            <p>Fixed {seconds}-second intervals, aligned to clock zero; at most the latest 120 analytical bins are shown, not necessarily the whole opening window. All panels share one interval. Empty intervals remain visible. Depth map separately displays at most the latest 48 eligible, distinct depth samples from the source window; the header counts source-window depth samples, not only those displayed.</p>
            <p>Footprint groups observed prices into at most 96 displayed [low, high) rows, coarsening grouping when needed. Depth map draws at most 128 native or 96 historical supplied rows per side per sample and labels omissions; totals include all rows in the admitted sample, not only those drawn. These are display bounds, not full-market depth. Native depth rows are source display-price bins, not exchange ticks or exact order prices. Prices are in {series.quote}; quantities are base size.</p>
            <p>Grid imbalance describes the supplied native [low, high) price range and can change with that range; inspect bounds, missing cells and best quotes outside the grid. Top-20 imbalance describes only the supplied historical rows. ±1 bp imbalance instead uses exact native base sizes within inclusive midpoint ±1 bp endpoints before gridding, only with both outer edges covered. Missing evidence and zero total size do not produce a ratio. None is order-flow imbalance or executable liquidity.</p>
            <p>Initial selection and fallback after retention loss prefer the highest-volume qualifying burst, then the highest-volume valid closed populated interval, then the highest-volume populated interval, then the latest interval. Both are retrospective, not advance alerts. Manual plot, list and keyboard choices anchor the last included instant of the interval, capped by the admitted cutoff. Changing width keeps that exact source point while retained, including width roundtrips; it never seeks. Rewind or scope loss discards future intent. Bookmarks use current admitted evidence, not saved future outcomes.</p>
            <p>Partial means the whole time bucket has not been observed; it cannot be classified as a burst. Withheld means the evidence fails a measure's eligibility requirements, even if a bucket is closed. Closing a bucket does not repair ambiguous continuity. Unknown-side prints contribute to volume, profile and VWAP, not delta. CVD accumulates known-side delta only within a contiguous eligible run; inspect “CVD since” and its reset cause. Empty bins, unknown sides, continuity gaps and continuity-segment changes break the run; partial-window and display-limit starts also bound it. Changing width can change these breaks and even the sign. It is not total observed signed size since extract start. Missing or withheld values are unavailable, not zero.</p>
            <p>A burst requires at least 3 prints, at least 2× the mean size of the preceding 4 adjacent, nonempty, closed same-segment intervals, and at least 70% same-side size with no unknown side. Partial or ambiguous intervals are not classified.</p>
            <p>A stalled burst (absolute response ≤1 bp) is only an absorption candidate. Fading requires the immediately following closed interval to have nonzero same-side size ≤⅓ of the burst, with known sides. Neither identifies passive absorption, exhaustion or a future reversal.</p>
            <p>In-bin response compares first and last exact timestamp-group VWAPs; every tied print contributes by size without an invented ordering. Event VWAP → next VWAP uses all event prints as its benchmark. Final group → next VWAP instead uses the event’s final timestamp-group VWAP; Final group age measures that group to the exclusive cutoff, using admission-frontier time for native prints. The two next-interval comparisons require both adjacent intervals closed, positive volume, complete side attribution and the same unambiguous segment. Neither enters classification or ranking. A return from the event VWAP can precede the cutoff; these comparisons are not returns from an executable entry. Quotes, delay, depth and costs would be separate requirements.</p>
            <p>Responses display four decimals in bp, with signed &lt;0.0001 for nonzero values below that precision. Thresholds use unrounded evidence. Approximate VWAP displays and compact plot labels do not replace exact component inputs.</p>
            <p>These are observed executions and sampled depth, not complete market coverage or evidence of trader identity, intent, hidden orders, or future price. Subscription history and prints without base size are excluded. Missing depth is not zero liquidity.</p>
            <p>{onSeek ? 'Jump to interval pauses Reservoir at a closed interval end; nothing after the current cursor is revealed.' : 'This is the last painted native snapshot, fixed at open. No new requests or clock-time seeks are made.'}</p>
          </div>
        </details>
        <div className="flow-lab-coverage">
          <span className="flow-lab-observed" title={`Requested window ${requestedRange}; observed range ${observedRange}; start inclusive, end exclusive`}>Observed <strong>{observedRange}</strong></span>
          <span className="flow-lab-secondary-coverage" title="Eligible prints in the displayed intervals"><strong>{observed.prints.toLocaleString()}</strong> prints</span>
          <span className="flow-lab-secondary-coverage"><strong>{observed.closed}</strong> closed <span className="flow-lab-partial">/ {bins.length - observed.closed} partial</span></span>
          <span className="flow-lab-secondary-coverage" title="Depth observations in the source window, not a continuous book"><strong>{series.books.length.toLocaleString()}</strong> depth samples</span>
          <span className="flow-lab-bursts flow-lab-secondary-coverage"><strong>{observed.bursts}</strong> bursts</span>
          <span className="flow-lab-publication" title="Source clocks do not establish publication-before-cutoff availability; see Source & method.">Publication timing not observed</span>
          {first && first.start > series.start && <span className="flow-lab-display-limit flow-lab-secondary-coverage">Latest {bins.length} intervals from <strong>{timeLabel(series, first.start)}</strong></span>}
        </div>
      </header>

      <div className="flow-lab-controls">
        <div className="flow-lab-switch" role="group" aria-label="Main plot">
          <button type="button" aria-pressed={view === 'footprint'} onClick={() => setView('footprint')}>Footprint</button>
          <button type="button" aria-pressed={view === 'depth'} onClick={() => setView('depth')}>Depth map</button>
        </div>
        <label>Interval <select aria-label="Flow interval" value={seconds} onChange={event => setSeconds(Number(event.target.value))}>
          <option value="5">5s</option><option value="10">10s</option><option value="15">15s</option><option value="30">30s</option>
        </select></label>
        <div className="flow-lab-navigation" role="group" aria-label="Selected interval" onKeyDown={navigate}>
          <button type="button" aria-label="Previous interval" title="Previous interval · Left arrow" disabled={selectedIndex <= 0} onClick={() => { const bin = bins[selectedIndex - 1]; if (bin) onSelect(bin); }}>←</button>
          <span className="flow-lab-selection" tabIndex={0} aria-label="Selected interval; use Left and Right arrows, Home or End" aria-live="polite" aria-atomic="true">
            {selected ? <>{timeLabel(series, selected.start)}–{timeLabel(series, selectedEnd)} <strong>{selected.closed ? 'closed' : 'partial'}</strong><small>{selectedIndex + 1}/{bins.length}</small></> : 'No observed interval'}
          </span>
          <button type="button" aria-label="Next interval" title="Next interval · Right arrow" disabled={selectedIndex < 0 || selectedIndex >= bins.length - 1} onClick={() => { const bin = bins[selectedIndex + 1]; if (bin) onSelect(bin); }}>→</button>
        </div>
        <div className="flow-lab-panel-controls">
          <label>Layout <select aria-label="Flow layout" value={layout} onChange={event => setLayout(event.target.value === 'stacked' ? 'stacked' : 'split')}><option value="split">Split</option><option value="stacked">Stacked</option></select></label>
          <button type="button" aria-pressed={showTimeline} onClick={() => setShowTimeline(value => !value)}>Timeline</button>
          <button type="button" aria-pressed={showInvestigation} onClick={() => setShowInvestigation(value => !value)}>Investigation</button>
        </div>
      </div>

      <div className="flow-lab-workspace">
        <div className="flow-lab-charts">
          {nativeWithheld && <div className="flow-lab-withheld" role="note" aria-label="Flow analysis withheld">
            <strong>CVD &amp; burst classification withheld</strong>
            <span>{withheldReason} Visible prints do not establish continuity.</span>
            <span>{withheldGuidance}</span>
          </div>}
          <div className="flow-lab-main">
            <div className="flow-lab-plot" hidden={view !== 'footprint'}>
              <RetainedPanel active={view === 'footprint'} series={series}>
                {observed.prints > 0 ? <StableFootprint {...plotProps} /> : <div className="flow-lab-empty" role="region" aria-label="Executed footprint"><h3>No executions in this window</h3><p>The observed source contains no eligible prints in the displayed intervals. This is not evidence of zero market activity.</p>{series.books.length > 0 && <button type="button" onClick={() => setView('depth')}>View observed depth</button>}</div>}
              </RetainedPanel>
            </div>
            <div className="flow-lab-plot" hidden={view !== 'depth'}>
              <RetainedPanel active={view === 'depth'} series={series}>
                {series.books.length > 0 ? <StableDepthMap {...plotProps} /> : <div className="flow-lab-empty" role="region" aria-label="Depth history"><h3>No observed depth</h3><p>No eligible depth observations are present in this source window. Executions cannot reconstruct missing liquidity.</p>{observed.prints > 0 && <button type="button" onClick={() => setView('footprint')}>View executions</button>}</div>}
              </RetainedPanel>
            </div>
          </div>
          <div className="flow-lab-timeline" hidden={!showTimeline}>
            <RetainedPanel active={showTimeline} series={series}>
              {bins.length > 0 ? <StableTimeline {...plotProps} /> : <div className="flow-lab-empty" role="region" aria-label="Flow timeline"><h3>No timeline yet</h3><p>No observed time window is available for interval analysis.</p></div>}
            </RetainedPanel>
          </div>
        </div>
        <div className="flow-lab-investigation" hidden={!showInvestigation}>
          <RetainedPanel active={showInvestigation} series={series}><StableInvestigation {...plotProps} onSeek={onSeek} /></RetainedPanel>
        </div>
      </div>
    </section>
  );
}
