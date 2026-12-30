import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { compareDepth, depthFraction } from '../depth-ladder-model';
import { timeLabel } from './model';
import type { Bin, Print, Series } from './model';
import { tapeShare } from './tape-model';
import type { TapeGroup, TapePin } from './tape-model';
import './tape-detail.css';

type Props = {
  series: Series;
  bin: Bin;
  group: TapeGroup;
  pin: TapePin | null;
  onPin: (pin: TapePin | null) => void;
  onSeek?: (ns: bigint) => void;
};
type View = 'prices' | 'prints';
const PAGE_SIZE = 25;

function sides(prints: readonly Print[]): string {
  let buy = false, sell = false, unknown = false;
  for (const print of prints) {
    if (print.side === 'buy') buy = true;
    else if (print.side === 'sell') sell = true;
    else unknown = true;
    if (buy && sell && unknown) break;
  }
  if (buy && sell) return unknown ? 'Mixed + unknown' : 'Mixed buy / sell';
  if (buy) return unknown ? 'Buy + unknown' : 'Buy';
  if (sell) return unknown ? 'Sell + unknown' : 'Sell';
  return 'Unknown side';
}

function revealRow(list: HTMLOListElement | null, index: number, through = index) {
  const row = list?.querySelector<HTMLButtonElement>(`[data-detail-index="${index}"]`);
  const region = list?.closest<HTMLElement>('.tape-detail-evidence');
  if (!row || !region) return;
  const bounds = region.getBoundingClientRect(), target = row.getBoundingClientRect();
  const heading = region.querySelector<HTMLElement>('.tape-detail-grid-heading');
  const top = heading ? heading.getBoundingClientRect().bottom : bounds.top;
  const last = through === index ? row : list?.querySelector<HTMLButtonElement>(`[data-detail-index="${through}"]`) ?? row;
  const bottom = Math.min(last.getBoundingClientRect().bottom, target.top + Math.max(0, bounds.bottom - top));
  if (bottom > bounds.bottom) region.scrollTop += bottom - bounds.bottom;
  else if (target.top < top) region.scrollTop -= top - target.top;
}

function Attribution({ print }: { print: Print }) {
  return <details className="tape-detail-attribution">
    <summary>Attribution & clocks</summary>
    <dl>
      <dt>Browser eligibility segment</dt><dd>{print.segment || 'Unavailable'}</dd>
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
  </details>;
}

