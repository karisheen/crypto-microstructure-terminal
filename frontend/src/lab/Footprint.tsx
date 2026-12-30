import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { compareDepth } from '../depth-ladder-model';
import { timeLabel } from './model';
import type { Bin, PlotProps, Print } from './model';
import type { TapePin } from './tape-model';
import { buildFootprint, footprintFraction, formatFootprintQty } from './footprint-model';
import type { FootprintCell } from './footprint-model';
import './footprint.css';

type Inspection = {
  time: bigint; end: bigint; price: string; anchor: Print | null;
  selection: bigint | null; selectionEnd: bigint | null;
  profile: boolean; held: boolean; pin: TapePin | null;
};
type FootprintProps = PlotProps & { pin?: TapePin | null; onTape?: (bin: Bin, band: { low: string; high: string }) => void; active?: boolean };

function containsPrice(row: { low: string; high: string }, price: string): boolean {
  return compareDepth(price, row.low) >= 0 && compareDepth(price, row.high) < 0;
}

function samePrint(left: Print, right: Print): boolean {
  return left.t === right.t && compareDepth(left.price, right.price) === 0
    && compareDepth(left.size, right.size) === 0 && left.side === right.side
    && left.segment === right.segment && left.gridSegment === right.gridSegment
    && left.asof?.session_id === right.asof?.session_id && left.asof?.clock_id === right.asof?.clock_id
    && left.asof?.ingest_ordinal === right.asof?.ingest_ordinal
    && left.asof?.event_index === right.asof?.event_index
    && left.asof?.receive_mono_ns === right.asof?.receive_mono_ns;
}

function exactValues(cell: FootprintCell): string {
  return `sell ${cell.knownCount ? cell.sell : 'unavailable'}; buy ${cell.knownCount ? cell.buy : 'unavailable'}; unknown ${cell.count ? cell.unknown : 'unavailable'}; total ${cell.count ? cell.volume : 'unavailable'}; known-side delta ${cell.knownCount ? cell.delta : 'unavailable'}; ${cell.count} observed prints`;
}

