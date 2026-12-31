import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { compareDepth, depthFraction } from '../depth-ladder-model';
import { addExact } from '../history/flow-bins';
import { elapsedLabel, formatResponse, timeLabel } from './model';
import type { Bin, Print, Series, Side } from './model';
import { filterTape, resolveTapePin, summarizeTape, tapeShare } from './tape-model';
import type { TapeGroup, TapeMode, TapePin, TapeRow } from './tape-model';
import { focusTape, revealTape } from './tape-viewport';
import { TapeDetail } from './TapeDetail';
import './tape.css';

type Props = {
  series: Series;
  selected: Bin | null;
  pin: TapePin | null;
  onPin: (pin: TapePin | null) => void;
  band: { low: string; high: string } | null;
  onClearBand: () => void;
  onSeek?: (ns: bigint) => void;
  follow: boolean;
  onFollow: (active: boolean) => void;
  onStep: (direction: -1 | 1) => void;
  focusRequest: number;
  active: boolean;
};

type TapeChoice =
  | { pinned: false; group: TapeGroup | null; index: number }
  | { pinned: true; group: TapeGroup; index: number; via: Print | undefined };

const PAGE_SIZE = 25;

function sideLabel(row: TapeRow): string {
  if (row.print) return row.print.side === 'unknown' ? 'Unknown' : row.print.side === 'buy' ? 'Buy' : 'Sell';
  let buy = false, sell = false, unknown = false;
  for (const print of row.group.prints) {
    if (print.side === 'buy') buy = true;
    else if (print.side === 'sell') sell = true;
    else unknown = true;
  }
  if (unknown && (buy || sell)) return 'Mixed + ?';
  if (buy && sell) return 'Mixed';
  return buy ? 'Buy' : sell ? 'Sell' : 'Unknown';
}

function rowPrice(row: TapeRow): string {
  if (row.print) return row.print.price;
  const levels = row.group.levels;
  const highest = levels[0], lowest = levels[levels.length - 1];
  if (!highest || !lowest) return '—';
  return levels.length === 1 ? highest.price : `${lowest.price}–${highest.price}`;
}

function pinLabel(group: TapeGroup, pin: TapePin, quote: string): string {
  if (pin.ordinal !== undefined) {
    const print = group.prints[pin.ordinal]!; // FlowLab admits the exact source ordinal.
    return `Pinned ${print.side} #${pin.ordinal + 1} at ${print.price} ${quote}`;
  }
  return pin.price !== undefined ? `Pinned price ${pin.price} ${quote}` : 'Pinned timestamp group';
}