export function TapeDetail({ series, bin, group, pin, onPin, onSeek }: Props) {
  const [view, setView] = useState<View>('prices');
  const [paging, setPaging] = useState({ scope: '', selection: '', prices: 0, prints: 0 });
  const list = useRef<HTMLOListElement>(null);
  const evidence = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const pendingFocus = useRef<number | null>(null);
  const rowFocused = useRef(false);
  const previous = useRef<{ scope: string; view: View; page: number; selection: string } | null>(null);
  const scope = `${series.key}:${series.basis}:${group.t}`;
  const activePin = pin?.t === group.t ? pin : null;
  const selection = `${activePin?.price ?? ''}:${activePin?.ordinal ?? ''}`;
  const unit = series.base ?? 'base';
  const native = series.basis === 'mono';
  const metrics = useMemo(() => {
    let maxVolume = '0', maxCount = 0, volumeLeaders = 0, countLeaders = 0;
    const levels = group.levels.map(level => {
      const volumeOrder = compareDepth(level.volume, maxVolume);
      if (volumeOrder > 0) {
        maxVolume = level.volume;
        volumeLeaders = 1;
      } else if (volumeOrder === 0) volumeLeaders++;
      if (level.prints.length > maxCount) {
        maxCount = level.prints.length;
        countLeaders = 1;
      } else if (level.prints.length === maxCount) countLeaders++;
      return { level, side: sides(level.prints) };
    });
    return { levels, maxVolume, maxCount, volumeLeaders, countLeaders, side: sides(group.prints) };
  }, [group]);
  const pinnedPrice = activePin?.price;
  const pinnedLevel = pinnedPrice === undefined ? -1
    : group.levels.findIndex(level => compareDepth(level.price, pinnedPrice) === 0);
  const pinnedPrint = useMemo(() => activePin?.ordinal ?? (pinnedPrice === undefined ? -1
    : group.prints.findIndex(print => compareDepth(print.price, pinnedPrice) === 0)),
  [activePin?.ordinal, pinnedPrice, group.prints]);
  const matchingPageState = paging.scope === scope && paging.selection === selection;
  const pricePage = matchingPageState ? paging.prices : Math.floor(Math.max(0, pinnedLevel) / PAGE_SIZE);
  const printPage = matchingPageState ? paging.prints : Math.floor(Math.max(0, pinnedPrint) / PAGE_SIZE);
  const total = view === 'prices' ? group.levels.length : group.prints.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(view === 'prices' ? pricePage : printPage, pages - 1);
  const offset = page * PAGE_SIZE;

  function changePage(next: number) {
    pendingFocus.current = null;
    setPaging({ scope, selection, prices: view === 'prices' ? next : pricePage, prints: view === 'prints' ? next : printPage });
  }

  function changeView(next: View) {
    if (next === view) return;
    pendingFocus.current = null;
    setPaging({
      scope, selection,
      prices: next === 'prices' ? Math.floor(Math.max(0, pinnedLevel) / PAGE_SIZE) : pricePage,
      prints: next === 'prints' ? Math.floor(Math.max(0, pinnedPrint) / PAGE_SIZE) : printPage,
    });
    setView(next);
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    if (event.key === 'ArrowDown') next = Math.min(total - 1, index + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, index - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = total - 1;
    else return;
    event.preventDefault();
    event.stopPropagation();
    const nextPage = Math.floor(next / PAGE_SIZE);
    if (nextPage !== page) {
      changePage(nextPage);
      pendingFocus.current = next;
    } else list.current?.querySelector<HTMLButtonElement>(`[data-detail-index="${next}"]`)?.focus({ preventScroll: true });
    if (nextPage === page) revealRow(list.current, next);
  }

  useLayoutEffect(() => {
    const prior = previous.current;
    if (prior && (prior.scope !== scope || prior.view !== view || prior.page !== page)) {
      evidence.current?.scrollTo({ top: 0, left: 0 });
      if (prior.scope !== scope) {
        pendingFocus.current = null;
        if (rowFocused.current) heading.current?.focus({ preventScroll: true });
        rowFocused.current = false;
      }
    }
    previous.current = { scope, view, page, selection };
    if (pendingFocus.current !== null) {
      const index = pendingFocus.current;
      pendingFocus.current = null;
      list.current?.querySelector<HTMLButtonElement>(`[data-detail-index="${index}"]`)?.focus({ preventScroll: true });
      revealRow(list.current, index);
    } else if (prior && (prior.view !== view || prior.selection !== selection)) {
      const index = view === 'prices' ? pinnedLevel : pinnedPrint;
      if (index >= 0) {
        let through = index;
        if (view === 'prints' && activePin?.ordinal === undefined && pinnedPrice !== undefined) {
          const end = Math.min(group.prints.length, (page + 1) * PAGE_SIZE);
          while (through + 1 < end) {
            const next = group.prints[through + 1];
            if (!next || compareDepth(next.price, pinnedPrice) !== 0) break;
            through++;
          }
        }
        revealRow(list.current, index, through);
      }
    }
  }, [page, view, scope, selection, pinnedLevel, pinnedPrint, pinnedPrice, activePin?.ordinal, group.prints]);

  return <section className="tape-detail" aria-label="Timestamp evidence">
    <header className="tape-detail-header">
      <div className="tape-detail-heading">
        <h3 ref={heading} tabIndex={-1}>{timeLabel(series, group.t)}</h3>
        <span className="tape-detail-pin-status" data-pinned={activePin !== null}>
          {activePin ? activePin.ordinal !== undefined ? `Pinned record #${activePin.ordinal + 1}` : activePin.price !== undefined ? `Pinned ${activePin.price}` : 'Pinned group' : 'Preview · not pinned'}
        </span>
        {onSeek && <button type="button" className="tape-detail-jump" onClick={() => { onPin(activePin ?? { t: group.t }); onSeek(group.t); }}>Jump to group</button>}
      </div>
      <div className="tape-detail-totals"><span>Executed group</span><strong>{group.volume} <small>{unit}</small></strong><span>{group.prints.length} prints</span><span>{metrics.side}</span></div>
      <div className="tape-detail-facts"><span>Max print <b>{group.max}</b> {unit}</span><span><b>{tapeShare(group.volume, bin.volume)}</b> of interval size · {native ? 'Admission frontier' : 'Source UTC'}</span></div>
    </header>

    <div className="tape-detail-switch" role="group" aria-label="Timestamp evidence view">
      <button type="button" aria-label="Exact prices" aria-pressed={view === 'prices'} onClick={() => changeView('prices')}>Exact prices <span>{group.levels.length} distinct</span></button>
      <button type="button" aria-label="All group prints" aria-pressed={view === 'prints'} onClick={() => changeView('prints')}>All group prints <span>{group.prints.length}</span></button>
    </div>

    <div className="tape-detail-evidence" ref={evidence}>
    {view === 'prices' ? <>
      <div className="tape-detail-grid-heading tape-detail-price-grid" aria-hidden="true"><span>Price · {series.quote}</span><span>Side</span><span>Executed · {unit}</span><span>Prints</span></div>
      <ol className="tape-detail-list" aria-label="Exact group prices" ref={list}>
        {metrics.levels.slice(offset, offset + PAGE_SIZE).map(({ level, side }, index) => {
          const selected = pinnedLevel === offset + index;
          const volumeWidth = depthFraction(level.volume, metrics.maxVolume) ?? 0;
          const countWidth = metrics.maxCount ? level.prints.length / metrics.maxCount : 0;
          const volumePeak = compareDepth(level.volume, metrics.maxVolume) === 0;
          const countPeak = level.prints.length === metrics.maxCount;
          return <li key={`${scope}:${level.price}`}>
            <button type="button" className="tape-detail-price-grid" data-detail-index={offset + index} aria-pressed={selected}
              aria-label={`Pin price ${level.price}, ${level.volume} ${unit}, ${level.prints.length} prints, ${side}${volumePeak ? `, most executed volume${metrics.volumeLeaders > 1 ? ' (tie)' : ''}` : ''}${countPeak ? `, most prints${metrics.countLeaders > 1 ? ' (tie)' : ''}` : ''}`}
              onClick={() => onPin({ t: group.t, price: level.price })} onKeyDown={event => navigate(event, offset + index)}
              onFocus={() => { rowFocused.current = true; }} onBlur={event => { if (event.relatedTarget) rowFocused.current = false; }}>
              <span className="tape-detail-price"><span className="tape-detail-pin-mark" aria-hidden="true">{selected ? '◆' : ''}</span>{level.price}</span>
              <span className="tape-detail-side" data-side={side}>{side}</span>
              <span className="tape-detail-channel tape-detail-volume" data-peak={volumePeak}><i aria-hidden="true" style={{ width: `${volumeWidth * 100}%`, minWidth: compareDepth(level.volume, '0') > 0 ? 1 : 0 }} /><span>{volumePeak ? '▲ ' : ''}{level.volume}</span></span>
              <span className="tape-detail-channel tape-detail-count" data-peak={countPeak}><i aria-hidden="true" style={{ width: `${countWidth * 100}%` }} /><span>{countPeak ? '▲ ' : ''}{level.prints.length}</span></span>
            </button>
          </li>;
        })}
      </ol>
    </> : <>
      <div className="tape-detail-grid-heading tape-detail-print-grid" aria-hidden="true"><span>Record</span><span>Side</span><span>Original price · {series.quote}</span><span>Original size · {unit}</span></div>
      <ol className="tape-detail-list" aria-label="All timestamp constituents" start={offset + 1} ref={list}>
        {group.prints.slice(offset, offset + PAGE_SIZE).map((print, index) => {
          const ordinal = offset + index;
          const selected = activePin?.ordinal === ordinal;
          const atPrice = activePin?.price !== undefined && compareDepth(activePin.price, print.price) === 0;
          return <li key={`${scope}:${ordinal}`} data-pinned-price={atPrice}>
            <button type="button" className="tape-detail-print-grid" data-detail-index={ordinal} aria-pressed={selected}
              aria-label={`Select constituent ${ordinal + 1}, ${print.side}, price ${print.price} ${series.quote}, size ${print.size} ${unit}`}
              onClick={() => onPin({ t: group.t, price: print.price, ordinal })} onKeyDown={event => navigate(event, ordinal)}
              onFocus={() => { rowFocused.current = true; }} onBlur={event => { if (event.relatedTarget) rowFocused.current = false; }}>
              <span>{selected ? '◆ ' : atPrice ? '· ' : ''}#{ordinal + 1}</span><span className="tape-detail-side" data-side={print.side}>{print.side}</span><span>{print.price}</span><span>{print.size}</span>
            </button>
            {native && <div className="tape-detail-native-evidence">
              <dl className="tape-detail-clocks">
                <div><dt>Original Receipt (monotonic ns)</dt><dd>{print.asof?.receive_mono_ns ?? 'Unavailable'}</dd></div>
                <div><dt>Admission Frontier (monotonic ns)</dt><dd>{print.t.toString()}</dd></div>
              </dl>
              <Attribution print={print} />
            </div>}
          </li>;
        })}
      </ol>
    </>}
    <details className="tape-detail-method">
      <summary>Exact evidence & method</summary>
      <dl>
        <dt>{native ? 'Admission frontier · monotonic ns' : 'Source time · UTC epoch ns'}</dt><dd>{group.t.toString()}</dd>
        <dt>All interval size · {unit}</dt><dd>{bin.volume}</dd>
        <dt>Group buy / sell / unknown · {unit}</dt><dd>{group.buy} / {group.sell} / {group.unknown}</dd>
        <dt>Source</dt><dd>{series.source} · observed subset</dd>
      </dl>
      <p>Executed-volume bars compare exact-price volume with the largest level in this group. Print-count bars independently compare counts with the most-print level. ▲ marks every tied or sole maximum. Numbers are exact; bar lengths are visual ratios.</p>
      <p>Prices descend; record numbers preserve source enumeration, not venue sequence. Equal-looking records remain distinct. Side labels use print presence, including zero-sized unknown prints. Display filters do not remove constituents from this evidence.</p>
      {native && <p>Original receipt is retained asof evidence, not source event time. Admission frontier controls grouping. Grid continuity is not the original event segment or browser eligibility key and does not restore withheld flow.</p>}
    </details>
    </div>

    {pages > 1 && <nav className="tape-detail-pagination" aria-label={view === 'prices' ? 'Price pages' : 'Constituent pages'}>
      <button type="button" aria-label={view === 'prices' ? 'Previous price page' : 'Previous constituent page'} disabled={page === 0} onClick={() => changePage(page - 1)}>Previous</button>
      <span>{offset + 1}–{Math.min(offset + PAGE_SIZE, total)} / {total}</span>
      <button type="button" aria-label={view === 'prices' ? 'Next price page' : 'Next constituent page'} disabled={page + 1 === pages} onClick={() => changePage(page + 1)}>Next</button>
    </nav>}

    <p className="tape-detail-caution">{native ? 'Frontier ties: original receipts may differ; no order implied.' : 'Timestamp ties: execution order unknown.'} No parent-order identity.</p>
  </section>;
}