export function Footprint({ series, bins, selected, onSelect, pin = null, onTape, active = true }: FootprintProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const table = useRef<HTMLTableElement>(null);
  const [size, setSize] = useState({ width: 980, height: 310 });
  const [mode, setMode] = useState<'sides' | 'delta'>('sides');
  const [group, setGroup] = useState(0);
  const [zoom, setZoom] = useState(24);
  const [profileScope, setProfileScope] = useState<'selected' | 'window'>('window');
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const rowTarget = Math.max(2, Math.floor((size.height - 84) / (zoom + 1)));
  const grid = useMemo(() => buildFootprint(series, bins, { rows: rowTarget, group: group || undefined }), [series, bins, rowTarget, group]);
  const selectedIndex = grid.columns.findIndex(column => column.bin.start === selected?.start);
  const chosenIndex = selectedIndex >= 0 ? selectedIndex : Math.max(0, grid.columns.length - 1);
  const chosen = grid.columns[chosenIndex];
  const pinnedColumn = useMemo(() => pin ? grid.columns.findIndex(item =>
    pin.t >= item.bin.start && pin.t < item.bin.end
    && item.bin.prints.some(print => print.t === pin.t && (pin.price === undefined || compareDepth(print.price, pin.price) === 0))) : -1,
  [grid, pin]);
  const pinnedRow = useMemo(() => {
    const price = pin?.price;
    return pinnedColumn >= 0 && price !== undefined ? grid.rows.findIndex(item => containsPrice(item, price)) : -1;
  }, [grid, pin, pinnedColumn]);
  const pinTime = pin?.t;
  const sameSelection = inspection?.selection === (selected?.start ?? null)
    && inspection?.selectionEnd === (selected?.end ?? null);
  const anchorIndex = inspection?.anchor ? grid.columns.findIndex(column =>
    column.bin.prints.some(print => samePrint(print, inspection.anchor!))) : -1;
  const coordinateIndex = inspection ? grid.columns.findIndex(column =>
    column.bin.start === inspection.time && column.bin.end === inspection.end) : -1;
  const inspectionIndex = inspection?.anchor ? anchorIndex : coordinateIndex;
  const inspectedRow = inspection && inspectionIndex >= 0
    ? grid.rows.findIndex(row => containsPrice(row, inspection.price)) : -1;
  const validInspection = Boolean(inspection && inspectedRow >= 0 && inspectionIndex >= 0
    && inspection.pin?.t === pin?.t && inspection.pin?.price === pin?.price && inspection.pin?.ordinal === pin?.ordinal
    && (inspection.anchor && !inspection.profile
      ? !inspection.held || (selected !== null && inspection.anchor.t >= selected.start && inspection.anchor.t < selected.end
        && grid.columns[inspectionIndex]?.bin.start === selected.start)
      : sameSelection));
  // A lost print cannot turn into another row's POC or reappear when replay advances.
  // Render-phase invalidation also runs when the footprint is mounted but hidden.
  if (inspection && !validInspection) setInspection(null);
  const columnIndex = validInspection ? inspectionIndex : pinnedColumn >= 0 ? pinnedColumn : chosenIndex;
  const column = grid.columns[columnIndex];
  const rowIndex = validInspection ? inspectedRow : pinnedRow >= 0 ? pinnedRow : column?.pocRows[0] ?? 0;
  const row = grid.rows[rowIndex];
  const inspectingWindowProfile = validInspection && inspection?.profile && profileScope === 'window';
  const inspected = inspectingWindowProfile ? row?.profile : column?.cells[rowIndex];
  const heldInspection = validInspection && inspection?.held;
  const requestedStart = (inspectingWindowProfile ? grid.columns[0]?.bin.start : column?.bin.start) ?? series.start;
  const requestedEnd = (inspectingWindowProfile ? grid.columns[grid.columns.length - 1]?.bin.end : column?.bin.end) ?? series.end;
  const sourceStart = series.observedStart !== undefined && series.observedStart > series.start ? series.observedStart : series.start;
  const observedStart = requestedStart > sourceStart ? requestedStart : sourceStart;
  const observedEnd = requestedEnd < series.end ? requestedEnd : series.end;
  const profilePoc = profileScope === 'window' ? grid.pocRows : chosen?.pocRows ?? [];
  const profileMaximum = profileScope === 'window' ? grid.profileMaximum : chosen?.maximum ?? '0';
  const profileWidth = size.width < 600 ? 140 : size.width < 1100 ? 160 : 196;
  const pinnedProfileWidth = size.width < 480 ? 0 : profileWidth;
  const priceWidth = Math.max(96, Math.min(168, 22 + grid.rows.reduce((longest, item) => Math.max(longest, item.low.length), 0) * 7));
  const minimumColumn = mode === 'sides' ? 132 : 100;
  const availableWidth = Math.max(minimumColumn, size.width - priceWidth - pinnedProfileWidth);
  const visibleColumns = Math.max(1, Math.min(grid.columns.length || 1, Math.floor(availableWidth / minimumColumn)));
  const columnWidth = Math.max(minimumColumn, Math.floor(availableWidth / visibleColumns));
  const rowHeight = Math.max(zoom, Math.floor((size.height - 84) / Math.max(1, grid.rows.length)) - 1);
  const tableWidth = priceWidth + profileWidth + grid.columns.length * columnWidth;
  const style = {
    '--fp-price-width': `${priceWidth}px`, '--fp-profile-width': `${profileWidth}px`,
    '--fp-column-width': `${columnWidth}px`, '--fp-row-height': `${rowHeight}px`,
    width: `${tableWidth}px`,
  } as CSSProperties;

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      const next = { width: element.clientWidth, height: element.clientHeight };
      setSize(previous => previous.width === next.width && previous.height === next.height ? previous : next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (pinTime !== undefined) setInspection(null);
  }, [pinTime]);

  useEffect(() => {
    const element = viewport.current;
    if (!active || !element || chosenIndex < 0) return;
    const visibleWidth = element.clientWidth - priceWidth - pinnedProfileWidth;
    element.scrollLeft = Math.max(0, (chosenIndex + 0.5) * columnWidth - visibleWidth / 2);
  }, [active, chosenIndex, columnWidth, priceWidth, pinnedProfileWidth]);

  useEffect(() => {
    const element = viewport.current;
    const cell = table.current?.querySelector<HTMLButtonElement>(`[data-fp-cell="${pinnedRow}:${pinnedColumn}"]`);
    if (!active || !element || !cell || element.clientHeight === 0) return;
    const bounds = element.getBoundingClientRect(), target = cell.getBoundingClientRect();
    const top = bounds.top + 40, bottom = bounds.top + element.clientHeight - 40;
    if (target.top < top) element.scrollTop -= top - target.top;
    else if (target.bottom > bottom) element.scrollTop += target.bottom - bottom;
    const left = bounds.left + priceWidth, right = bounds.left + element.clientWidth - pinnedProfileWidth;
    if (target.left < left) element.scrollLeft -= left - target.left;
    else if (target.right > right) element.scrollLeft += target.right - right;
  }, [active, pinnedColumn, pinnedRow, pin?.t, pin?.price, rowHeight, columnWidth, priceWidth, pinnedProfileWidth, size.width, size.height]);

  function inspectCell(columnNumber: number, rowNumber: number, select: boolean, profile = false, focus = false) {
    if (!select && heldInspection) return;
    const nextColumn = grid.columns[columnNumber], nextRow = grid.rows[rowNumber];
    if (!nextColumn || !nextRow) return;
    const selection = select ? nextColumn.bin.start : selected?.start ?? null;
    const selectionEnd = select ? nextColumn.bin.end : selected?.end ?? null;
    const nextPin = select && selected?.start !== nextColumn.bin.start ? null : pin;
    const held = Boolean(onTape) && (select || focus);
    // A selected profile belongs to one time cell even if the same band
    // traded earlier. Only a window profile may anchor across columns.
    let anchor: Print | null = null;
    if (profile && profileScope === 'window') {
      if (nextRow.profile.count) {
        for (const item of grid.columns) {
          anchor = item.bin.prints.find(print => containsPrice(nextRow, print.price)) ?? null;
          if (anchor) break;
        }
      }
    } else {
      anchor = nextColumn.bin.prints.find(print => containsPrice(nextRow, print.price)) ?? null;
    }
    setInspection(previous => {
      if (previous?.time === nextColumn.bin.start && previous.end === nextColumn.bin.end
        && containsPrice(nextRow, previous.price) && previous.selection === selection
        && previous.selectionEnd === selectionEnd && previous.profile === profile && previous.held === held
        && previous.pin?.t === nextPin?.t && previous.pin?.price === nextPin?.price
        && previous.pin?.ordinal === nextPin?.ordinal
        && (anchor === null ? previous.anchor === null : previous.anchor !== null && samePrint(previous.anchor, anchor))) return previous;
      // A populated inspection follows an admitted print, never a row pixel or a substitute POC.
      return { time: nextColumn.bin.start, end: nextColumn.bin.end, price: anchor?.price ?? nextRow.low,
        anchor, selection, selectionEnd, profile, held, pin: nextPin };
    });
    if (select && selected?.start !== nextColumn.bin.start) onSelect(nextColumn.bin);
  }

  function openCellTape(columnNumber: number, rowNumber: number) {
    const targetColumn = grid.columns[columnNumber], targetRow = grid.rows[rowNumber];
    if (onTape && targetColumn?.cells[rowNumber]?.count && targetRow) {
      onTape(targetColumn.bin, { low: targetRow.low, high: targetRow.high });
    }
  }

  function moveCell(event: KeyboardEvent<HTMLButtonElement>, currentColumn: number, currentRow: number) {
    if (event.key.toLowerCase() === 't' && !event.ctrlKey && !event.metaKey && !event.altKey
      && onTape && grid.columns[currentColumn]?.cells[currentRow]?.count) {
      event.preventDefault();
      event.stopPropagation();
      openCellTape(currentColumn, currentRow);
      return;
    }
    let nextColumn = currentColumn, nextRow = currentRow;
    switch (event.key) {
      case 'ArrowLeft': nextColumn--; break;
      case 'ArrowRight': nextColumn++; break;
      case 'ArrowUp': nextRow--; break;
      case 'ArrowDown': nextRow++; break;
      case 'Home': if (event.ctrlKey || event.metaKey) nextColumn = 0; else nextRow = 0; break;
      case 'End': if (event.ctrlKey || event.metaKey) nextColumn = grid.columns.length - 1; else nextRow = grid.rows.length - 1; break;
      case 'PageUp': nextRow -= rowTarget; break;
      case 'PageDown': nextRow += rowTarget; break;
      default: return;
    }
    event.preventDefault();
    nextColumn = Math.max(0, Math.min(grid.columns.length - 1, nextColumn));
    nextRow = Math.max(0, Math.min(grid.rows.length - 1, nextRow));
    table.current?.querySelector<HTMLButtonElement>(`[data-fp-cell="${nextRow}:${nextColumn}"]`)?.focus();
  }

  function moveProfile(event: KeyboardEvent<HTMLButtonElement>, currentRow: number) {
    let nextRow: number;
    switch (event.key) {
      case 'ArrowUp': nextRow = currentRow - 1; break;
      case 'ArrowDown': nextRow = currentRow + 1; break;
      case 'Home': nextRow = 0; break;
      case 'End': nextRow = grid.rows.length - 1; break;
      default: return;
    }
    event.preventDefault();
    nextRow = Math.max(0, Math.min(grid.rows.length - 1, nextRow));
    table.current?.querySelector<HTMLButtonElement>(`[data-fp-profile="${nextRow}"]`)?.focus();
  }

  function scrollHistory(direction: -1 | 1) {
    viewport.current?.scrollBy({ left: direction * visibleColumns * columnWidth, behavior: 'auto' });
  }

  return <section className="fp-panel" aria-label="Executed footprint">
    <div className="fp-toolbar">
      <div className="fp-controls" role="group" aria-label="Footprint values">
        <button type="button" aria-pressed={mode === 'sides'} onClick={() => setMode('sides')}>Sell × buy</button>
        <button type="button" aria-pressed={mode === 'delta'} onClick={() => setMode('delta')}>Delta</button>
      </div>
      <label>Rows <select aria-label="Footprint price grouping" value={group} onChange={event => setGroup(Number(event.target.value))}>
        <option value={0}>Auto fit</option>
        {[1, 2, 5, 10, 25, 100].map(value => <option key={value} value={value}>{value}× unit</option>)}
      </select></label>
      <label>Zoom <select aria-label="Footprint row zoom" value={zoom} onChange={event => setZoom(Number(event.target.value))}>
        <option value={20}>Compact</option><option value={24}>Normal</option><option value={32}>Large</option>
      </select></label>
      <span className="fp-step" title={`Price rows [low, high), step ${grid.step}; ${grid.multiplier} × ${grid.tick}${series.step === null ? ' decimal precision unit (tick unavailable)' : ' source display unit (not an exchange tick)'}`}>
        Step {grid.step}{grid.coarsened ? ' · bounded' : ''}
      </span>
      <div className="fp-history" role="group" aria-label="Footprint history navigation">
        <button type="button" aria-label="Earliest footprint history" title="Earliest displayed interval" onClick={() => { if (viewport.current) viewport.current.scrollLeft = 0; }}>First</button>
        <button type="button" aria-label="Earlier footprint history" onClick={() => scrollHistory(-1)}>←</button>
        <button type="button" aria-label="Later footprint history" onClick={() => scrollHistory(1)}>→</button>
        <button type="button" aria-label="Latest footprint history" title="Latest observed interval" onClick={() => { if (viewport.current) viewport.current.scrollLeft = viewport.current.scrollWidth; }}>Last</button>
      </div>
    </div>
    <div className="fp-key">
      <span><i className="fp-sell-key" />Sell <i className="fp-buy-key" />Buy <i className="fp-unknown-key" />Unknown</span>
      <span className="fp-poc-key">POC <b>═</b> tied POC</span>
      <span title="Compact quantities are rounded; hover or focus for exact values. A dash means unavailable, not zero.">Base size · price {series.quote} · {series.basis === 'utc' ? 'UTC' : 'elapsed time'} · ≈ compact</span>
      <label>Profile <select aria-label="Footprint profile scope" value={profileScope} onChange={event => {
        setProfileScope(event.target.value as 'selected' | 'window');
        if (inspection?.profile) setInspection(null);
      }}>
        <option value="selected">Selected interval</option><option value="window">Displayed window</option>
      </select></label>
    </div>
    <div className="fp-viewport" ref={viewport} tabIndex={0} style={{ scrollPadding: `40px ${pinnedProfileWidth}px 40px ${priceWidth}px` }} aria-label="Scrollable footprint history; arrow keys on a cell inspect time and price">
      {grid.rows.length ? <table className="fp-table" ref={table} style={style} aria-label="Executed size by time and price">
        <colgroup><col style={{ width: priceWidth }} />{grid.columns.map(item => <col key={item.bin.start.toString()} style={{ width: columnWidth }} />)}<col style={{ width: profileWidth }} /></colgroup>
        <thead><tr>
          <th className="fp-price fp-corner" scope="col"><span>PRICE</span><small>[low, high)</small></th>
          {grid.columns.map(item => <th key={item.bin.start.toString()} className={`fp-time${item.bin.start === chosen?.bin.start ? ' fp-selected' : ''}${item.bin.closed ? '' : ' fp-open'}`} scope="col">
            <button type="button" onClick={() => onSelect(item.bin)} aria-pressed={item.bin.start === chosen?.bin.start} title={`[${item.bin.start}, ${item.bin.end}) ns · ${item.bin.closed ? 'closed interval' : 'partial interval'} · ${item.bin.prints.length} observed prints`}>
              <span>{timeLabel(series, item.bin.start)}</span><small>{item.bin.closed ? 'CLOSED' : 'PARTIAL'}{item.bin.prints.length ? '' : ' · NO PRINTS'}</small>
            </button>
          </th>)}
          <th className="fp-profile fp-corner" scope="col"><span>VOLUME PROFILE</span><small>{profileScope === 'window' ? `${grid.columns.length} intervals` : chosen ? timeLabel(series, chosen.bin.start) : 'No interval'}</small></th>
        </tr></thead>
        <tbody>{grid.rows.map((priceRow, rowNumber) => {
          const profile = profileScope === 'window' ? priceRow.profile : chosen?.cells[rowNumber] ?? priceRow.profile;
          const isPoc = profilePoc.includes(rowNumber);
          const tied = isPoc && profilePoc.length > 1;
          const profileTitle = `${profileScope === 'window' ? 'Displayed window' : 'Selected interval'} profile; price [${priceRow.low}, ${priceRow.high}) ${series.quote}; ${exactValues(profile)}${isPoc ? tied ? '; tied point of control' : '; point of control' : ''}`;
          return <tr key={priceRow.low}>
            <th className={`fp-price${rowNumber === rowIndex ? ' fp-price-inspected' : ''}`} scope="row" title={`[${priceRow.low}, ${priceRow.high}) ${series.quote}`}><span>{priceRow.low}</span></th>
            {grid.columns.map((item, columnNumber) => {
              const value = item.cells[rowNumber]!;
              const poc = item.pocRows.includes(rowNumber);
              const side = !value.knownCount || value.delta === '0' ? 'neutral' : value.delta.startsWith('-') ? 'sell' : 'buy';
              const active = columnNumber === columnIndex && rowNumber === rowIndex;
              const pinned = columnNumber === pinnedColumn && rowNumber === pinnedRow;
              const title = `[${timeLabel(series, item.bin.start)}, ${timeLabel(series, item.bin.end)}) ${item.bin.closed ? 'closed' : 'partial'}; price [${priceRow.low}, ${priceRow.high}) ${series.quote}; ${exactValues(value)}${pinned && pin ? `; pinned exact price ${pin.price} at ${timeLabel(series, pin.t)}` : ''}`;
              return <td key={item.bin.start.toString()} className={`${item.bin.start === chosen?.bin.start ? 'fp-selected ' : ''}${item.bin.closed ? '' : 'fp-open '}${poc ? 'fp-cell-poc ' : ''}${poc && item.pocRows.length > 1 ? 'fp-cell-tied' : ''}`}>
                <button type="button" data-fp-cell={`${rowNumber}:${columnNumber}`} tabIndex={active ? 0 : -1}
                  className={`fp-cell fp-${side}${active && value.count ? ' fp-inspected' : ''}${pinned ? ' fp-pinned' : ''}`} title={title} aria-label={title}
                  aria-keyshortcuts={onTape && value.count ? 'T' : undefined}
                  style={{ '--fp-intensity': value.count ? 0.04 + Math.sqrt(value.strength) * 0.32 : 0 } as CSSProperties}
                  onMouseEnter={() => inspectCell(columnNumber, rowNumber, false)}
                  onFocus={() => inspectCell(columnNumber, rowNumber, true)}
                  onClick={() => inspectCell(columnNumber, rowNumber, true)}
                  onKeyDown={event => moveCell(event, columnNumber, rowNumber)}>
                  {!value.count ? <span className="fp-empty-cell">·</span> : mode === 'sides' ? <span className="fp-pair"><span className={value.knownCount ? 'fp-sell-number' : ''}>{value.knownCount ? formatFootprintQty(value.sell) : '—'}</span><span className="fp-times">×</span><span className={value.knownCount ? 'fp-buy-number' : ''}>{value.knownCount ? formatFootprintQty(value.buy) : '—'}</span></span> : <span className="fp-delta-number">{value.knownCount ? `${value.delta !== '0' && !value.delta.startsWith('-') ? '+' : ''}${formatFootprintQty(value.delta)}` : '—'}</span>}
                  {pinned && <span className="fp-pin-mark" aria-hidden="true">◆</span>}
                  {value.unknown !== '0' && <span className="fp-unknown-mark" title={`Unknown side: ${value.unknown}`} aria-label={`Unknown side ${value.unknown}`}>?</span>}
                </button>
              </td>;
            })}
            <td className={`fp-profile${isPoc ? ' fp-profile-poc' : ''}${tied ? ' fp-profile-tied' : ''}`} title={profileTitle}>
              <button type="button" className="fp-profile-cell" data-fp-profile={rowNumber} tabIndex={rowNumber === rowIndex ? 0 : -1}
                title={profileTitle} aria-label={profileTitle}
                onMouseEnter={() => inspectCell(chosenIndex, rowNumber, false, true)}
                onFocus={() => inspectCell(chosenIndex, rowNumber, false, true, true)}
                onClick={() => inspectCell(chosenIndex, rowNumber, true, true)}
                onKeyDown={event => moveProfile(event, rowNumber)}>
                <span className="fp-profile-bar" aria-hidden="true" style={{ width: `${footprintFraction(profile.volume, profileMaximum) * 100}%` }}>
                  <i className="fp-stack-sell" style={{ width: `${footprintFraction(profile.sell, profile.volume) * 100}%` }} />
                  <i className="fp-stack-buy" style={{ width: `${footprintFraction(profile.buy, profile.volume) * 100}%` }} />
                  <i className="fp-stack-unknown" style={{ width: `${footprintFraction(profile.unknown, profile.volume) * 100}%` }} />
                </span>
                <span className="fp-profile-label">{isPoc && <b>{tied ? 'POC =' : 'POC'}</b>}<strong>{profile.count ? formatFootprintQty(profile.volume) : '—'}</strong></span>
              </button>
            </td>
          </tr>;
        })}</tbody>
        <tfoot><tr><th className="fp-price"><span>VOLUME</span><small>DELTA</small></th>
          {grid.columns.map(item => {
            const observed = item.bin.prints.length > 0;
            const known = item.bin.prints.some(print => print.side !== 'unknown');
            const title = `Exact observed volume ${observed ? item.bin.volume : 'unavailable'}; known-side delta ${known ? item.bin.delta : 'unavailable'}`;
            return <td key={item.bin.start.toString()} className={item.bin.start === chosen?.bin.start ? 'fp-selected' : ''} title={title} aria-label={title}><span>{observed ? formatFootprintQty(item.bin.volume) : '—'}</span><small className={!known || item.bin.delta === '0' ? '' : item.bin.delta.startsWith('-') ? 'fp-sell-number' : 'fp-buy-number'}>{known ? `${item.bin.delta !== '0' && !item.bin.delta.startsWith('-') ? '+' : ''}${formatFootprintQty(item.bin.delta)}` : '—'}</small></td>;
          })}
          <td className="fp-profile"><span>{profilePoc.length > 1 ? `${profilePoc.length} tied POCs` : profilePoc.length ? 'POC · max size' : 'No prints'}</span><small>unknown ≠ delta</small></td>
        </tr></tfoot>
      </table> : <div className="fp-empty"><strong>No executed size in this observed window</strong><p>Empty intervals do not establish zero market activity. Depth observations are not executed volume.</p><div>{grid.columns.map(item => <button type="button" key={item.bin.start.toString()} aria-pressed={item.bin.start === chosen?.bin.start} onClick={() => onSelect(item.bin)}>{timeLabel(series, item.bin.start)} · {item.bin.closed ? 'closed' : 'partial'}</button>)}</div></div>}
    </div>
    <div className="fp-inspector" aria-live="polite" aria-atomic="true">
      {pin && pinnedColumn >= 0 && <div className="fp-pin-label">◆ Pinned {pinnedRow >= 0 ? <>exact price <strong>{pin.price} {series.quote}</strong> · </> : 'group · '}<strong>{timeLabel(series, pin.t)}</strong>{pinnedRow >= 0 && <> · containing row [{grid.rows[pinnedRow]!.low}, {grid.rows[pinnedRow]!.high})</>}</div>}
      {row && inspected && column ? <>
        <div className="fp-inspector-values"><strong>{inspectingWindowProfile ? 'Window profile' : `${heldInspection ? 'Held cell · ' : onTape ? 'Preview · click cell to hold · ' : ''}${timeLabel(series, column.bin.start)}`} · [{row.low}, {row.high})</strong><span className="fp-sell-number">Sell <b>{inspected.knownCount ? inspected.sell : 'unavailable'}</b></span><span className="fp-buy-number">Buy <b>{inspected.knownCount ? inspected.buy : 'unavailable'}</b></span><span>Unknown <b>{inspected.count ? inspected.unknown : 'unavailable'}</b></span><span>Δ <b>{inspected.knownCount ? inspected.delta : 'unavailable'}</b></span><span>Σ <b>{inspected.count ? inspected.volume : 'unavailable'}</b></span><span>{inspected.count} prints</span></div>
        {onTape && <div className="fp-cell-actions">
          {heldInspection && <button type="button" onClick={() => setInspection(previous => previous ? { ...previous, held: false } : null)}>Preview cells</button>}
          <button type="button" disabled={!heldInspection || inspectingWindowProfile || !inspected.count}
            title={inspectingWindowProfile ? 'Choose a time cell, not the whole-window profile' : !heldInspection ? 'Click or focus a populated cell to hold it, then open its tape; or press T on the cell' : `Open observed prints in [${row.low}, ${row.high}) at ${timeLabel(series, column.bin.start)}`}
            onClick={() => openCellTape(columnIndex, rowIndex)}>Open cell tape</button>
        </div>}
        <details className="fp-exact"><summary>Exact {inspectingWindowProfile ? 'window profile' : `cell · ${column.bin.closed ? 'closed' : 'partial'}`}</summary><div>
          <strong>{series.symbol} · base size · price in {series.quote}</strong>
          <span>Requested interval [{requestedStart.toString()}, {requestedEnd.toString()}) ns · {series.basis === 'utc' ? 'UTC epoch' : 'monotonic clock'}</span>
          <span>Observed range {observedStart < observedEnd ? `[${observedStart}, ${observedEnd}) ns` : 'unavailable'}</span>
          <span>Price [{row.low}, {row.high}) · row step {grid.step}</span>
          <span>{exactValues(inspected)}</span>
          <span>Arrow keys inspect cells; Home/End move price; Ctrl+Home/End move time. Arrow keys on the profile move price; Enter selects it. {onTape && 'Click or focus a cell to hold its inspection without hover drift; T opens its tape. Preview cells resumes hover without clearing a pin. Cell tape filters by the [low, high) band, not an exact row-edge price; matching timestamp groups retain all their prints. '}Unknown size contributes to volume, not delta. POC ties are all shown.</span>
        </div></details>
      </> : <span>Hover or focus a cell for exact observed quantities. Select its column to investigate.</span>}
    </div>
  </section>;
}