export function Tape({ series, selected, pin, onPin, band, onClearBand, onSeek, follow, onFollow, onStep, focusRequest, active }: Props) {
  const [mode, setMode] = useState<TapeMode>('groups');
  const [side, setSide] = useState<Side | 'all'>('all');
  const [minimum, setMinimum] = useState('');
  const [pages, setPages] = useState({ groups: 0, prints: 0 });
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  const root = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sideControl = useRef<HTMLSelectElement>(null);
  const recovery = useRef<'clear' | 'page' | null>(null);
  const lastFocusRequest = useRef<number | null>(null);
  const lastReveal = useRef<string | null>(null);
  const scope = `${series.key}:${series.basis}:${selected?.start}:${selected?.end}`;
  const [pageScope, setPageScope] = useState(scope);
  if (pageScope !== scope) {
    setPageScope(scope);
    setPages({ groups: 0, prints: 0 });
    setFocusIndex(null);
  }

  // FlowLab retains this mounted panel and suppresses hidden forward updates.
  // Invalidation still re-resolves only the currently admitted interval.
  const summary = useMemo(() => selected ? summarizeTape(selected) : null, [selected]);
  const result = useMemo(() => summary ? filterTape(summary, { mode, side, minimum, band }) : null,
    [summary, mode, side, minimum, band]);
  const cellEvidence = useMemo(() => {
    if (!band || !selected) return null;
    let count = 0, volume = '0';
    for (const print of selected.prints) {
      if (compareDepth(print.price, band.low) < 0 || compareDepth(print.price, band.high) >= 0) continue;
      count++;
      volume = addExact(volume, print.size);
    }
    return { count, volume };
  }, [selected, band]);
  const choice = useMemo<TapeChoice>(() => {
    if (!summary || !result) return { group: null, pinned: false, index: -1 };
    const pinned = pin ? summary.groups.find(group => group.t === pin.t) : undefined;
    if (pinned && pin) {
      return { group: pinned, pinned: true, ...resolveTapePin(result.rows, pin, { side, band }) };
    }
    if (follow) {
      const group = summary.groups[0] ?? null;
      return { group, pinned: false, index: result.rows[0]?.group === group ? 0 : -1 };
    }
    let largest: TapeGroup | null = null, index = -1;
    for (let i = 0; i < result.rows.length; i++) {
      const { group } = result.rows[i]!;
      if (group === largest) continue;
      const comparison = largest ? compareDepth(group.volume, largest.volume) : 1;
      if (!largest || comparison > 0 || comparison === 0 && group.t < largest.t) {
        largest = group;
        index = i;
      }
    }
    return { group: largest, pinned: false, index };
  }, [summary, result, pin, side, band, follow]);
  const rowCount = result?.rows.length ?? 0;
  const currentIndex = choice.index;
  const pageCount = Math.max(1, Math.ceil(rowCount / PAGE_SIZE));
  const page = follow ? 0 : Math.min(pages[mode], pageCount - 1);
  const offset = page * PAGE_SIZE;
  const unit = series.base ?? 'base';
  const historical = series.basis === 'utc' && onSeek !== undefined;
  const filtered = minimum.trim() !== '' || side !== 'all' || band !== null;
  const barMaximum = mode === 'groups' ? summary?.largest?.volume : summary?.max;
  const rateReason = !selected?.prints.length ? 'No observed prints'
    : !selected.closed ? 'Partial interval'
      : selected.segment === null ? 'Incomparable observations'
        : 'Unknown-side prints';
  const observed = Boolean(selected?.prints.length);
  const matches = observed && !result?.invalid ? result : null;
  const observedTimes = useMemo(() => {
    if (band) return null;
    const firstPrint = selected?.prints[0];
    if (!firstPrint || !selected) return null;
    let first = firstPrint.t, last = first;
    for (const print of selected.prints) {
      if (print.t < first) first = print.t;
      if (print.t > last) last = print.t;
    }
    return { first, last };
  }, [selected, band]);
  // A fresh result or shifted row index during playback is not navigation.
  const threshold = result?.invalid ? 'invalid' : minimum.trim();
  const revealKey = `${scope}:${mode}:${follow}:${pin?.t ?? ''}:${pin?.price ?? ''}:${pin?.ordinal ?? ''}:${side}:${threshold}:${band?.low ?? ''}:${band?.high ?? ''}`;
  const onPage = currentIndex >= offset && currentIndex < offset + PAGE_SIZE;
  const filterStatus = result?.invalid ? ' · invalid minimum'
    : currentIndex < 0 || (choice.pinned && choice.via) ? ' · outside filter' : '';

  useLayoutEffect(() => {
    if (!active) return;
    const action = recovery.current;
    const navigate = focusIndex !== null || lastFocusRequest.current !== focusRequest;
    const sameContext = lastReveal.current === revealKey;
    if (!navigate && !action && sameContext) return;

    // Refocusing Tape must not undo a deliberate trip away from the pin's page.
    const usePageStart = action === 'page' ? !(choice.pinned && onPage) : !action && sameContext && !onPage;
    const index = focusIndex ?? (usePageStart ? offset : currentIndex);
    const targetPage = Math.floor(index / PAGE_SIZE);
    if (index >= 0 && targetPage !== page) {
      setPages(previous => ({ ...previous, [mode]: targetPage }));
      return;
    }
    recovery.current = null;
    lastFocusRequest.current = focusRequest;
    lastReveal.current = revealKey;
    if (focusIndex !== null) setFocusIndex(null);
    const row = index < 0 ? null : list.current?.querySelector<HTMLButtonElement>(`[data-tape-index="${index}"]`);
    if (action) {
      const control = action === 'clear' ? sideControl.current
        : root.current?.querySelector<HTMLButtonElement>('.tape-pagination button:enabled:focus')
          ?? root.current?.querySelector<HTMLButtonElement>('.tape-pagination button:enabled');
      if (row) revealTape(row, 'recover', control);
      else if (control) focusTape(control);
    } else if (navigate) {
      const target = row ?? root.current;
      if (target) focusTape(target);
    } else if (row) revealTape(row, 'selection');
  }, [active, focusRequest, focusIndex, revealKey, currentIndex, page, mode, choice.pinned, onPage, offset]);

  function inspect(row: TapeRow) {
    onFollow(false);
    onPin(row.print ? { t: row.group.t, price: row.print.price, ordinal: row.ordinal! }
      : pin?.t === row.group.t ? pin : { t: row.group.t });
  }

  function navigate(event: KeyboardEvent<HTMLElement>) {
    const target = event.target as HTMLElement;
    // A held Enter follows focus from a disabled pager to another button.
    if (event.key === 'Enter' && event.repeat && target.closest('button')) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const row = target.closest<HTMLButtonElement>('.lab-tape-row');
    if (target !== root.current && !row) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      onFollow(false);
      onStep(event.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!result?.rows.length) return;
    const current = row ? Number(row.dataset.tapeIndex) : offset - 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rowCount - 1
      : Math.min(rowCount - 1, Math.max(0, current + (event.key === 'ArrowUp' ? -1 : 1)));
    setPages(previous => ({ ...previous, [mode]: Math.floor(next / PAGE_SIZE) }));
    setFocusIndex(next);
    const nextRow = result.rows[next];
    if (nextRow) inspect(nextRow);
  }

  function movePage(next: number) {
    recovery.current = 'page';
    onFollow(false);
    setPages(previous => ({ ...previous, [mode]: next }));
  }

  function clearBand() {
    recovery.current = 'clear';
    onClearBand();
  }

  const tabIndex = onPage ? currentIndex : offset;

  function stopFollowing() {
    if (follow && choice.group) onPin({ t: choice.group.t });
    onFollow(false);
  }

  return <section ref={root} className="lab-tape-panel" aria-label="Execution tape" tabIndex={0} onKeyDown={navigate}
    onFocusCapture={event => {
      if (follow && choice.group && (event.target as HTMLElement).closest('.tape-detail')) stopFollowing();
      if (event.target.matches(':focus-visible')) revealTape(event.target, 'focus');
    }}>
    <div className="lab-tape-toolbar">
      <div className="tape-modes" aria-label="Tape display unit">
        <button type="button" aria-label="Timestamp groups" aria-pressed={mode === 'groups'} onClick={() => setMode('groups')}>Timestamp groups</button>
        <button type="button" aria-label="Individual prints" aria-pressed={mode === 'prints'} onClick={() => setMode('prints')}>Individual prints</button>
      </div>
      <label className="tape-minimum">Min <input aria-label="Minimum tape size" type="text" inputMode="decimal" autoComplete="off" spellCheck={false} value={minimum} aria-invalid={result?.invalid || undefined} onChange={event => setMinimum(event.target.value)} placeholder="0" /><span>{unit} / {mode === 'groups' ? 'group' : 'print'}</span></label>
      <label className="tape-side">Side <select ref={sideControl} aria-label="Tape side" value={side} onChange={event => setSide(event.target.value as Side | 'all')}>
        <option value="all">All sides</option><option value="buy">Buy</option><option value="sell">Sell</option><option value="unknown">Unknown</option>
      </select></label>
      <button type="button" aria-label="Clear tape filters" disabled={!filtered} onClick={() => { setMinimum(''); setSide('all'); clearBand(); }}>Clear filters</button>
      <div className="tape-transport">
        {historical ? <>
          <button type="button" aria-label="Follow tape" aria-pressed={follow} onClick={() => follow ? stopFollowing() : onFollow(true)}>Follow tape</button>
          <button type="button" aria-label="Freeze replay" onClick={() => { stopFollowing(); onSeek?.(series.end - 1n); }}>Freeze replay</button>
        </> : <span className="tape-frozen">{series.basis === 'mono' ? 'Frozen native snapshot' : 'Frozen historical prefix'}</span>}
      </div>
    </div>
    <div className="tape-summary" aria-label="All interval statistics">
      <span className="tape-summary-scope">All interval <small>{unit} · {selected ? selected.closed ? 'closed' : 'partial' : 'no interval'}</small></span>
      <span><small>p50 print</small><strong title={summary?.median ?? 'No observed prints'}>{summary?.median ?? '—'}</strong></span>
      <span><small>p90 print</small><strong title={summary?.p90 ?? 'No observed prints'}>{summary?.p90 ?? '—'}</strong></span>
      <span><small>Max print</small><strong title={summary?.max ?? 'No observed prints'}>{summary?.max ?? '—'}</strong></span>
      <span title={summary?.printsPerSecond === null ? rateReason : 'Observed prints per fixed interval second'}><small>Prints/s</small><strong>{summary?.printsPerSecond ?? 'Withheld'}</strong></span>
      <span title={summary?.buyPerSecond === null ? rateReason : `Known buy ${unit} per fixed interval second`}><small>Buy {unit}/s</small><strong>{summary?.buyPerSecond ?? 'Withheld'}</strong></span>
      <span title={summary?.sellPerSecond === null ? rateReason : `Known sell ${unit} per fixed interval second`}><small>Sell {unit}/s</small><strong>{summary?.sellPerSecond ?? 'Withheld'}</strong></span>
      <span className="tape-response" title="First to last timestamp-group VWAP in this interval; not a sweep or next-interval response"><small>Interval price Δ · bp</small><strong>{selected ? formatResponse(selected, 'response') : 'Unavailable'}</strong></span>
      <details className="tape-method">
        <summary>Method</summary>
        <div className="tape-method-body">
          <p>All statistics use every admitted print in the selected interval, before display filters. p50 and p90 are nearest-rank individual print sizes. Response compares first and last timestamp-group VWAP, not a sweep.</p>
          <p>Rates use the fixed interval duration, only for populated, closed, comparable intervals. Terminating rates are exact; nonterminating rates are truncated to six decimal places with ≈, and positive rates below that precision show &lt;0.000001. Unknown-side prints withhold buy and sell rates, including zero-sized unknown prints. {summary?.buyPerSecond == null && `Current rate limitation: ${rateReason.toLowerCase()}.`}</p>
          <p>{series.basis === 'utc' ? 'Groups share one exact source UTC timestamp.' : 'Groups share one exact native admission frontier; this is not original receipt time.'} Ties do not identify a parent order or establish execution sequence. Side and price-band filters must match the same constituent. Group mode retains the entire matching group and compares its total size with the minimum.</p>
          <p>Observed subset only. No matches does not mean no market executions. ↑ / ↓ and Home / End inspect rows across pages; ← / → change the interval. Selection never seeks replay.</p>
        </div>
      </details>
    </div>
    <div className={`tape-context${band ? ' tape-context-band' : ''}`}>
      {band ? <span className="tape-band">
        <span>Cell band [{band.low}, {band.high}) {series.quote} ·</span>
        <span className="tape-cell-evidence" role="group" aria-label="All prints in cell">
          All in cell: <strong>{cellEvidence?.count ?? '—'}</strong> prints · <strong>{cellEvidence?.volume ?? '—'}</strong> {unit} · unfiltered
        </span>
        <button type="button" aria-label="Clear tape price band" onClick={clearBand}>Clear band</button>
      </span> : <span>{selected ? `Interval ${timeLabel(series, selected.start)}–${timeLabel(series, selected.end)} · ${selected.closed ? 'closed' : 'partial'}` : 'No selected interval'}
        {selected && observedTimes && (observedTimes.first === observedTimes.last
          ? ` · one observed timestamp ${timeLabel(series, observedTimes.first)}`
          : ` · observed print span ${timeLabel(series, observedTimes.first)}–${timeLabel(series, observedTimes.last)} (${elapsedLabel(observedTimes.last - observedTimes.first)})`)}
        {selected && !selected.closed && observedTimes && ` · last print +${elapsedLabel(observedTimes.last - selected.start)} of ${elapsedLabel(selected.end - selected.start)}`}
        {selected && !observedTimes && ' · observed print span unavailable'}</span>}
      <span>{mode === 'groups' ? band ? 'Whole groups with match' : 'Exact timestamp totals' : 'Individual print sizes'} · newest first{side !== 'all' && (mode === 'groups' ? ` · contains ${side}` : ` · ${side} only`)}</span>
      <span className={choice.pinned ? 'tape-pin-status' : 'tape-choice-status'} aria-live="polite" aria-atomic="true">
        {choice.pinned && pin ? <>
          {pinLabel(choice.group, pin, series.quote)}{filterStatus}
          {choice.via && ` · group matches ${choice.via.side} at ${choice.via.price}`}
        </> : choice.group && follow ? `Following newest group · not pinned${filterStatus}`
          : result?.invalid ? 'Invalid minimum' : choice.group ? `${band ? 'Largest match' : filtered ? 'Largest matching group' : 'Largest group in interval'} · not pinned` : 'No matching group'}
      </span>
    </div>
    <div className="lab-tape-body">
      <section className="tape-list-panel" aria-label="Tape observations">
        <div className="tape-visible-share" title={band && mode === 'groups'
          ? 'Whole groups containing a match, including prints outside the cell band, across every tape page; compared with all admitted interval prints'
          : 'Matching observations across every tape page, compared with all admitted interval prints'}>
          <span>{band && mode === 'groups' ? 'Whole groups' : 'Visible'} <strong>{matches?.count ?? '—'}</strong> / {observed ? selected?.prints.length : '—'} prints</span>
          <span><strong>{matches?.volume ?? '—'}</strong> / {observed ? selected?.volume : '—'} {unit} <small>({matches && selected ? tapeShare(matches.volume, selected.volume) : '—'})</small></span>
        </div>
        <div ref={list} className="tape-list-scroll">
          <div className="tape-columns" aria-hidden="true"><span>{series.basis === 'utc' ? 'Time · UTC' : 'Admission · elapsed'}</span><span>Side</span><span>Prints</span><span>Price · {series.quote}</span><span>Size · {unit}</span></div>
          {result?.rows.slice(offset, offset + PAGE_SIZE).map((row, index) => {
            const label = sideLabel(row), price = rowPrice(row), size = row.print?.size ?? row.group.volume;
            const count = row.print ? 1 : row.group.prints.length;
            const absoluteIndex = offset + index;
            const isCurrent = absoluteIndex === currentIndex;
            const fraction = barMaximum ? depthFraction(size, barMaximum) : null;
            return <button type="button" className="lab-tape-row" key={`${row.group.t}:${row.ordinal ?? 'group'}`} data-tape-index={absoluteIndex}
              data-current={isCurrent} data-pinned={isCurrent && choice.pinned} data-side={label === 'Buy' ? 'buy' : label === 'Sell' ? 'sell' : 'mixed'}
              tabIndex={absoluteIndex === tabIndex ? 0 : -1} aria-pressed={isCurrent && choice.pinned}
              aria-label={`Inspect ${row.print ? 'print' : 'group'} ${timeLabel(series, row.group.t)} · ${label} · ${count} ${count === 1 ? 'print' : 'prints'} · ${price} ${series.quote} · ${size} ${unit}${row.ordinal !== null ? ` · constituent ${row.ordinal + 1}` : ''}`}
              onClick={() => inspect(row)}>
              <span className="tape-row-time" title={timeLabel(series, row.group.t)}>{timeLabel(series, row.group.t)}</span>
              <span className="tape-row-side">{label}</span><span className="tape-row-count">{count}</span>
              <span className="tape-row-price" title={price}>{price}</span>
              <span className="tape-row-size"><i aria-hidden="true" style={{ width: `${Math.max(0, Math.min(1, fraction ?? 0)) * 100}%` }} /><span title={size}>{size}</span></span>
            </button>;
          })}
          {!rowCount && <div className="tape-empty" role="status">
            <strong>{result?.invalid ? 'Enter a nonnegative decimal minimum' : selected?.prints.length ? 'No matching observations' : 'No observed prints in this interval'}</strong>
            <p>{result?.invalid ? 'Use a plain decimal such as 0, .5 or 6. Exponents and negative values are not accepted.' : 'Display filters do not change interval totals. Absence here does not establish zero market executions.'}</p>
          </div>}
        </div>
        <div className="tape-pagination">
          {pageCount > 1 && <button type="button" aria-label="Previous tape page" disabled={page === 0} onClick={() => movePage(page - 1)}>← Previous</button>}
          <span>{result?.invalid ? 'Invalid minimum' : `${rowCount ? offset + 1 : 0}–${Math.min(offset + PAGE_SIZE, rowCount)} / ${rowCount} ${mode === 'groups' ? 'groups' : 'prints'}`}</span>
          {pageCount > 1 && <button type="button" aria-label="Next tape page" disabled={page + 1 >= pageCount} onClick={() => movePage(page + 1)}>Next →</button>}
        </div>
      </section>
      {selected && choice.group ? <TapeDetail series={series} bin={selected} group={choice.group} pin={choice.pinned ? pin : null}
        onPin={next => { onFollow(false); onPin(next); }} onSeek={historical ? onSeek : undefined} />
        : <div className="tape-empty tape-evidence-empty"><strong>Timestamp evidence</strong><p>Select an observed group or print to inspect its exact prices and every constituent.</p></div>}
    </div>
  </section>;
}
