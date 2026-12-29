import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { elapsedLabel, formatQty, formatResponse, timeLabel } from './model';
import type { Bin, PlotProps, Series } from './model';

const HEIGHT = 120;
const LEFT = 108;
const RIGHT = 12;
const CVD_TOP = 12;
const CVD_BOTTOM = 50;
const DELTA_ZERO = 79;
const DELTA_RANGE = 13;

function signed(value: string): string {
  return value.startsWith('-') || !/[1-9]/.test(value) ? value : `+${value}`;
}

function coordinate(value: string | null): number | null {
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function intervalState(bin: Bin): string {
  const state = !bin.prints.length ? 'No observed prints'
    : bin.segment === null ? 'Mixed segments / continuity withheld'
    : !bin.prints.some(print => print.side !== 'unknown') ? 'Unknown-side prints only'
    : bin.prints.some(print => print.side === 'unknown') ? 'Unknown-side size excluded from delta'
    : 'Known-side prints';
  return `${bin.closed ? 'Closed' : 'Partial'} · ${state}`;
}

function quantities(bin: Bin) {
  const observed = bin.prints.length > 0;
  const known = bin.prints.some(print => print.side !== 'unknown');
  return {
    delta: known ? signed(bin.delta) : 'unavailable',
    buy: known ? bin.buy : 'unavailable',
    sell: known ? bin.sell : 'unavailable',
    unknown: observed ? bin.unknown : 'unavailable',
    volume: observed ? bin.volume : 'unavailable',
  };
}

function cvdContext(series: Series, bin: Bin): string {
  const reason = bin.cvdReason?.replaceAll('_', ' ');
  if (bin.cvdStart === null || bin.cvd === null) return `CVD unavailable${reason ? ` · ${reason}` : ''}`;
  return `CVD since ${timeLabel(series, bin.cvdStart)} ${series.basis === 'utc' ? 'UTC' : 'elapsed'}${reason ? ` · ${reason}` : ''}`;
}

function responseContext(series: Series, bin: Bin): string {
  const cutoff = bin.end < series.end ? bin.end : series.end;
  const age = bin.finalTime === null ? 'Unavailable' : `${elapsedLabel(cutoff - bin.finalTime)} (${cutoff - bin.finalTime} ns)`;
  return `In-bin response (first → last exact timestamp-group VWAP): ${formatResponse(bin, 'response')}; Event VWAP → next VWAP: ${formatResponse(bin, 'after')}; Final group → next VWAP: ${formatResponse(bin, 'nextFromFinal')}; Final group age: ${age} to exclusive cutoff${series.basis === 'mono' ? ' · admission frontier groups, not original receipt times' : ''}`;
}

const RESPONSE_CENSORING = 'Both next-interval comparisons are withheld until the event and immediately next interval are closed, positive-volume, fully known-side and in the same uninterrupted segment. In-bin response may describe a partial interval; it requires two distinct exact timestamp groups and never implies a closed candidate.';

export function Timeline({ series, bins, selected, onSelect }: PlotProps) {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1000);
  const [cursor, setCursor] = useState<{ key: string; start: bigint; bins: readonly Bin[]; selection: Bin | null; width: number } | null>(null);
  const instructionsId = useId();

  useEffect(() => {
    const node = container.current;
    if (!node) return;
    const resize = () => setWidth(Math.max(480, Math.floor(node.clientWidth)));
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const plot = useMemo(() => {
    const first = bins[0];
    const last = bins[bins.length - 1];
    if (!first || !last) return null;
    const duration = last.end - first.start;
    if (duration <= 0n) return null;
    // Subtract the origin before converting: epoch nanoseconds never become chart coordinates.
    const x = (t: bigint) => LEFT + Number(t - first.start) / Number(duration) * (width - LEFT - RIGHT);
    let cvdLow = Infinity;
    let cvdHigh = -Infinity;
    let deltaMax = 0;
    let deltaScale = '0';
    let partial = 0;
    let empty = 0;
    let mixed = 0;
    let withheld = 0;
    const points = bins.map(bin => {
      const known = bin.prints.some(print => print.side !== 'unknown');
      const cvd = known && bin.segment !== null && !bin.prints.some(print => print.side === 'unknown') ? coordinate(bin.cvd) : null;
      const delta = known ? coordinate(bin.delta) : null;
      if (!bin.closed) partial++;
      if (!bin.prints.length) empty++;
      else if (bin.segment === null) mixed++;
      if (cvd === null) withheld++;
      if (cvd !== null) {
        cvdLow = Math.min(cvdLow, cvd);
        cvdHigh = Math.max(cvdHigh, cvd);
      }
      if (delta !== null && Math.abs(delta) > deltaMax) {
        deltaMax = Math.abs(delta);
        deltaScale = bin.delta.replace(/^-/, '');
      }
      const left = x(bin.start);
      const right = x(bin.end);
      return { bin, left, right, center: (left + right) / 2, cvd, delta };
    });
    const hasCvd = cvdLow !== Infinity;
    const cvdSpan = hasCvd ? cvdHigh - cvdLow : 0;
    const cvdY = (value: number) => cvdSpan === 0 ? (CVD_TOP + CVD_BOTTOM) / 2
      : CVD_BOTTOM - (value - cvdLow) / cvdSpan * (CVD_BOTTOM - CVD_TOP);
    const magnitude = Math.max(Math.abs(cvdLow), Math.abs(cvdHigh));
    const precision = cvdSpan > 0
      ? Math.min(15, Math.max(4, Math.ceil(Math.log10(magnitude / cvdSpan)) + 3)) : 6;
    const axisLabel = (value: number) => {
      const label = Number(value.toPrecision(precision)).toString();
      return label.length > 13 ? value.toExponential(precision - 1) : label;
    };
    const cvdTicks = !hasCvd ? [] : cvdSpan === 0
      ? [{ value: cvdLow, y: cvdY(cvdLow), label: axisLabel(cvdLow) }]
      : [
        { value: cvdHigh, y: CVD_TOP, label: axisLabel(cvdHigh) },
        { value: cvdLow, y: CVD_BOTTOM, label: axisLabel(cvdLow) },
      ];
    let path = '';
    for (let index = 0; index < points.length; index++) {
      const point = points[index]!;
      if (point.cvd === null) continue;
      const previous = points[index - 1];
      const connected = previous && previous.cvd !== null && previous.bin.closed && point.bin.closed
        && previous.bin.end === point.bin.start && previous.bin.segment === point.bin.segment
        && point.bin.cvdStart !== null && previous.bin.cvdStart === point.bin.cvdStart;
      path += `${connected ? 'L' : 'M'}${point.center},${cvdY(point.cvd)}`;
    }
    const tickCount = Math.max(2, Math.min(8, Math.floor((width - LEFT - RIGHT) / 110)));
    const stride = Math.max(1, Math.ceil(bins.length / (tickCount - 1)));
    const ticks = [];
    for (let index = 0; index < bins.length; index += stride) {
      const t = bins[index]!.start;
      ticks.push({ t, x: x(t) });
    }
    if (x(last.end) - ticks[ticks.length - 1]!.x >= 90) {
      ticks.push({ t: last.end, x: x(last.end) });
    }
    return { points, path, cvdY, cvdTicks, hasCvd, cvdLow, cvdHigh, deltaMax, deltaScale, ticks, partial, empty, mixed, withheld };
  }, [bins, width]);

  const selectedIndex = selected ? bins.findIndex(bin => bin.start === selected.start && bin.end === selected.end) : -1;
  const cursorIndex = cursor?.key === series.key && cursor.bins === bins && cursor.selection === selected && cursor.width === width
    ? bins.findIndex(bin => bin.start === cursor.start) : -1;
  const activeIndex = cursorIndex >= 0 ? cursorIndex : selectedIndex >= 0 ? selectedIndex : bins.length - 1;
  const active = bins[activeIndex];
  const activePoint = plot?.points[activeIndex];
  const selectedPoint = plot?.points[selectedIndex];
  const timeBasis = series.basis === 'utc' ? 'UTC' : 'elapsed';
  const intervalLabel = active ? `${timeLabel(series, active.start)}–${timeLabel(series, active.end)} ${timeBasis}` : '';
  const burstLabel = active?.burst ? `Burst ${active.multiple === null ? '' : `${active.multiple.toFixed(2)}× prior four`}` : '';
  const inspectedCvd = activePoint?.cvd == null ? null : active?.cvd;
  const inspected = active ? quantities(active) : null;
  const inspectionLabel = activeIndex === selectedIndex ? 'Selected' : 'Preview';
  const first = bins[0];
  const last = bins[bins.length - 1];
  const sourceStart = series.observedStart !== undefined && series.observedStart > series.start ? series.observedStart : series.start;
  const observedStart = first && first.start > sourceStart ? first.start : sourceStart;
  const observedEnd = last && last.end < series.end ? last.end : series.end;
  const observedRange = observedStart < observedEnd
    ? `${timeLabel(series, observedStart)}–${timeLabel(series, observedEnd)} ${timeBasis}`
    : 'unavailable';
  const activeStart = active && active.start > sourceStart ? active.start : sourceStart;
  const activeEnd = active && active.end < series.end ? active.end : series.end;
  const activeObserved = activeStart < activeEnd
    ? `${timeLabel(series, activeStart)}–${timeLabel(series, activeEnd)} ${timeBasis}`
    : 'unavailable';
  const rangeLabel = plot && first && last
    ? `Requested intervals ${timeLabel(series, first.start)}–${timeLabel(series, last.end)} ${timeBasis}; observed ${observedRange} · ${bins.length} intervals · ${plot.partial} partial · ${plot.empty} empty · ${plot.mixed} mixed/withheld · ${plot.withheld} CVD unavailable`
    : 'Observed range unavailable';
  const accumulationLabel = active ? cvdContext(series, active) : 'CVD unavailable';
  const exactReadout = active && inspected
    ? `${inspectionLabel} requested interval ${intervalLabel}; observed ${activeObserved}; ${intervalState(active)}; known-side delta subtotal ${inspected.delta}; CVD ${inspectedCvd ?? 'unavailable'}; ${accumulationLabel}${active.cvdStart === null ? '' : ` (${active.cvdStart} ns)`}; buy ${inspected.buy}; sell ${inspected.sell}; unknown ${inspected.unknown}; observed volume ${inspected.volume} base units; ${active.prints.length} prints${burstLabel ? `; ${burstLabel}` : ''}${active.stalled ? '; in-bin stalled response candidate' : ''}${active.fading ? '; in-bin fading flow versus preceding burst' : ''}; ${responseContext(series, active)}; ${RESPONSE_CENSORING}`
    : 'No observed intervals';
  const plotTitle = `${rangeLabel}; ${exactReadout}`;

  function indexAtPointer(event: { currentTarget: SVGSVGElement; clientX: number }): number {
    if (!plot) return -1;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width <= 0) return -1;
    const x = (event.clientX - bounds.left) / bounds.width * width;
    if (x < LEFT || x > width - RIGHT) return -1;
    return plot.points.findIndex(point => x >= point.left && x < point.right);
  }

  function inspect(index: number) {
    const bin = bins[index];
    if (!bin) { setCursor(null); return; }
    setCursor(previous => previous?.key === series.key && previous.start === bin.start
      && previous.bins === bins && previous.selection === selected && previous.width === width
      ? previous : { key: series.key, start: bin.start, bins, selection: selected, width });
  }

  function navigate(event: KeyboardEvent<SVGSVGElement>) {
    if (!bins.length || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
    let index = selectedIndex >= 0 ? selectedIndex : bins.length - 1;
    switch (event.key) {
      case 'ArrowLeft': case 'ArrowDown': index--; break;
      case 'ArrowRight': case 'ArrowUp': index++; break;
      case 'Home': index = 0; break;
      case 'End': index = bins.length - 1; break;
      case 'PageUp': index += 10; break;
      case 'PageDown': index -= 10; break;
      case 'Enter': case ' ': break;
      case 'Escape': setCursor(null); event.preventDefault(); return;
      default: return;
    }
    event.preventDefault();
    index = Math.max(0, Math.min(bins.length - 1, index));
    const bin = bins[index];
    if (bin) {
      setCursor(null);
      onSelect(bin);
    }
  }

  return <section className="flow-timeline" aria-label="Flow timeline">
    <header className="flow-timeline-head">
      <strong>Delta / CVD</strong>
      <span className="flow-timeline-legend"><i className="flow-timeline-line-key" />CVD · local range</span>
      <span className="flow-timeline-legend"><i className="flow-timeline-bar-key" />Known-side Δ · zero baseline</span>
      <span className="flow-timeline-legend"><i className="flow-timeline-burst-key" />Burst</span>
      <span className="flow-timeline-legend">× Unavailable</span>
      <span className="flow-timeline-meta">Base units · {timeBasis}</span>
      <span className="flow-timeline-summary" title={rangeLabel}>CVD gaps / resets not joined · Hover previews; click or arrow keys select</span>
    </header>
    <div className="flow-timeline-scroll" ref={container}>
      {plot ? <svg className="flow-timeline-plot" width={width} height="100%" viewBox={`0 0 ${width} ${HEIGHT}`} preserveAspectRatio="none"
        role="slider" tabIndex={0} aria-label="Inspect flow interval" aria-orientation="horizontal"
        aria-valuemin={0} aria-valuemax={bins.length - 1} aria-valuenow={activeIndex}
        aria-valuetext={exactReadout} aria-describedby={instructionsId}
        onKeyDown={navigate}
        onPointerMove={event => inspect(indexAtPointer(event))}
        onPointerLeave={() => setCursor(null)}
        onBlur={() => setCursor(null)}
        onClick={event => {
          const index = indexAtPointer(event);
          const bin = bins[index];
          if (bin) {
            setCursor(null);
            onSelect(bin);
            event.currentTarget.focus({ preventScroll: true });
          }
        }}>
        <title>{plotTitle}</title>
        {plot.points.filter(point => !point.bin.closed).map(point => <rect key={point.bin.start.toString()}
          className="flow-timeline-partial" x={point.left} y={2} width={point.right - point.left} height={94} />)}
        {selectedPoint && <rect className="flow-timeline-selection" x={selectedPoint.left} y={2}
          width={selectedPoint.right - selectedPoint.left} height={94} />}
        {[CVD_TOP, CVD_BOTTOM, DELTA_ZERO - DELTA_RANGE, DELTA_ZERO, DELTA_ZERO + DELTA_RANGE].map(y =>
          <line key={y} className={y === DELTA_ZERO ? 'flow-timeline-zero' : 'flow-timeline-grid'}
            x1={LEFT} x2={width - RIGHT} y1={y} y2={y} />)}
        {plot.hasCvd && plot.cvdLow < 0 && plot.cvdHigh > 0 &&
          <line className="flow-timeline-zero" x1={LEFT} x2={width - RIGHT} y1={plot.cvdY(0)} y2={plot.cvdY(0)} />}
        <g className="flow-timeline-axis">
          <text x={8} y={34}>CVD</text>
          {plot.cvdTicks.map(tick => <text key={tick.value} x={LEFT - 7} y={tick.y + 4} textAnchor="end">
            <title>{`${tick.value} base units · local-range linear axis, not zero-based`}</title>{tick.label}
          </text>)}
          {!plot.hasCvd && <text x={LEFT + 8} y={35}>CVD unavailable</text>}
          <text x={8} y={83}>Δ</text>
          {plot.deltaMax > 0 && <text x={LEFT - 7} y={DELTA_ZERO - DELTA_RANGE + 4} textAnchor="end">+{formatQty(plot.deltaScale)}</text>}
          <text x={LEFT - 7} y={DELTA_ZERO + 4} textAnchor="end">0</text>
          {plot.deltaMax > 0 && <text x={LEFT - 7} y={DELTA_ZERO + DELTA_RANGE + 4} textAnchor="end">−{formatQty(plot.deltaScale)}</text>}
        </g>
        {plot.points.map(point => {
          const bin = point.bin;
          const barHeight = point.delta === null || plot.deltaMax === 0 ? 0 : Math.abs(point.delta) / plot.deltaMax * DELTA_RANGE;
          const direction = point.delta === null || point.delta === 0 ? 'flat' : point.delta > 0 ? 'buy' : 'sell';
          const values = quantities(bin);
          const title = `${timeLabel(series, bin.start)}–${timeLabel(series, bin.end)} ${timeBasis}; ${intervalState(bin)}; known-side delta ${values.delta}; CVD ${point.cvd === null ? 'unavailable' : bin.cvd}; ${cvdContext(series, bin)}; volume ${values.volume} base; buy ${values.buy}; sell ${values.sell}; unknown ${values.unknown}; ${responseContext(series, bin)}`;
          return <g key={bin.start.toString()} className={!bin.closed || bin.segment === null || /[1-9]/.test(bin.unknown) ? 'flow-timeline-unsettled' : undefined}>
            <title>{title}</title>
            {point.delta !== null ? <rect className={`flow-timeline-bar flow-timeline-${direction}`}
              x={point.left + Math.min(1.5, (point.right - point.left) / 4)}
              width={Math.max(.5, point.right - point.left - 3)}
              y={point.delta === 0 ? DELTA_ZERO - .5 : point.delta > 0 ? DELTA_ZERO - Math.max(1, barHeight) : DELTA_ZERO}
              height={Math.max(1, barHeight)} /> :
              <path className="flow-timeline-unavailable" d={`M${point.center - 2},${DELTA_ZERO - 2}l4,4m-4,0l4,-4`} />}
            {point.cvd !== null && <circle className="flow-timeline-cvd-point" cx={point.center}
              cy={plot.cvdY(point.cvd)} r={2} />}
            {bin.burst && <path className="flow-timeline-burst" d={`M${point.center},1l4,4l-4,4l-4,-4Z`} />}
          </g>;
        })}
        <path className="flow-timeline-cvd" d={plot.path} />
        {activePoint && <line className="flow-timeline-cursor" x1={activePoint.center} x2={activePoint.center} y1={2} y2={96} />}
        <g className="flow-timeline-axis">
          {plot.ticks.map((tick, index) => <g key={tick.t.toString()}>
            <line className="flow-timeline-tick" x1={tick.x} x2={tick.x} y1={96} y2={99} />
            <text x={tick.x} y={110} textAnchor={index === 0 ? 'start' : index === plot.ticks.length - 1 ? 'end' : 'middle'}>
              {timeLabel(series, tick.t)}
            </text>
          </g>)}
        </g>
      </svg> : <p className="flow-timeline-empty">No observed intervals in this window.</p>}
    </div>
    <div className="flow-timeline-readout" tabIndex={0} role="group" aria-label={exactReadout} title={exactReadout}>
      {active && inspected ? <>
        <span className={activeIndex === selectedIndex ? 'flow-timeline-selected-label' : undefined} title={`Requested interval [${active.start}, ${active.end}) ns`}>{inspectionLabel} {intervalLabel}</span>
        <span>Known-side Δ <b className={activePoint?.delta == null || activePoint.delta === 0 ? undefined : activePoint.delta < 0 ? 'flow-timeline-negative' : 'flow-timeline-positive'}>{inspected.delta === 'unavailable' ? 'unavailable' : signed(formatQty(active.delta))}</b></span>
        <span className="flow-timeline-accumulation" title={active.cvdStart === null ? accumulationLabel : `${accumulationLabel} · ${active.cvdStart} ns`}>
          {accumulationLabel}{inspectedCvd == null ? '' : <> · <b>{signed(formatQty(inspectedCvd))}</b></>}
        </span>
        {burstLabel && <span className="flow-timeline-burst-label">{burstLabel}</span>}
        <span className={`flow-timeline-context${!active.closed ? ' flow-timeline-partial-label' : ''}`}>{intervalState(active)}{!active.closed ? ` · Observed ${activeObserved}` : ''}</span>
      </> : <span>Known-side delta only; unknown side excluded.</span>}
    </div>
    <span className="flow-timeline-help" id={instructionsId}>
      Base-size units. Delta is a known-side subtotal, not net flow when unknown-side size exists.
      No observed prints means unavailable volume; no known-side prints means unavailable delta, marked ×, not zero.
      Balanced observed buys and sells retain a real zero delta.
      CVD uses a local-range linear axis, not a zero baseline; constant values are centered.
      CVD accumulates within each uninterrupted segment of the displayed window; gaps, unknown sides, mixed segments, partial intervals and resets are not connected.
      Time ticks mark actual interval boundaries. The observed range excludes any unobserved portion of partial intervals.
      Hover previews an interval without changing selection; click to select.
      Event VWAP → next VWAP and Final group → next VWAP are separate next-interval evidence, not in-bin activity.
      {RESPONSE_CENSORING}
      Arrow keys select adjacent intervals; Home and End select first and last; Page keys move ten intervals.
      Dashed amber bands are partial intervals. Burst diamonds mark observed-volume bursts, not trader intent.
    </span>
  </section>;
}
