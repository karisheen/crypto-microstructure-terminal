import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { compareDepth, formatDepthImbalance } from '../depth-ladder-model';
import { addExact } from '../history/flow-bins';
import { elapsedLabel, timeLabel } from './model';
import type { Depth, PlotProps } from './model';
import { depthColumnWindow, depthGeometry, depthIntervalKey, depthMapModel, depthPriceLabel, depthRebound, depthScope, depthSelectionBin, depthStackInspection, moveDepthSelection, priorDepthSample } from './depth-model';
import type { DepthCellGeometry, DepthRow, ResolveDepth } from './depth-model';
import type { LevelTarget } from './level-model';

interface DepthMapProps extends PlotProps {
  target?: LevelTarget | null;
  onTrace?: (target: Extract<LevelTarget, { kind: 'book' }>) => void;
  resolveDepth?: ResolveDepth;
}
interface Selection { scope: string; interval: string; sample: string; side: 'bid' | 'ask'; price: string }
function touchLabel(price: string | null, grid: NonNullable<Depth['grid']>): string {
  if (price === null) return 'unknown';
  return `${price} · ${compareDepth(price, grid.low) >= 0 && compareDepth(price, grid.high) < 0 ? 'inside' : 'outside'} grid`;
}

function provenance(book: Depth): { block: string | null; fields: readonly (readonly [string, string])[] } {
  // Sources encode exact reference tuples; authored fixtures may use plain references.
  let parts: unknown;
  try { parts = JSON.parse(book.ref); } catch { return { block: null, fields: [['Reference', book.ref]] }; }
  if (Array.isArray(parts) && parts.every((part): part is string => typeof part === 'string')) {
    if (parts.length === 3) return { block: parts[2]!, fields: [['Source key', parts[0]!], ['Publisher time (ms)', parts[1]!], ['Block', parts[2]!]] };
    if (parts.length === 5) return { block: null, fields: [['Session', parts[0]!], ['Clock', parts[1]!], ['Ingest ordinal', parts[2]!], ['Event index', parts[3]!], ['Receive monotonic (ns)', parts[4]!]] };
  }
  return { block: null, fields: [['Reference', book.ref]] };
}

// Chromium can latch both directions to the same scroller, even at its edge.
// Route only straight vertical input still physically over this plot, one
// scrollport per event. Leave other gestures and the outer page to the browser.
function bindDepthWheel(plot: HTMLElement) {
  const root = plot.closest('.flow-lab');
  if (!root) return;
  let fraction = 0;
  let fractionPort: HTMLElement | null = null;
  const reset = () => { fraction = 0; fractionPort = null; };
  const wheel = (event: WheelEvent) => {
    const mode = event.deltaMode;
    if (!event.cancelable || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
      || !event.deltaY || event.deltaX || event.deltaZ || plot.scrollHeight <= plot.clientHeight
      || !plot.contains(document.elementFromPoint(event.clientX, event.clientY))) {
      reset();
      return;
    }
    const direction = Math.sign(event.deltaY);
    for (let port: HTMLElement | null = plot; port; port = port.parentElement) {
      const style = getComputedStyle(port);
      const scrollable = style.overflowY === 'auto' || style.overflowY === 'scroll';
      const before = port.scrollTop;
      // At a native bottom, rounded dimensions can leave a writable pixel
      // that the next native wheel undoes. Skip it only on the way out through
      // a scrolled ancestor; the plot must retain its last pixel of travel.
      const bottomSlack = port !== plot && style.overscrollBehaviorY === 'auto' ? 1 : 0;
      const bottom = scrollable ? port.scrollHeight - port.clientHeight : 0;
      const canScrollDown = bottom - before > (before > 0 ? bottomSlack : 0);
      if (scrollable && (direction < 0 ? before > 0 : canScrollDown)) {
        const unit = mode === WheelEvent.DOM_DELTA_PAGE ? port.clientHeight
          : mode === WheelEvent.DOM_DELTA_LINE ? parseFloat(style.lineHeight) || parseFloat(style.fontSize) : 1;
        // Net only the signed fractions: a reversal's whole pixels move immediately.
        const carry = port === fractionPort && (fraction < 0 ? before > 0 : canScrollDown) ? fraction : 0;
        const delta = event.deltaY * unit;
        const whole = Math.trunc(delta);
        const remainder = (delta - whole) + carry;
        const extra = Math.trunc(remainder);
        const pixels = whole + extra;
        if (pixels) port.scrollTop = before + pixels;
        const after = pixels ? port.scrollTop : before;
        // A clamped write with no travel also leaves the wheel for the next port.
        if (!pixels || after !== before) {
          // Allow tiny inward steps to build up at an edge, but never carry into one.
          if (!pixels || (after === before + pixels && after > 0 && bottom - after > bottomSlack)) {
            fraction = remainder - extra;
            fractionPort = port;
          } else reset();
          event.preventDefault();
          return;
        }
      }
      if (port === root || (scrollable && style.overscrollBehaviorY !== 'auto')) break;
    }
    reset();
  };
  plot.addEventListener('wheel', wheel, { passive: false });
  plot.addEventListener('pointerleave', reset);
  return () => {
    plot.removeEventListener('wheel', wheel);
    plot.removeEventListener('pointerleave', reset);
  };
}

