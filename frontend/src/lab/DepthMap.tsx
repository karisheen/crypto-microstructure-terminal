import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { compareDepth } from '../depth-ladder-model';
import { timeLabel } from './model';
import type { Depth, PlotProps } from './model';
import { depthGeometry, depthIntervalKey, depthMapModel, depthPriceLabel, depthRebound, depthScope, depthSelectionBin, moveDepthSelection, priorDepthSample } from './depth-model';
import type { DepthRow } from './depth-model';

interface Selection { scope: string; interval: string; sample: string; side: 'bid' | 'ask'; price: string }
const elapsed = (ns: bigint): string => `${(Number(ns / 1_000_000n) / 1000).toFixed(3)}s`;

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

export function DepthMap({ series, bins, selected, onSelect }: PlotProps) {
  const model = useMemo(() => depthMapModel(series), [series]);
  const baseGeometry = useMemo(() => depthGeometry(model), [model]);
  const plot = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  const hasSamples = model.samples.length > 0;
  useEffect(() => {
    const element = plot.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = element.clientWidth, height = element.clientHeight;
      if (width <= 0 || height <= 0) return;
      setViewport(previous => previous?.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasSamples]);
  const geometry = useMemo(() => {
    if (!viewport) return baseGeometry;
    const { left, top } = baseGeometry;
    const count = Math.max(1, model.samples.length);
    // Keep each discrete sample readable; only dense histories need horizontal scrolling.
    const width = Math.max(viewport.width, left + count * 120 + 14);
    const column = (width - left - 14) / count;
    // Dense price ladders retain their own scroll height instead of merging exact levels.
    const span = Math.max((baseGeometry.bottom - top) / 2, viewport.height - top - 65);
    const bottom = top + span;
    const scale = span / (baseGeometry.bottom - top);
    const project = (y: number) => top + (y - top) * scale;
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
    return { left, top, bottom, column, width, height: bottom + 65, axis, cells };
  }, [baseGeometry, model.samples.length, viewport]);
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
  const index = validChoice ? chosen : prior;
  const sample = model.samples[index];
  const visibleSelection = useRef<{ scope: string; interval: string; choice: Selection | null } | null>(null);
  useEffect(() => {
    const element = plot.current;
    if (!element || !viewport) return;
    const previous = visibleSelection.current;
    visibleSelection.current = { scope, interval, choice };
    // Follow navigation and interval handoffs, not new deliveries or inert playback.
    if (previous?.scope === scope && previous.interval === interval && previous.choice === choice) return;
    if (index < 0) return;
    const left = geometry.left + index * geometry.column + 3;
    const right = left + geometry.column - 6;
    if (left < element.scrollLeft || right - left > element.clientWidth) element.scrollLeft = left;
    else if (right > element.scrollLeft + element.clientWidth) element.scrollLeft = right - element.clientWidth;
  }, [scope, interval, choice, index, geometry.left, geometry.column, viewport]);
  const reference = useMemo(() => sample ? provenance(sample.book) : null, [sample]);
  const linkedBins = useMemo(() => model.samples.map(item => bins.find(bin => item.book.t >= bin.start && item.book.t < bin.end
    && item.book.observed < bin.end)), [model, bins]);
  const navigable = useMemo(() => linkedBins.flatMap((bin, position) => bin ? [position] : []), [linkedBins]);
  const previousIndex = navigable.filter(position => position < index).at(-1) ?? -1;
  const nextIndex = navigable.find(position => position > index) ?? -1;
  const row = sample?.rows.find(candidate => validChoice && choice && candidate.side === choice.side && compareDepth(candidate.price, choice.price) === 0)
    ?? sample?.rows.reduce<DepthRow | undefined>((best, candidate) => !best || compareDepth(candidate.size, best.size) > 0 ? candidate : best, undefined);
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
  const patternCells = rebound && row ? [index - 2, index - 1, index].flatMap(position => {
    const cell = geometry.cells[position]?.find(candidate => candidate.row.side === row.side && compareDepth(candidate.row.price, row.price) === 0);
    return cell ? [cell] : [];
  }) : [];
  const grouped = series.step !== null;

  function choose(next: number, level?: DepthRow, priceOnly = false) {
    const target = model.samples[next];
    if (!target) return;
    const bin = depthSelectionBin(selected, linkedBins[next], priceOnly);
    if (!bin && !priceOnly) return;
    const nextRow = level ?? target.rows.find(candidate => row && candidate.side === row.side && compareDepth(candidate.price, row.price) === 0) ?? target.rows[0];
    setChoice({ scope, interval: depthIntervalKey(bin), sample: target.id, side: nextRow?.side ?? 'bid', price: nextRow?.price ?? '0' });
    if (!priceOnly && bin) onSelect(bin);
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      if (!sample || !row) return;
      const next = moveDepthSelection(sample.rows.indexOf(row), sample.rows.length, event.key);
      choose(index, sample.rows[next], true);
    } else {
      const next = event.key === 'Home' ? navigable[0] : event.key === 'End' ? navigable.at(-1)
        : event.key === 'ArrowLeft' ? previousIndex : nextIndex;
      if (next !== undefined && next >= 0) choose(next);
    }
  }

  // Selection is a separate overlay: changing the shared interval does not reconstruct thousands of cells.
  const scene = useMemo(() => <>
    <text x="8" y="12" className="lab-depth__axis-title">{grouped ? 'Bin lower edge' : 'Price'} ({series.quote})</text>
    {geometry.axis.map(({ price, y }) => <g key={price}>
      <line x1={geometry.left} x2={geometry.width - 14} y1={y} y2={y} className="lab-depth__grid" />
      <text x={geometry.left - 8} y={y + 3} textAnchor="end">{price}</text>
    </g>)}
    {model.samples.map((item, position) => {
      const x = geometry.left + position * geometry.column;
      const previous = model.samples[position - 1];
      const fence = previous && previous.book.segment !== item.book.segment;
      const gap = previous ? item.book.t - previous.book.t : null;
      return <g key={item.id} data-sample={position}>
        <rect x={x + 3} y={geometry.top - 6} width={geometry.column - 6} height={geometry.bottom - geometry.top + 12} className="lab-depth__sample">
          <title>{`${timeLabel(series, item.book.t)} · observed sample${linkedBins[position] ? '' : ' · outside retained timeline'}`}</title>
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
            <title>{`${level.side} · ${grouped ? 'price bin' : 'price'} ${depthPriceLabel(series, level.price)} ${series.quote} · size ${level.size} base units${zero ? ' (measured zero)' : ''} · ${timeLabel(series, item.book.t)}${evidence ? ` · decrease → rebound: ${evidence.sizes.join(' → ')}` : ''}`}</title>
          </rect>;
        })}
        <text x={x + geometry.column / 2} y={geometry.bottom + 24} textAnchor="middle">{timeLabel(series, item.book.t)}</text>
        <text x={x + geometry.column / 2} y={geometry.bottom + 40} textAnchor="middle" className={fence ? 'lab-depth__fence-label' : ''}>{fence ? 'SEGMENT FENCE' : gap !== null ? `gap ${elapsed(gap)}` : 'first observed'}</text>
        {item.omitted > 0 && <text x={x + geometry.column / 2} y={geometry.bottom + 55} textAnchor="middle" className="lab-depth__omission">
          <title>{`${item.omitted} observed rows omitted from this column by the render cap; included in sample totals. Omitted rows are not inferred zero or missing.`}</title>
          {item.omitted} omitted
        </text>}
      </g>;
    })}
  </>, [geometry, grouped, series, model, linkedBins, rebounds, contrast]);

  return <section className="lab-depth" aria-label="Depth history">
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
    </div>
    {model.samples.length ? <>
      <div ref={plot} className="lab-depth__plot" tabIndex={0} role="group" aria-label="Depth sample navigation: left and right select samples, up and down select prices, Home and End select first and last sample" onKeyDown={handleKey}>
        <svg width={geometry.width} height={geometry.height} role="img" aria-label={`Resting bid and ask size by absolute price in ${series.quote}, ${model.samples.length} observed samples`}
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
          {sample && <rect x={geometry.left + index * geometry.column + 3} y={geometry.top - 6} width={geometry.column - 6}
            height={geometry.bottom - geometry.top + 12} className="lab-depth__selection" />}
          {patternCells.map((cell, position) => <rect key={position} x={cell.x} y={cell.y} width={cell.width} height={cell.height} className="lab-depth__pattern-selection">
            <title>{`Selected three-observation pattern · ${cell.row.size} base units`}</title>
          </rect>)}
          {activeCell && <rect x={activeCell.x} y={activeCell.y} width={activeCell.width} height={activeCell.height} className="lab-depth__row-selection" />}
        </svg>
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
          {!row && <option value={-1}>No observed rows</option>}
          {sample.rows.map((level, position) => <option key={`${level.side}:${level.price}:${position}`} value={position}>{depthPriceLabel(series, level.price)} {series.quote} · {level.side}{rebounds[index]?.has(level) ? ' · decrease/rebound' : ''}</option>)}
        </select></label>}
      </div>
    </> : <div className="lab-depth__empty">No depth samples observed in this prefix. Executions do not reconstruct resting liquidity.</div>}
    <div className="lab-depth__inspection" role="region" aria-label="Selected depth evidence" aria-live="polite">
      {sample ? <>
        <div className="lab-depth__totals">
          <span>Observed bid <b className="lab-depth__bid">{sample.bid ?? 'unknown'}</b></span>
          <span>Observed ask <b className="lab-depth__ask">{sample.ask ?? 'unknown'}</b></span>
          <span>Normalized imbalance <b>{sample.imbalance === null ? 'unknown' : `${sample.imbalance >= 0 ? '+' : ''}${(sample.imbalance * 100).toFixed(1)}%`}</b></span>
          <span>Size: base units · (bid − ask) / (bid + ask), all rows in this admitted sample, not only those drawn</span>
          {sample.omitted > 0 && <span className="lab-depth__omission">{sample.omitted} observed rows omitted from drawing; included in totals. Omitted rows are not inferred zero or missing.</span>}
        </div>
        <div className="lab-depth__evidence">
          <span><b>{timeLabel(series, sample.book.t)}</b> · {series.basis === 'utc' ? 'UTC' : 'monotonic'}{reference?.block !== null && reference?.block !== undefined ? ` · block ${reference.block}` : ' · observed boundary'}</span>
          <span>{row ? <>{row.side} {grouped ? 'price bin' : 'price'} <b>{depthPriceLabel(series, row.price)} {series.quote}</b> · resting size <b>{row.size}</b> base units{compareDepth(row.size, '0') === 0 ? ' (measured zero)' : ''}</> : 'No rows observed in this sample.'}</span>
          <span>Prior observation only · {elapsed(cutoff - sample.book.t)} before selected cutoff; intervening depth unknown{sample.omitted ? ` · ${sample.omitted} rows outside display` : ''}.</span>
        </div>
        <div className="lab-depth__diagnostic">
          {rebound && row ? <><strong>Observed {grouped ? 'same-bin' : 'same-price'} decrease → rebound</strong><span>{rebound.sizes.join(' → ')} base units at {depthPriceLabel(series, row.price)} {series.quote} ({row.side}).</span>
            <span>{rebound.books.map(book => timeLabel(series, book.t)).join(' → ')}</span></>
            : <span>No comparable three-sample decrease → rebound at the selected {grouped ? 'price bin' : 'price'}.</span>}
          <span>Three consecutive observed samples only. Missing rows are unknown, never zero. Not intent, a refill count, or inferred fills.</span>
        </div>
        <details className="lab-depth__technical">
          <summary>Technical evidence · exact times and provenance</summary>
          <div>Source {series.source}</div>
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
