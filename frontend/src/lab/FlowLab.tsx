import { memo, useCallback, useMemo, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { compareDepth } from '../depth-ladder-model';
import { DepthMap } from './DepthMap';
import { Footprint } from './Footprint';
import { Investigation } from './Investigation';
import { Timeline } from './Timeline';
import { analyze, timeLabel } from './model';
import type { Bin, Series } from './model';
import './lab.css';
import './depth-map.css';

const StableFootprint = memo(Footprint);
const StableDepthMap = memo(DepthMap);
const StableTimeline = memo(Timeline);
const StableInvestigation = memo(Investigation);

// Keep mounted controls/bookmarks, but stop forwarding playback updates while hidden.
// An initially hidden panel does not mount its plot until first shown.
const RetainedPanel = memo(function RetainedPanel({ active, children }: { active: boolean; children: ReactNode }) {
  return active ? children : null;
}, (_previous, next) => !next.active);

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
  const [selectedStart, setSelectedStart] = useState<bigint | null>(() => initialBin(bins)?.start ?? null);
  const selected = useMemo(() => bins.find(bin => bin.start === selectedStart) ?? initialBin(bins), [bins, selectedStart]);
  // Adjust only when the selected interval disappears; manual selections remain stable.
  const currentStart = selected?.start ?? null;
  if (currentStart !== selectedStart) setSelectedStart(currentStart);
  const onSelect = useCallback((bin: Bin) => setSelectedStart(bin.start), []);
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
      ? 'Selected interval continuity is ambiguous: quantities, source segments or loss coverage are unavailable.'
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
          <span className="flow-lab-clock">{series.basis === 'utc' ? 'UTC' : 'Elapsed · receive-monotonic'}</span>
          <span className="flow-lab-quality" data-incomplete={incomplete}>{incomplete ? 'Incomplete continuity' : 'Observed subset'}</span>
        </div>
        <details className="flow-lab-disclosure flow-lab-method">
          <summary>Source &amp; method</summary>
          <div className="flow-lab-disclosure-body">
            <h3>Source &amp; coverage</h3>
            <p className="flow-lab-provenance">{series.source}</p>
            <p>{onSeek ? 'Historical crossed fills and sparse published depth snapshots, not a live feed.' : 'Only the visible native grid painted at open, not the full native stream. The source continues independently.'} Observed data only; interval eligibility does not establish continuous coverage.</p>
            <p>{onSeek ? 'Requested window' : 'Opening chart window'} {requestedRange}; observed range {observedRange} · {series.basis === 'utc' ? 'UTC' : 'elapsed'}. Start inclusive, end exclusive.</p>
            {!onSeek && <p>The chart Range defines the opening snapshot, not the analytical display limit. Flow interval changes bucket width inside that frozen snapshot; it does not request a shorter chart window or repair truncation. Unlocated trade-history loss withholds continuity-dependent analysis across the entire opening window, even where prints remain visible.</p>}
            {nativeWithheld && <><h3>CVD &amp; burst classification withheld</h3><p>{withheldReason} Observed prints and known-side totals can remain visible without establishing continuity. {withheldGuidance}</p></>}
            {series.warnings.length > 0 && <ul className="flow-lab-quality-details">{series.warnings.map((warning, index) => <li key={`${index}:${warning}`}>{warning}</li>)}</ul>}
            <h3>What should I ask?</h3>
            <p>Where did observed size concentrate? Did aggressive flow move price? Did visible depth replenish? Compare the selected interval with a bookmark before drawing a conclusion.</p>
            <h3>What the measures mean</h3>
            <p>Fixed {seconds}-second intervals, aligned to clock zero; at most the latest 120 analytical bins are shown, not necessarily the whole opening window. All panels share one interval. Empty intervals remain visible. Depth map separately displays at most the latest 48 eligible, distinct depth samples from the source window; the header counts source-window depth samples, not only those displayed.</p>
            <p>Footprint groups observed prices into at most 96 displayed [low, high) rows, coarsening grouping when needed. Depth map draws at most 128 native or 96 historical supplied rows per side per sample and labels omissions; totals include all rows in the admitted sample, not only those drawn. These are display bounds, not full-market depth. Native depth rows are source display-price bins, not exchange ticks or exact order prices. Prices are in {series.quote}; quantities are base size.</p>
            <p>Initial selection prefers the highest-volume qualifying burst, then the highest-volume valid closed populated interval, then the highest-volume populated interval, then the latest interval. This is retrospective selection, not an advance alert. Manual selection stays on its interval while retained.</p>
            <p>Partial means the whole time bucket has not been observed; it cannot be classified as a burst. Withheld means the evidence fails a measure's eligibility requirements, even if a bucket is closed. Closing a bucket does not repair ambiguous continuity. Unknown-side prints contribute to volume, profile and VWAP, not delta. CVD is known-side delta within the displayed analytical window, broken across missing or mixed segments. Missing or withheld values are unavailable, not zero.</p>
            <p>A burst requires at least 3 prints, at least 2× the mean size of the preceding 4 adjacent, nonempty, closed same-segment intervals, and at least 70% same-side size with no unknown side. Partial or ambiguous intervals are not classified.</p>
            <p>A stalled burst (absolute response ≤1 bp) is only an absorption candidate. Fading requires the immediately following closed interval to have nonzero same-side size ≤⅓ of the burst, with known sides. Response compares first and last timestamp-group VWAPs; subsequent-interval response is separate and available only once closed.</p>
            <p>These are observed executions and sampled depth, not complete market coverage or evidence of trader identity, intent, hidden orders, or future price. Subscription history and prints without base size are excluded. Missing depth is not zero liquidity.</p>
            <p>{onSeek ? 'Jump to interval pauses Reservoir at a closed interval end; nothing after the current cursor is revealed.' : 'This is the last painted native snapshot, fixed at open. No new requests or clock-time seeks are made.'}</p>
          </div>
        </details>
        <div className="flow-lab-coverage">
          <span className="flow-lab-observed" title={`Requested window ${requestedRange}; observed range ${observedRange}; start inclusive, end exclusive`}>Observed <strong>{observedRange}</strong></span>
          <span title="Eligible prints in the displayed intervals"><strong>{observed.prints.toLocaleString()}</strong> prints</span>
          <span><strong>{observed.closed}</strong> closed <span className="flow-lab-partial">/ {bins.length - observed.closed} partial</span></span>
          <span title="Depth observations in the source window, not a continuous book"><strong>{series.books.length.toLocaleString()}</strong> depth samples</span>
          <span className="flow-lab-bursts"><strong>{observed.bursts}</strong> bursts</span>
          {first && first.start > series.start && <span className="flow-lab-display-limit">Latest {bins.length} intervals from <strong>{timeLabel(series, first.start)}</strong></span>}
        </div>
      </header>

      <div className="flow-lab-controls">
        <div className="flow-lab-switch" role="group" aria-label="Main plot">
          <button type="button" aria-pressed={view === 'footprint'} onClick={() => setView('footprint')}>Footprint</button>
          <button type="button" aria-pressed={view === 'depth'} onClick={() => setView('depth')}>Depth map</button>
        </div>
        <label>Interval <select aria-label="Flow interval" value={seconds} onChange={event => { setSeconds(Number(event.target.value)); setSelectedStart(null); }}>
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
              <RetainedPanel active={view === 'footprint'}>
                {observed.prints > 0 ? <StableFootprint {...plotProps} /> : <div className="flow-lab-empty" role="region" aria-label="Executed footprint"><h3>No executions in this window</h3><p>The observed source contains no eligible prints in the displayed intervals. This is not evidence of zero market activity.</p>{series.books.length > 0 && <button type="button" onClick={() => setView('depth')}>View observed depth</button>}</div>}
              </RetainedPanel>
            </div>
            <div className="flow-lab-plot" hidden={view !== 'depth'}>
              <RetainedPanel active={view === 'depth'}>
                {series.books.length > 0 ? <StableDepthMap {...plotProps} /> : <div className="flow-lab-empty" role="region" aria-label="Depth history"><h3>No observed depth</h3><p>No eligible depth observations are present in this source window. Executions cannot reconstruct missing liquidity.</p>{observed.prints > 0 && <button type="button" onClick={() => setView('footprint')}>View executions</button>}</div>}
              </RetainedPanel>
            </div>
          </div>
          <div className="flow-lab-timeline" hidden={!showTimeline}>
            <RetainedPanel active={showTimeline}>
              {bins.length > 0 ? <StableTimeline {...plotProps} /> : <div className="flow-lab-empty" role="region" aria-label="Flow timeline"><h3>No timeline yet</h3><p>No observed time window is available for interval analysis.</p></div>}
            </RetainedPanel>
          </div>
        </div>
        <div className="flow-lab-investigation" hidden={!showInvestigation}>
          <RetainedPanel active={showInvestigation}><StableInvestigation {...plotProps} onSeek={onSeek} /></RetainedPanel>
        </div>
      </div>
    </section>
  );
}
