import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { compareDepth } from '../depth-ladder-model';
import { DepthMap } from './DepthMap';
import { Footprint } from './Footprint';
import { Investigation } from './Investigation';
import { lazyLabPanel } from './LabBoundary';
import { Tape } from './Tape';
import { Timeline } from './Timeline';
import { analyze, timeLabel } from './model';
import type { Bin, Series } from './model';
import type { TapePin } from './tape-model';
import { depthScope, makeDepthProjection } from './depth-model';
import type { LevelTarget } from './level-model';
import './timeline.css';
import './lab.css';
import './depth-map.css';

const StableFootprint = memo(Footprint);
const StableDepthMap = memo(DepthMap);
const StableTimeline = memo(Timeline);
const StableInvestigation = memo(Investigation);
const StableTape = memo(Tape);
// Keep the optional level investigation off the main lab's download path.
const Trace = lazyLabPanel(() => import('./LevelTracePanel').then(module => module.LevelTracePanel));

type TapeBand = { low: string; high: string };
type MainView = 'footprint' | 'depth' | 'tape';

// Freeze ordinary hidden playback updates, not evidence invalidation. Rewinds,
// width changes and explicit selections refresh hidden panels; passive Follow
// does not advance the selection revision. Bookmarks remain operator-owned.
// Deactivation must reach the child once, so hidden follow and focus stop.
const RetainedPanel = memo(function RetainedPanel({ active, children }: { active: boolean; series: Series; seconds: number; selectionRevision: number; pin?: TapePin | null; target?: LevelTarget | null; children: ReactNode }) {
  const [mounted, setMounted] = useState(active);
  if (active && !mounted) setMounted(true);
  return active || mounted ? children : null;
}, (previous, next) => !next.active
  && previous.active === next.active
  && previous.seconds === next.seconds
  && previous.selectionRevision === next.selectionRevision
  && previous.pin === next.pin
  && previous.target === next.target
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

function admittedPin(pin: TapePin | null, bins: readonly Bin[], start: bigint, end: bigint): TapePin | null {
  if (pin === null || pin.t < start || pin.t >= end) return null;
  const bin = bins.find(item => pin.t >= item.start && pin.t < item.end);
  if (!bin) return null;
  let ordinal = 0;
  for (const print of bin.prints) {
    if (print.t !== pin.t) continue;
    if ((pin.ordinal === undefined || pin.ordinal === ordinal)
      && (pin.price === undefined || compareDepth(pin.price, print.price) === 0)) return pin;
    ordinal++;
  }
  return null;
}

export function FlowLab({ series, onSeek }: { series: Series; onSeek?: (ns: bigint) => void }) {
  const [seconds, setSeconds] = useState(10);
  const [view, setView] = useState<MainView>('footprint');
  const [focusRequest, setFocusRequest] = useState(0);
  const [selectionRevision, setSelectionRevision] = useState(0);
  const scope = depthScope(series);
  const resolveDepth = useMemo(() => makeDepthProjection(series), [series]);
  const [tape, setTape] = useState<{
    key: string; basis: Series['basis']; start: bigint; scope: string;
    pin: TapePin | null; band: TapeBand | null; follow: boolean;
  }>(() => ({ key: series.key, basis: series.basis, start: series.start, scope, pin: null, band: null, follow: false }));
  const [bookChoice, setBookChoice] = useState<{
    scope: string; start: bigint; target: Extract<LevelTarget, { kind: 'book' }>;
  } | null>(null);
  const [traceOpen, setTraceOpen] = useState(false);
  const [traceFocusRequest, setTraceFocusRequest] = useState(0);
  const root = useRef<HTMLElement>(null);
  const traceButton = useRef<HTMLButtonElement>(null);
  const traceRail = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const railHadFocus = useRef(false);
  const restoreFocus = useRef(false);
  const wasTraceVisible = useRef(false);
  const handledTraceFocusRequest = useRef(0);
  const [layout, setLayout] = useState<'split' | 'stacked'>('split');
  const [showTimeline, setShowTimeline] = useState(true);
  const [showInvestigation, setShowInvestigation] = useState(true);
  const bins = useMemo(() => {
    const result = analyze(series, seconds);
    return result.length > 120 ? result.slice(-120) : result;
  }, [series, seconds]);
  const observedStart = series.observedStart !== undefined && series.observedStart > series.start ? series.observedStart : series.start;
  const compatible = tape.key === series.key && tape.basis === series.basis && tape.start === series.start && tape.scope === scope;
  // Membership is resolved from admitted bins, never a cached group or row.
  const pin = useMemo(() => compatible ? admittedPin(tape.pin, bins, observedStart, series.end) : null,
    [compatible, tape.pin, bins, observedStart, series.end]);
  const follow = compatible && tape.follow && view === 'tape' && onSeek !== undefined;
  const [selection, setSelection] = useState(() => ({
    key: series.key, basis: series.basis, start: series.start, point: selectionPoint(initialBin(bins), series.end),
    automaticCutoff: series.end as bigint | null,
  }));
  // Automatic ranking depends on the entire admitted prefix, not just the
  // selected point. Only operator choices may survive an earlier cutoff.
  // Keep the original cutoff on forward updates and width changes.
  const selectionCompatible = selection.key === series.key && selection.basis === series.basis && selection.start === series.start;
  const selectedPoint = pin?.t ?? selection.point;
  const retained = selectionCompatible && (selection.automaticCutoff === null || series.end >= selection.automaticCutoff)
    && selectedPoint !== null && selectedPoint >= observedStart && observedStart < series.end
    ? bins.find(bin => selectedPoint >= bin.start && selectedPoint < bin.end && bin.start < series.end)
    : undefined;
  const retainedPoint = retained && selectedPoint !== null && selectedPoint < series.end ? selectedPoint : null;
  let followed: Bin | null = null;
  if (follow) {
    for (let index = bins.length - 1; index >= 0; index--) {
      const candidate = bins[index];
      if (candidate && candidate.prints.length) { followed = candidate; break; }
    }
  }
  const selected = followed ?? retained ?? initialBin(bins);
  const automaticCutoff = followed ? null
    : !selectionCompatible || (!retained && selected !== null) ? series.end
      : selection.automaticCutoff;
  // Follow tracks the newest admitted timestamp group, not the last instant
  // of its bucket. The latter would select a different group on regrouping.
  const point = followed ? followed.finalTime ?? followed.prints[0]!.t
    : retainedPoint ?? selectionPoint(selected, series.end);
  const band = compatible && retainedPoint !== null && (tape.pin === null || pin !== null) ? tape.band : null;
  // Discard lost intent during render, including while Tape is hidden. Playback
  // cannot later resurrect a pin, price band or follow from an incompatible scope.
  if (!compatible || tape.pin !== pin || tape.band !== band || tape.follow !== follow) {
    setTape({ key: series.key, basis: series.basis, start: series.start, scope, pin, band, follow });
  }
  if (!selectionCompatible || selection.point !== point || selection.automaticCutoff !== automaticCutoff) {
    setSelection({ key: series.key, basis: series.basis, start: series.start, point, automaticCutoff });
  }
  // Resolve book membership only after a deliberate depth trace. The same
  // bounded admission model as DepthMap prevents retained rows from resurfacing.
  const bookTarget = useMemo(() => {
    if (!bookChoice || bookChoice.scope !== scope || bookChoice.start !== series.start || follow
      || !selectionCompatible || (selectedPoint !== null && !retained)) return null;
    const target = bookChoice.target;
    const cutoff = selected && selected.end < series.end ? selected.end : series.end;
    if (target.t < observedStart || target.t >= cutoff) return null;
    const sample = resolveDepth(series).samples.find(item => item.book.t === target.t
      && item.book.ref === target.ref && item.book.observed < cutoff);
    return sample?.rows.some(row => row.side === target.side && compareDepth(row.price, target.price) === 0) ? target : null;
  }, [bookChoice, scope, series, resolveDepth, follow, selected, observedStart, selectionCompatible, selectedPoint, retained]);
  const printTarget = useMemo<LevelTarget | null>(() => pin?.price === undefined ? null
    : { kind: 'print', t: pin.t, price: pin.price }, [pin]);
  const target = bookTarget ?? printTarget;
  const traceActive = traceOpen && target !== null;
  const traceVisible = showInvestigation && traceActive;
  const targetKey = target === null ? '' : target.kind === 'print' ? `print:${target.t}:${target.price}`
    : `book:${target.t}:${target.price}:${target.side}:${target.ref}`;
  if (bookChoice !== null && bookTarget === null) setBookChoice(null);
  if (traceOpen && target === null) setTraceOpen(false);

  useLayoutEffect(() => {
    const stacked = layout === 'stacked' || (root.current?.clientWidth ?? Infinity) <= 780;
    if (traceVisible) {
      const requested = handledTraceFocusRequest.current !== traceFocusRequest;
      if (!wasTraceVisible.current || railHadFocus.current || requested) {
        const rail = traceRail.current;
        if (requested && rail) rail.scrollTop = 0;
        rail?.focus({ preventScroll: true });
        if (stacked) rail?.scrollIntoView({ block: 'start', inline: 'nearest' });
      }
    } else if (wasTraceVisible.current && (railHadFocus.current || restoreFocus.current)) {
      const origin = returnFocus.current;
      const destination = origin?.isConnected && !origin.closest('[hidden], [inert]') && !origin.matches(':disabled')
        ? origin : traceButton.current && !traceButton.current.disabled ? traceButton.current : root.current;
      destination?.focus({ preventScroll: true });
      if (stacked) destination?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      railHadFocus.current = false;
    }
    restoreFocus.current = false;
    wasTraceVisible.current = traceVisible;
    handledTraceFocusRequest.current = traceFocusRequest;
  }, [traceVisible, traceFocusRequest, targetKey, layout]);

  const closeTrace = useCallback(() => {
    restoreFocus.current = true;
    setTraceOpen(false);
  }, []);

  function openTrace() {
    if (target === null) return;
    if (traceVisible) {
      closeTrace();
      return;
    }
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setShowInvestigation(true);
    setTraceOpen(true);
    setTraceFocusRequest(request => request + 1);
  }

  const onTrace = useCallback((next: Extract<LevelTarget, { kind: 'book' }>) => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelectionRevision(revision => revision + 1);
    setTape(previous => ({ ...previous, pin: null, band: null, follow: false }));
    setSelection({ key: series.key, basis: series.basis, start: series.start, point, automaticCutoff: null });
    setBookChoice({ scope, start: series.start, target: next });
    setShowInvestigation(true);
    setTraceOpen(true);
    setTraceFocusRequest(request => request + 1);
  }, [scope, series.key, series.basis, series.start, point]);

  const onSelect = useCallback((bin: Bin) => {
    setSelectionRevision(revision => revision + 1);
    const sameInterval = selected?.start === bin.start && selected.end === bin.end;
    if (!sameInterval) setBookChoice(null);
    setTape(previous => ({ ...previous, follow: false, pin: sameInterval ? previous.pin : null, band: sameInterval ? previous.band : null }));
    setSelection({
      key: series.key, basis: series.basis, start: series.start,
      point: sameInterval && pin !== null ? pin.t : selectionPoint(bin, series.end), automaticCutoff: null,
    });
  }, [selected, pin, series.key, series.basis, series.start, series.end]);
  const onPin = useCallback((next: TapePin | null) => {
    setSelectionRevision(revision => revision + 1);
    const admitted = admittedPin(next, bins, observedStart, series.end);
    setBookChoice(null);
    setTape(previous => ({ ...previous, pin: admitted, follow: false }));
    setSelection({ key: series.key, basis: series.basis, start: series.start, point: admitted?.t ?? point, automaticCutoff: null });
  }, [bins, observedStart, point, series.key, series.basis, series.start, series.end]);
  const onClearBand = useCallback(() => setTape(previous => previous.band === null ? previous : { ...previous, band: null }), []);
  const onFollow = useCallback((active: boolean) => {
    const enabled = active && view === 'tape' && onSeek !== undefined;
    if (enabled) {
      setSelectionRevision(revision => revision + 1);
      setBookChoice(null);
      setTraceOpen(false);
      setSelection(previous => previous.automaticCutoff === null ? previous : { ...previous, automaticCutoff: null });
    }
    setTape(previous => ({ ...previous, follow: enabled, pin: enabled ? null : previous.pin, band: enabled ? null : previous.band }));
  }, [view, onSeek]);
  const seek = useCallback((ns: bigint) => {
    setTape(previous => previous.follow ? { ...previous, follow: false } : previous);
    onSeek?.(ns);
  }, [onSeek]);
  const selectedIndex = selected === null ? -1 : bins.indexOf(selected);
  const onStep = useCallback((direction: -1 | 1) => {
    const bin = bins[selectedIndex + direction];
    if (bin) {
      onSelect(bin);
      setFocusRequest(request => request + 1);
    }
  }, [bins, selectedIndex, onSelect]);
  const openTape = useCallback(() => {
    setView('tape');
    setFocusRequest(request => request + 1);
  }, []);
  const onTape = useCallback((bin: Bin, nextBand: TapeBand) => {
    setSelectionRevision(revision => revision + 1);
    setBookChoice(null);
    setSelection({ key: series.key, basis: series.basis, start: series.start, point: selectionPoint(bin, series.end), automaticCutoff: null });
    setTape(previous => ({ ...previous, pin: null, band: nextBand, follow: false }));
    openTape();
  }, [series.key, series.basis, series.start, series.end, openTape]);

  function changeView(next: MainView) {
    if (next !== view) setTape(previous => previous.follow ? { ...previous, follow: false } : previous);
    if (next === 'tape') openTape();
    else setView(next);
  }

  function labShortcut(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key !== 't' && (key !== 'l' || event.shiftKey || event.repeat || target === null)) return;
    const element = event.target;
    if (element instanceof HTMLElement && (element.isContentEditable || element.closest('input, textarea, select, [role="textbox"]'))) return;
    event.preventDefault();
    event.stopPropagation();
    if (key === 'l') openTrace();
    else openTape();
  }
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
    <section ref={root} className="flow-lab" aria-label="Flow Lab" tabIndex={-1} data-layout={layout} data-investigation={showInvestigation} data-timeline={showTimeline} onKeyDown={labShortcut}>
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
            <p>Initial selection and fallback after retention loss prefer the highest-volume qualifying burst, then the highest-volume valid closed populated interval, then the highest-volume populated interval, then the latest interval. Both are retrospective, not advance alerts. Rewinding before the prefix used for an automatic choice ranks the admitted intervals again, even if that choice's interval remains available. Manual interval choices, including reselecting the same interval, anchor the last included instant, capped by the admitted cutoff; a Tape pin instead anchors its exact group nanosecond. Changing width keeps that exact source point while retained, including width roundtrips; it never seeks. Rewind or scope loss discards future intent. If rewind clips an operator-selected point but leaves its interval available, selection stays in that interval at the newest admitted instant without retaining the lost pin or price band. Bookmarks use current admitted evidence, not saved future outcomes.</p>
            <p>T opens and focuses Tape from the lab, except while editing a field. Left and Right move between intervals from Tape or the interval controls. Tape initially inspects the largest matching timestamp group without pinning it; selecting a group, price or constituent commits a pin without moving replay. A cell price band is a display filter, not an exact price. Filters never redefine all-interval totals. Follow tape tracks the newest admitted populated interval only while Tape is open; manual selections and view changes stop Follow.</p>
            <h3>Trace a level · L</h3>
            <p>In Tape, pin a price or an individual print, then choose Trace level or press L. A footprint cell opens a price-band filter in Tape; choose an exact price there first. In Depth map, choose a sample and row, then Trace depth row. The market, replay cursor and selected interval stay in place. L again or Back to events restores the event investigation. The Investigation toggle hides either view.</p>
            <p>At timestamp includes every observed print at that exact price and time, regardless of tape filters. Between samples broadens time only: it compares the nearest strictly earlier and later admitted samples and counts prints strictly inside that bracket, keeping the timestamp subtotal separate. Until a later sample is admitted, only observations so far are available, not the ending size, change or residual. A depth-row trace compares the selected sample with its immediately preceding sample. Both sampling time and observation time must precede the exclusive cutoff; the cutoff is not a book observation. Equal-time ties cannot establish order.</p>
            <p>Displayed change needs comparable reported endpoints; the arithmetic residual adds observed opposite-side execution size to that change only when continuity, side attribution and boundary evidence permit. It is not additions, cancellations or refill. Missing levels are unavailable, not zero; sparse samples cannot reveal the intervening path. Native rows remain [low, high) display bins, not exact order prices, and do not support exact-price residuals. Dated sample age is not freshness or proof of availability at a decision.</p>
            <p>Partial means the whole time bucket has not been observed; it cannot be classified as a burst. Withheld means the evidence fails a measure's eligibility requirements, even if a bucket is closed. Closing a bucket does not repair ambiguous continuity. Unknown-side prints contribute to volume, profile and VWAP, not delta. CVD accumulates known-side delta only within a contiguous eligible run; inspect “CVD since” and its reset cause. Empty bins, unknown sides, continuity gaps and continuity-segment changes break the run; partial-window and display-limit starts also bound it. Changing width can change these breaks and even the sign. It is not total observed signed size since extract start. Missing or withheld values are unavailable, not zero.</p>
            <p>A burst requires at least 3 prints, at least 2× the mean size of the preceding 4 adjacent, nonempty, closed same-segment intervals, and at least 70% same-side size with no unknown side. Partial or ambiguous intervals are not classified.</p>
            <p>A stalled burst (absolute response ≤1 bp) is only an absorption candidate. Fading requires the immediately following closed interval to have nonzero same-side size ≤⅓ of the burst, with known sides. Neither identifies passive absorption, exhaustion or a future reversal.</p>
            <p>In-bin response compares first and last exact timestamp-group VWAPs; every tied print contributes by size without an invented ordering. Event VWAP → next VWAP uses all event prints as its benchmark. Final group → next VWAP instead uses the event’s final timestamp-group VWAP; Final group age measures that group to the exclusive cutoff, using admission-frontier time for native prints. The two next-interval comparisons require both adjacent intervals closed, positive volume, complete side attribution and the same unambiguous segment. Neither enters classification or ranking. A return from the event VWAP can precede the cutoff; these comparisons are not returns from an executable entry. Quotes, delay, depth and costs would be separate requirements.</p>
            <p>Responses display four decimals in bp, with signed &lt;0.0001 for nonzero values below that precision. Thresholds use unrounded evidence. Approximate VWAP displays and compact plot labels do not replace exact component inputs.</p>
            <p>These are observed executions and sampled depth, not complete market coverage or evidence of trader identity, intent, hidden orders, or future price. Subscription history and prints without base size are excluded. Missing depth is not zero liquidity.</p>
            <p>{onSeek ? 'Jump to interval pauses Reservoir at a closed interval end. Jump to group pins and seeks to that observed group using the existing replay clock. Freeze replay pauses at the displayed prefix and stops Follow; resume with the normal transport. Selection alone never seeks, and nothing beyond the admitted cutoff is revealed.' : 'This is the last painted native snapshot, fixed at open. Follow and replay jumps are unavailable; no new requests or clock-time seeks are made.'}</p>
          </div>
        </details>
        <div className="flow-lab-coverage">
          <span className="flow-lab-observed" title={`Requested window ${requestedRange}; observed range ${observedRange}; start inclusive, end exclusive`}>Observed <strong>{observedRange}</strong>{observedStart < series.end && ' · end exclusive'}</span>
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
          <button type="button" aria-pressed={view === 'footprint'} onClick={() => changeView('footprint')}>Footprint</button>
          <button type="button" aria-label="Tape" aria-pressed={view === 'tape'} aria-keyshortcuts="T" title="T" onClick={() => changeView('tape')}>Tape <kbd aria-hidden="true">T</kbd></button>
          <button type="button" aria-pressed={view === 'depth'} onClick={() => changeView('depth')}>Depth map</button>
        </div>
        <div className="flow-lab-trace-control">
          <button ref={traceButton} type="button" aria-label="Trace level" aria-keyshortcuts="L" aria-pressed={traceVisible}
            title="Trace level · L" disabled={target === null} onClick={openTrace}>Trace level <kbd aria-hidden="true">L</kbd></button>
          <span className="flow-lab-trace-hint">{target === null ? 'Pin a Tape price or Depth row.' : traceVisible
            ? target.kind === 'print' ? <>Pin {target.price} · {timeLabel(series, target.t)}</> : 'L returns to events.'
            : 'L opens the level trace.'}</span>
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
              <RetainedPanel active={view === 'footprint'} series={series} seconds={seconds} selectionRevision={selectionRevision} pin={pin}>
                {observed.prints > 0 ? <StableFootprint {...plotProps} pin={pin} onTape={onTape} active={view === 'footprint'} /> : <div className="flow-lab-empty" role="region" aria-label="Executed footprint"><h3>No executions in this window</h3><p>The observed source contains no eligible prints in the displayed intervals. This is not evidence of zero market activity.</p>{series.books.length > 0 && <button type="button" onClick={() => changeView('depth')}>View observed depth</button>}</div>}
              </RetainedPanel>
            </div>
            <div className="flow-lab-plot flow-lab-tape-plot" hidden={view !== 'tape'}>
              <RetainedPanel active={view === 'tape'} series={series} seconds={seconds} selectionRevision={selectionRevision} pin={pin}>
                <StableTape series={series} selected={selected} pin={pin} onPin={onPin}
                  band={band} onClearBand={onClearBand} onSeek={onSeek ? seek : undefined}
                  follow={follow} onFollow={onFollow} onStep={onStep}
                  focusRequest={view === 'tape' ? focusRequest : 0} active={view === 'tape'} />
              </RetainedPanel>
            </div>
            <div className="flow-lab-plot" hidden={view !== 'depth'}>
              <RetainedPanel active={view === 'depth'} series={series} seconds={seconds} selectionRevision={selectionRevision} target={target}>
                {series.books.length > 0 ? <StableDepthMap {...plotProps} target={target} onTrace={onTrace} resolveDepth={resolveDepth} /> : <div className="flow-lab-empty" role="region" aria-label="Depth history"><h3>No observed depth</h3><p>No eligible depth observations are present in this source window. Executions cannot reconstruct missing liquidity.</p>{observed.prints > 0 && <button type="button" onClick={() => changeView('footprint')}>View executions</button>}</div>}
              </RetainedPanel>
            </div>
          </div>
          <div className="flow-lab-timeline" hidden={!showTimeline}>
            <RetainedPanel active={showTimeline} series={series} seconds={seconds} selectionRevision={selectionRevision}>
              {bins.length > 0 ? <StableTimeline {...plotProps} /> : <div className="flow-lab-empty" role="region" aria-label="Flow timeline"><h3>No timeline yet</h3><p>No observed time window is available for interval analysis.</p></div>}
            </RetainedPanel>
          </div>
        </div>
        <div className="flow-lab-investigation" hidden={!showInvestigation}>
          <div className="flow-lab-events" hidden={traceActive}>
            <RetainedPanel active={showInvestigation && !traceActive} series={series} seconds={seconds} selectionRevision={selectionRevision}><StableInvestigation {...plotProps} onSeek={onSeek ? seek : undefined} /></RetainedPanel>
          </div>
          <div ref={traceRail} className="flow-lab-level" tabIndex={-1} aria-label="Level trace panel" hidden={!traceActive}
            onFocusCapture={() => { railHadFocus.current = true; }}
            onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) railHadFocus.current = false; }}>
            {traceActive && target !== null && <RetainedPanel active={traceVisible} series={series} seconds={seconds} selectionRevision={selectionRevision} target={target}>
              <Trace.Boundary fallback={<div className="flow-lab-trace-loading" role="status">Loading level investigation…</div>}>
                <Trace.Panel key={targetKey} series={series} target={target} onClose={closeTrace} resolveDepth={resolveDepth} />
              </Trace.Boundary>
            </RetainedPanel>}
          </div>
        </div>
      </div>
    </section>
  );
}