export function DepthMap({ series, bins, selected, onSelect, target, onTrace, resolveDepth = depthMapModel }: DepthMapProps) {
  const model = useMemo(() => resolveDepth(series), [series, resolveDepth]);
  const baseGeometry = useMemo(() => depthGeometry(model), [model]);
  const priceLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const sample of model.samples) for (const row of sample.rows) {
      if (!labels.has(row.price)) labels.set(row.price, depthPriceLabel(series, row.price));
    }
    return labels;
  }, [model, series]);
  const plot = useRef<HTMLDivElement>(null);
  const lab = useRef<HTMLElement>(null);
  // Do not construct the complete SVG before the browser has measured its viewport.
  // A standalone static render still includes every sample without any DOM support.
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(() =>
    typeof window === 'undefined' ? null : { width: 0, height: 0 });
  const [labWidth, setLabWidth] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  const hasSamples = model.samples.length > 0;
  useEffect(() => {
    if (!plot.current) return;
    return bindDepthWheel(plot.current);
  }, [hasSamples]);
  useEffect(() => {
    const element = plot.current;
    const section = lab.current;
    if (!element || !section) return;
    const measure = () => {
      const width = element.clientWidth, height = element.clientHeight;
      setLabWidth(previous => previous === section.clientWidth ? previous : section.clientWidth);
      if (width <= 0 || height <= 0) return;
      setViewport(previous => previous?.width === width && previous.height === height ? previous : { width, height });
      setScrollLeft(element.scrollLeft);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(section);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasSamples]);
  const geometry = useMemo(() => {
    if (!viewport?.width || !viewport.height) return baseGeometry;
    const { left } = baseGeometry;
    const top = 32;
    const footer = model.samples.some(sample => sample.omitted > 0) ? 64 : 48;
    const count = Math.max(1, model.samples.length);
    // Keep each discrete sample readable; only dense histories need horizontal scrolling.
    const width = Math.max(viewport.width, left + count * 120 + 14);
    const column = (width - left - 14) / count;
    // Remove unused margins, not labels or dense ladder scroll height.
    // The footer includes the dated sample, gap and any row-omission label.
    const sourceSpan = baseGeometry.bottom - baseGeometry.top;
    const span = Math.max(sourceSpan / 2, viewport.height - top - footer);
    const bottom = top + span;
    const scale = span / sourceSpan;
    const project = (y: number) => top + (y - baseGeometry.top) * scale;
    let lastTick = -Infinity;
    const axis = baseGeometry.axis.flatMap(tick => {
      const y = project(tick.y);
      if (y - lastTick < 24) return [];
      lastTick = y;
      return [{ price: tick.price, y }];
    });
    const cells = baseGeometry.cells.map((rows, position) => rows.map(cell => {
      const height = Math.min(8, cell.height * scale);
      return {
        ...cell,
        x: left + position * column + (cell.row.side === 'bid' ? 12 : column / 2 + 3),
        y: project(cell.y + cell.height / 2) - height / 2,
        width: column / 2 - 15,
        height,
      };
    }));
    return { left, top, bottom, column, width, height: bottom + footer, axis, cells };
  }, [baseGeometry, model.samples, viewport]);
  const stickyAxis = !viewport?.width || viewport.width >= geometry.left + 120;
  const columnWindow = depthColumnWindow(model.samples.length, geometry.left, geometry.column,
    viewport === null ? null : { width: viewport.width, scrollLeft, stickyAxis });
  const inWindow = (position: number) => position >= columnWindow.start && position < columnWindow.end;
  const scope = depthScope(series);
  const interval = depthIntervalKey(selected);
  const [choice, setChoice] = useState<Selection | null>(null);
  const [contrast, setContrast] = useState(false);
  const prior = priorDepthSample(model, series, selected);
  const chosen = choice?.scope === scope && choice.interval === interval
    ? model.samples.findIndex(sample => sample.id === choice.sample) : -1;
  const cutoff = selected && selected.end < series.end ? selected.end : series.end;
  const chosenSample = model.samples[chosen];
  const validChoice = !!chosenSample && prior >= 0 && chosenSample.book.t < cutoff && chosenSample.book.observed < cutoff;
  // Invalidate intent, not merely its display: a later replay prefix or width
  // roundtrip must not resurrect a row the operator already saw disappear.
  if (choice && !validChoice) setChoice(null);
  const index = validChoice ? chosen : prior;
  const sample = model.samples[index];
  const visibleSelection = useRef<{
    scope: string; interval: string; choice: Selection | null; width: number; height: number; left: number;
    columnLeft: number; columnRight: number; obscured: number; rowTop: number | null; rowBottom: number | null;
  } | null>(null);
  const reference = useMemo(() => sample ? provenance(sample.book) : null, [sample]);
  const linkedBins = useMemo(() => model.samples.map(item => bins.find(bin => item.book.t >= bin.start && item.book.t < bin.end
    && item.book.observed < bin.end)), [model, bins]);
  const navigable = useMemo(() => linkedBins.flatMap((bin, position) => bin ? [position] : []), [linkedBins]);
  const previousIndex = navigable.filter(position => position < index).at(-1) ?? -1;
  const nextIndex = navigable.find(position => position > index) ?? -1;
  const committed = useMemo(() => {
    if (!target || target.t < series.start || target.t >= series.end) return null;
    if (target.kind === 'print') {
      return series.prints.some(print => print.t === target.t && compareDepth(print.price, target.price) === 0) ? target : null;
    }
    return model.samples.some(item => item.book.t === target.t && item.book.ref === target.ref
      && item.rows.some(level => level.side === target.side && compareDepth(level.price, target.price) === 0)) ? target : null;
  }, [target, series.start, series.end, series.prints, model.samples]);
  // An inspected price that disappears in another sample stays absent; it does not
  // silently become the largest row at an unrelated price.
  const defaultRow = !validChoice && sample && committed && !(series.step !== null && committed.kind === 'print')
    ? sample.rows.find(candidate => (committed.kind === 'print' || candidate.side === committed.side)
      && compareDepth(candidate.price, committed.price) === 0)
    : undefined;
  const row = validChoice && choice
    ? sample?.rows.find(candidate => candidate.side === choice.side && compareDepth(candidate.price, choice.price) === 0)
    : defaultRow ?? sample?.rows.reduce<DepthRow | undefined>((best, candidate) => !best || compareDepth(candidate.size, best.size) > 0 ? candidate : best, undefined);
  const missingRow = !!(validChoice && choice && !row);
  const rebounds = useMemo(() => model.samples.map((item, position) => new Map(item.rows.flatMap(level => {
    const evidence = depthRebound(model, position, level);
    return evidence ? [[level, evidence] as const] : [];
  }))), [model]);
  const rebound = row ? rebounds[index]?.get(row) : null;
  const candidates = useMemo(() => rebounds.flatMap((rows, position) => linkedBins[position]
    ? [...rows.keys()].map(level => ({ position, level })) : []), [rebounds, linkedBins]);
  const candidateIndex = candidates.findIndex(candidate => candidate.position === index && candidate.level === row);
  const nextRebound = candidateIndex >= 0 ? candidates[(candidateIndex + 1) % candidates.length]
    : candidates.find(candidate => candidate.position >= index) ?? candidates[0];
  const activeCell = geometry.cells[index]?.find(cell => cell.row === row);
  useEffect(() => {
    const element = plot.current;
    if (!element || !viewport?.width || !viewport.height) return;
    const previous = visibleSelection.current;
    const columnLeft = geometry.left + index * geometry.column + 3;
    const columnRight = columnLeft + geometry.column - 6;
    const obscured = stickyAxis ? geometry.left : 0;
    const rowTop = activeCell?.y ?? null;
    const rowBottom = activeCell ? activeCell.y + activeCell.height : null;
    visibleSelection.current = { scope, interval, choice, width: viewport.width, height: viewport.height,
      left: geometry.left, columnLeft, columnRight, obscured, rowTop, rowBottom };
    if (index < 0) return;
    const unchanged = previous?.scope === scope && previous.interval === interval && previous.choice === choice;
    // Resize follows only a previously in-view selection on each axis independently.
    // Manual panning away survives until explicit navigation reveals the target again.
    const revealColumn = !unchanged || ((previous.width !== viewport.width || previous.left !== geometry.left)
      && previous.columnLeft < element.scrollLeft + previous.width
      && previous.columnRight > element.scrollLeft + previous.obscured);
    const revealRow = !unchanged || ((previous.height !== viewport.height || previous.rowTop !== rowTop || previous.rowBottom !== rowBottom)
      && previous.rowTop !== null && previous.rowBottom !== null
      && previous.rowTop < element.scrollTop + previous.height && previous.rowBottom > element.scrollTop);
    if (revealColumn) {
      const available = element.clientWidth - obscured;
      // When even an unsticky column cannot fit, expose the chosen bid/ask hit target.
      const left = activeCell && columnRight - columnLeft > available ? activeCell.x : columnLeft;
      const right = activeCell && columnRight - columnLeft > available ? activeCell.x + activeCell.width : columnRight;
      if (left < element.scrollLeft + obscured || right - left > available) element.scrollLeft = left - obscured;
      else if (right > element.scrollLeft + element.clientWidth) element.scrollLeft = right - element.clientWidth;
      setScrollLeft(element.scrollLeft);
    }
    if (activeCell && revealRow) {
      if (activeCell.y < element.scrollTop) element.scrollTop = Math.max(0, activeCell.y - 4);
      else if (activeCell.y + activeCell.height > element.scrollTop + element.clientHeight) {
        element.scrollTop = activeCell.y + activeCell.height + 4 - element.clientHeight;
      }
    }
  }, [scope, interval, choice, index, geometry.left, geometry.column, viewport, activeCell, stickyAxis]);
  const patternCells = rebound && row ? [index - 2, index - 1, index].flatMap(position => {
    if (!inWindow(position)) return [];
    const cell = geometry.cells[position]?.find(candidate => candidate.row.side === row.side && compareDepth(candidate.row.price, row.price) === 0);
    return cell ? [cell] : [];
  }) : [];
  // The committed target is an overlay of actually reported rows, independent of
  // the browsed sample and of the static heatmap scene. A native print identifies
  // only an enclosing bin, never an exact resting price or quantity.
  const traceCells = useMemo(() => {
    if (!committed) return [] as { position: number; cell: DepthCellGeometry }[];
    const observed: { position: number; cell: DepthCellGeometry }[] = [];
    for (let position = columnWindow.start; position < columnWindow.end; position++) {
      for (const cell of geometry.cells[position] ?? []) {
        if (committed.kind === 'book' && cell.row.side !== committed.side) continue;
        const matches = committed.kind === 'print' && series.step !== null
          ? compareDepth(cell.row.price, committed.price) <= 0
            && compareDepth(committed.price, addExact(cell.row.price, series.step)) < 0
          : compareDepth(cell.row.price, committed.price) === 0;
        if (matches) observed.push({ position, cell });
      }
    }
    return observed;
  }, [committed, geometry.cells, columnWindow.start, columnWindow.end, series.step]);
  const grouped = series.step !== null;
  const withheld = sample ? series.depthFences?.filter(fence => fence.t > sample.book.t && fence.t < cutoff) ?? [] : [];
  const latestWithheld = withheld.at(-1);

  function choose(next: number, level?: DepthRow, priceOnly = false) {
    const target = model.samples[next];
    if (!target) return;
    const bin = depthSelectionBin(selected, linkedBins[next], priceOnly);
    if (!bin && !priceOnly) return;
    const held = validChoice && choice ? choice : row;
    const nextRow = level
      ?? target.rows.find(candidate => held && candidate.side === held.side && compareDepth(candidate.price, held.price) === 0)
      ?? target.rows.find(candidate => held && compareDepth(candidate.price, held.price) === 0)
      ?? (held ? undefined : target.rows[0]);
    setChoice({ scope, interval: depthIntervalKey(bin), sample: target.id,
      side: nextRow?.side ?? held?.side ?? 'bid', price: nextRow?.price ?? held?.price ?? '0' });
    if (!priceOnly && bin) onSelect(bin);
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      if (!sample?.rows.length) return;
      const next = row ? moveDepthSelection(sample.rows.indexOf(row), sample.rows.length, event.key)
        : event.key === 'ArrowUp' ? sample.rows.length - 1 : 0;
      choose(index, sample.rows[next], true);
    } else {
      const next = event.key === 'Home' ? navigable[0] : event.key === 'End' ? navigable.at(-1)
        : event.key === 'ArrowLeft' ? previousIndex : nextIndex;
      if (next !== undefined && next >= 0) choose(next);
    }
  }

  // Selection is a separate overlay: changing the shared interval does not reconstruct thousands of cells.
  const scene = useMemo(() => <>
    {geometry.axis.map(({ price, y }) => <line key={price} x1={geometry.left} x2={geometry.width - 14} y1={y} y2={y} className="lab-depth__grid" />)}
    {model.samples.slice(columnWindow.start, columnWindow.end).map((item, offset) => {
      const position = columnWindow.start + offset;
      const x = geometry.left + position * geometry.column;
      const previous = model.samples[position - 1];
      const fence = previous && previous.book.segment !== item.book.segment;
      const gap = previous ? item.book.t - previous.book.t : null;
      const sampleTime = timeLabel(series, item.book.t);
      return <g key={item.id} data-sample={position}>
        <rect x={x + 3} y={geometry.top - 6} width={geometry.column - 6} height={geometry.bottom - geometry.top + 12} className="lab-depth__sample">
          <title>{`${sampleTime} · observed sample${linkedBins[position] ? '' : ' · outside retained timeline'}`}</title>
        </rect>
        <text x={x + geometry.column / 4} y={geometry.top - 12} textAnchor="middle" className="lab-depth__bid">Bid</text>
        <text x={x + geometry.column * 3 / 4} y={geometry.top - 12} textAnchor="middle" className="lab-depth__ask">Ask</text>
        {previous && <line x1={x} x2={x} y1={geometry.top - 6} y2={geometry.bottom + 7} className={fence ? 'lab-depth__segment' : 'lab-depth__gap'} />}
        {geometry.cells[position]?.map((cell, ordinal) => {
          const { row: level, fraction } = cell;
          const zero = compareDepth(level.size, '0') === 0;
          const evidence = rebounds[position]?.get(level);
          return <rect key={`${level.side}:${level.price}:${ordinal}`} data-row={ordinal}
            x={cell.x} y={cell.y} width={cell.width} height={cell.height}
            className={`lab-depth__cell lab-depth__cell--${level.side}${zero ? ' lab-depth__cell--zero' : ''}${evidence ? ' lab-depth__cell--rebound' : ''}`}
            fillOpacity={zero ? 0 : 0.12 + 0.88 * (contrast ? Math.sqrt(fraction) : fraction)}>
            <title>{`${level.side} · ${grouped ? 'price bin' : 'price'} ${priceLabels.get(level.price)} ${series.quote} · size ${level.size} base units${zero ? ' (measured zero)' : ''} · ${sampleTime}${evidence ? ` · decrease → rebound: ${evidence.sizes.join(' → ')}` : ''}`}</title>
          </rect>;
        })}
        <text x={x + geometry.column / 2} y={geometry.bottom + 24} textAnchor="middle">{sampleTime}</text>
        <text x={x + geometry.column / 2} y={geometry.bottom + 40} textAnchor="middle" className={fence ? 'lab-depth__fence-label' : ''}>{fence ? 'SEGMENT FENCE' : gap !== null ? `gap ${elapsedLabel(gap)}` : 'first observed'}</text>
        {item.omitted > 0 && <text x={x + geometry.column / 2} y={geometry.bottom + 55} textAnchor="middle" className="lab-depth__omission">
          <title>{`${item.omitted} observed rows omitted from this column by the render cap; included in sample totals. Omitted rows are not inferred zero or missing.`}</title>
          {item.omitted} omitted
        </text>}
      </g>;
    })}
  </>, [geometry, grouped, series, model, linkedBins, rebounds, contrast, priceLabels, columnWindow.start, columnWindow.end]);

  return <section ref={lab} className={`lab-depth${labWidth > 0 && depthStackInspection(labWidth, baseGeometry.left) ? ' lab-depth--stacked' : ''}`} aria-label="Depth history">
    <header className="lab-depth__toolbar">
      <div><strong>RESTING DEPTH</strong><span>Absolute price × discrete observed sample</span></div>
      <label><input type="checkbox" checked={contrast} onChange={event => setContrast(event.target.checked)} /> Boost contrast</label>
      <div className="lab-depth__legend" aria-label={`Brightness: positive size up to ${model.maximum} base size units`}>
        <span className="lab-depth__bid">Bid</span><span className="lab-depth__ask">Ask</span>
        {[0.1, 0.3, 0.55, 0.8, 1].map(value => <i key={value} style={{ opacity: contrast ? Math.sqrt(value) : value }} />)}
        <span>{model.maximum} base</span>
      </div>
    </header>
    <div className="lab-depth__coverage">
      <span>{model.samples.length} observed samples{model.omitted ? ` · ${model.omitted} older samples outside display` : ''} · {series.basis === 'utc' ? 'UTC' : 'monotonic'} clock</span>
      <span>Outline = measured zero · blank = unknown · amber = decrease/rebound · equal-width samples, not elapsed duration · no walls interpolated</span>
      {committed && <span className="lab-depth__trace-context">Committed {committed.kind === 'book' ? `${committed.side} ${grouped ? 'bin' : 'price'}` : grouped ? 'exact trade price; outlines show enclosing observed bins' : 'exact trade price'}:
        {' '}<b>{committed.kind === 'book' ? depthPriceLabel(series, committed.price) : committed.price} {series.quote}</b> · dashed outline = committed, solid white = browsed row; blanks remain unknown</span>}
    </div>
    {model.samples.length ? <>
      <div ref={plot} className="lab-depth__plot" tabIndex={0} role="group" aria-label="Depth sample navigation: left and right select samples, up and down select prices, Home and End select first and last sample" onKeyDown={handleKey}
        onScroll={event => setScrollLeft(event.currentTarget.scrollLeft)}>
        <div className="lab-depth__surface" style={{ width: geometry.width, height: geometry.height }}>
        <svg width={geometry.width} height={geometry.height} role="img" aria-label={`Resting bid and ask size by absolute price in ${series.quote}, ${model.samples.length} observed samples${committed ? `; committed ${committed.kind === 'book' ? committed.side : 'trade'} ${grouped && committed.kind === 'book' ? depthPriceLabel(series, committed.price) : committed.price} outlined at ${traceCells.length} visible observed rows` : ''}`}
          onClick={event => {
            if (!(event.target instanceof Element)) return;
            const group = event.target.closest('[data-sample]');
            if (!group) return;
            const position = Number(group.getAttribute('data-sample'));
            const ordinal = event.target.closest('[data-row]')?.getAttribute('data-row');
            const level = ordinal == null ? undefined : model.samples[position]?.rows[Number(ordinal)];
            choose(position, level, !!level && position === index);
          }}>
          {scene}
          {traceCells.map(({ position, cell }) => {
            const label = `${cell.row.side} ${depthPriceLabel(series, cell.row.price)} ${series.quote}`;
            return <g key={`${position}:${cell.row.key}`} className="lab-depth__committed" data-sample={position} data-row={model.samples[position]!.rows.indexOf(cell.row)}>
              <rect x={cell.x} y={cell.y} width={cell.width} height={cell.height} className="lab-depth__committed-outline">
                <title>{`Committed ${committed?.kind === 'print' && grouped ? 'exact trade price within observed ' : ''}${grouped ? 'bin' : 'price'} · ${label} · ${timeLabel(series, model.samples[position]!.book.t)} · observed row only`}</title>
              </rect>
              <text x={cell.x} y={cell.y - 4} className="lab-depth__committed-label">{label}</text>
            </g>;
          })}
          {sample && inWindow(index) && <rect x={geometry.left + index * geometry.column + 3} y={geometry.top - 6} width={geometry.column - 6}
            height={geometry.bottom - geometry.top + 12} className="lab-depth__selection" />}
          {patternCells.map((cell, position) => <rect key={position} x={cell.x} y={cell.y} width={cell.width} height={cell.height} className="lab-depth__pattern-selection">
            <title>{`Selected three-observation pattern · ${cell.row.size} base units`}</title>
          </rect>)}
          {activeCell && inWindow(index) && <rect x={activeCell.x} y={activeCell.y} width={activeCell.width} height={activeCell.height} className="lab-depth__row-selection" />}
        </svg>
        <svg className={`lab-depth__price-axis${stickyAxis ? '' : ' lab-depth__price-axis--scrolling'}`} width={geometry.left} height={geometry.height} role="img" aria-label={`Depth price axis in ${series.quote}`}>
          <text x="8" y="12" className="lab-depth__axis-title">
            <tspan x="8">{grouped ? 'Bin lower edge' : 'Price'}</tspan>
            <tspan x="8" dy="11">({series.quote})</tspan>
          </text>
          {geometry.axis.map(({ price, y }) => <text key={price} x={geometry.left - 8} y={y + 3} textAnchor="end">{price}</text>)}
        </svg>
        </div>
      </div>
      <div className="lab-depth__controls">
        <button type="button" onClick={() => choose(previousIndex)} disabled={previousIndex < 0}>Previous sample</button>
        <label>Observed sample <select aria-label="Observed depth sample" value={index} onChange={event => choose(Number(event.target.value))}>
          {index < 0 && <option value={-1}>No retained prior sample</option>}
          {model.samples.map((item, position) => <option key={item.id} value={position} disabled={!linkedBins[position] && position !== index}>#{position + 1} · {timeLabel(series, item.book.t)}{!linkedBins[position] ? ' · outside timeline' : ''}</option>)}
        </select></label>
        <button type="button" onClick={() => choose(nextIndex)} disabled={nextIndex < 0}>Next sample</button>
        {nextRebound && <button type="button" onClick={() => choose(nextRebound.position, nextRebound.level)} title={`${candidates.length} qualifying price / side observations in this prefix`}>Next rebound</button>}
        {sample && <label>{grouped ? 'Price bin / side' : 'Price / side'} <select aria-label="Depth evidence price" value={row ? sample.rows.indexOf(row) : -1} onChange={event => choose(index, sample.rows[Number(event.target.value)], true)}>
          {!row && <option value={-1}>{missingRow ? `${choice?.side} ${depthPriceLabel(series, choice!.price)} · not observed` : 'No observed rows'}</option>}
          {sample.rows.map((level, position) => <option key={`${level.side}:${level.price}:${position}`} value={position}>{priceLabels.get(level.price)} {series.quote} · {level.side}{rebounds[index]?.has(level) ? ' · decrease/rebound' : ''}</option>)}
        </select></label>}
        {onTrace && <button type="button" disabled={!row || !sample}
          title={row && sample ? `Trace observed ${row.side} ${grouped ? 'price bin' : 'exact price'} ${depthPriceLabel(series, row.price)} ${series.quote} at ${timeLabel(series, sample.book.t)}` : 'Select an observed depth row to trace'}
          onClick={() => { if (row && sample) onTrace({ kind: 'book', t: sample.book.t, price: row.price, side: row.side, ref: sample.book.ref }); }}>
          Trace depth row
        </button>}
      </div>
    </> : <div className="lab-depth__empty">No depth samples observed in this prefix. Executions do not reconstruct resting liquidity.</div>}
    <div className="lab-depth__inspection" role="region" aria-label="Selected depth evidence" aria-live="polite">
      {sample ? <>
        <div className="lab-depth__evidence">
          <span><b>{timeLabel(series, sample.book.t)}</b> · {series.basis === 'utc' ? 'UTC' : 'monotonic'}{reference?.block !== null && reference?.block !== undefined ? ` · block ${reference.block}` : ' · observed boundary'}</span>
          {series.basis === 'mono' ? <>
            <span>Book receipt age <b>{elapsedLabel(cutoff - sample.book.observed)}</b> · at selected interval cutoff</span>
            <span>Sample lag <b>{elapsedLabel(cutoff - sample.book.t)}</b> · at selected interval cutoff</span>
          </> : <span>Snapshot age <b>{elapsedLabel(cutoff - sample.book.t)}</b> · at selected interval cutoff · source UTC, not receipt</span>}
          <span className="lab-depth__warning">Prior observation only; intervening depth unknown.</span>
          {latestWithheld && <span className="lab-depth__warning">Depth withheld · latest {timeLabel(series, latestWithheld.t)} before cutoff. No persistence inferred.</span>}
          {grouped && (sample.book.grid ? <>
            <span>Grid bounds <b>{`[${sample.book.grid.low}, ${sample.book.grid.high}) ${series.quote}`}</b></span>
            <span className={sample.book.grid.bestBid === null || compareDepth(sample.book.grid.bestBid, sample.book.grid.low) < 0 || compareDepth(sample.book.grid.bestBid, sample.book.grid.high) >= 0 ? 'lab-depth__warning' : undefined}>Bid touch {touchLabel(sample.book.grid.bestBid, sample.book.grid)}</span>
            <span className={sample.book.grid.bestAsk === null || compareDepth(sample.book.grid.bestAsk, sample.book.grid.low) < 0 || compareDepth(sample.book.grid.bestAsk, sample.book.grid.high) >= 0 ? 'lab-depth__warning' : undefined}>Ask touch {touchLabel(sample.book.grid.bestAsk, sample.book.grid)}</span>
            {sample.imbalanceReason && <span className="lab-depth__warning">{sample.book.grid.partial ? 'Partial grid · ' : ''}{sample.imbalanceReason}</span>}
          </> : <span className="lab-depth__warning">Grid bounds unavailable · bid touch unknown · ask touch unknown</span>)}
          {committed && <strong className={`lab-depth__browse-context${row && (committed.kind === 'book'
            ? (row.side !== committed.side || compareDepth(row.price, committed.price) !== 0 || sample.book.t !== committed.t || sample.book.ref !== committed.ref)
            : grouped || compareDepth(row.price, committed.price) !== 0) ? ' lab-depth__browse-context--different' : ''}`}>
            {row ? <>Browsing {row.side} {grouped ? 'bin' : 'price'} {depthPriceLabel(series, row.price)} {series.quote}
              {committed.kind === 'print' ? grouped
                ? ` — not pinned exact trade price ${committed.price} ${series.quote}; a native bin does not identify that exact resting price`
                : compareDepth(row.price, committed.price) === 0
                  ? ' — same exact price as committed trade, but this is a separately dated book sample'
                  : ` — not pinned trade price ${committed.price} ${series.quote}`
                : row.side === committed.side && compareDepth(row.price, committed.price) === 0
                  ? sample.book.t === committed.t && sample.book.ref === committed.ref
                    ? ' — committed row in this sample'
                    : ' — same observed row price and side, different sample from committed pin'
                  : ` — not pinned ${committed.side} ${depthPriceLabel(series, committed.price)} ${series.quote}`}
            </> : <>Browsing an unobserved row — not the committed {committed.kind === 'book' ? `${committed.side} ${grouped ? 'bin' : 'price'}` : 'exact trade price'} {committed.kind === 'book' ? depthPriceLabel(series, committed.price) : committed.price} {series.quote}</>}
          </strong>}
          <span>{row ? <>{row.side} {grouped ? 'price bin' : 'price'} <b>{depthPriceLabel(series, row.price)} {series.quote}</b> · resting size <b>{row.size}</b> base units{compareDepth(row.size, '0') === 0 ? ' (measured zero)' : ''}</> : missingRow ? <>{choice?.side} {grouped ? 'price bin' : 'price'} <b>{depthPriceLabel(series, choice!.price)} {series.quote}</b> not observed in this sample; no size inferred. Select a reported row to trace it.</> : 'No rows observed in this sample.'}</span>
        </div>
        <div className="lab-depth__totals">
          <span>{grouped ? 'Grid imbalance' : 'Top-20 imbalance'} <b>{sample.imbalanceReason === null ? formatDepthImbalance(sample.bid, sample.ask) : 'Unavailable'}</b>{!grouped && sample.imbalanceReason ? ` · ${sample.imbalanceReason}` : ''}</span>
          <span>±1 bp imbalance <b>{sample.band.reason === null ? formatDepthImbalance(sample.band.bid, sample.band.ask) : 'Unavailable'}</b>{sample.band.reason ? ` · ${sample.band.reason}` : ''}</span>
          <span>Observed bid <b className="lab-depth__bid">{sample.bid ?? 'unknown'}</b></span>
          <span>Observed ask <b className="lab-depth__ask">{sample.ask ?? 'unknown'}</b></span>
          {sample.omitted > 0 && <span className="lab-depth__omission">{sample.omitted} observed rows omitted from drawing; included in totals.</span>}
        </div>
        <div className="lab-depth__diagnostic">
          {rebound && row ? <><strong>Observed {grouped ? 'same-bin' : 'same-price'} decrease → rebound</strong><span>{rebound.sizes.join(' → ')} base units at {depthPriceLabel(series, row.price)} {series.quote} ({row.side}).</span>
            <span>{rebound.books.map(book => timeLabel(series, book.t)).join(' → ')}</span></>
            : <span>No comparable three-sample decrease → rebound at the selected {grouped ? 'price bin' : 'price'}.</span>}
        </div>
        {committed && <details className="lab-depth__trace-observations">
          <summary>Committed observations in displayed columns ({traceCells.length})</summary>
          {traceCells.length ? <ul>{traceCells.map(({ position, cell }) => <li key={`${position}:${cell.row.key}`}>
            {timeLabel(series, model.samples[position]!.book.t)} · {cell.row.side} {grouped ? 'observed bin' : 'price'} {depthPriceLabel(series, cell.row.price)} {series.quote} · {cell.row.size} base units{compareDepth(cell.row.size, '0') === 0 ? ' (measured zero)' : ''}
          </li>)}</ul> : <span>No matching reported row in displayed columns; no zero inferred.</span>}
        </details>}
        <details className="lab-depth__technical">
          <summary>Technical evidence · exact times and provenance</summary>
          <div>Source {series.source}</div>
          <div>Ages are measured to the exclusive selected cutoff.{series.basis === 'utc' ? ' No receipt clock supplied.' : ''}</div>
          <div>Size: base units · (bid − ask) / (bid + ask), all rows in this admitted sample, not only those drawn. {grouped ? 'Grid-scoped, not full-book or fixed-band depth.' : 'Historical sampled top-20 depth, not full-book or fixed-band depth.'}</div>
          <div>Exact midpoint ±1 bp, inclusive endpoints; independent of the display grid. Not executable liquidity.</div>
          {sample.imbalanceReason && <div>{grouped ? 'Grid imbalance' : 'Top-20 imbalance'} unavailable: {sample.imbalanceReason}</div>}
          {sample.omitted > 0 && <div>{sample.omitted} rows outside display. Omitted rows are not inferred zero or missing.</div>}
          {withheld.length > 0 && <div>Depth withheld after this sample and before cutoff: {withheld.map(fence => `${timeLabel(series, fence.t)} · ${fence.reason}`).join('; ')}. No persistence inferred.</div>}
          <div>Three consecutive observed samples only. Missing rows are unknown, never zero. Not intent, a refill count, or inferred fills.</div>
          <div>Exclusive cutoff {cutoff.toString()} ns · {series.basis === 'mono' ? `book receipt age ${cutoff - sample.book.observed} ns · sample lag ${cutoff - sample.book.t} ns` : `snapshot age ${cutoff - sample.book.t} ns`}</div>
          <div>±1 bp exact sums: bid {sample.band.bid ?? 'unavailable'} · ask {sample.band.ask ?? 'unavailable'} base units{sample.band.low !== undefined ? ` · inclusive [${sample.band.low}, ${sample.band.high}] ${series.quote}` : ''}</div>
          {(rebound?.books ?? [sample.book]).map(book => <div key={`${book.t}:${book.ref}`} className="lab-depth__reference">
            <b>{timeLabel(series, book.t)}</b> · t={book.t.toString()} ns · observed={book.observed.toString()} ns
            <dl>{provenance(book).fields.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
            <div>Exact reference {book.ref}</div><div>Segment {book.segment}</div>
          </div>)}
        </details>
      </> : <span>No retained prior depth sample for this interval. {model.omitted > 0 ? 'Older observations were evicted by the 48-sample display cap; a prior sample may be among them. ' : 'No eligible prior sample is present in this source window. '}This does not establish that depth was never observed. No future sample is substituted and no current value is inferred.</span>}
    </div>
  </section>;
}
