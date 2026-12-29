import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { timeLabel } from './model';
import type { PlotProps } from './model';
import { buildFootprint, footprintFraction, formatFootprintQty } from './footprint-model';
import type { FootprintCell } from './footprint-model';
import './footprint.css';

type Inspection = { time: bigint; price: string; selection: bigint | null; profile: boolean };

function exactValues(cell: FootprintCell): string {
  return `sell ${cell.knownCount ? cell.sell : 'unavailable'}; buy ${cell.knownCount ? cell.buy : 'unavailable'}; unknown ${cell.count ? cell.unknown : 'unavailable'}; total ${cell.count ? cell.volume : 'unavailable'}; known-side delta ${cell.knownCount ? cell.delta : 'unavailable'}; ${cell.count} observed prints`;
}

export function Footprint({ series, bins, selected, onSelect }: PlotProps) {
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
  const validInspection = inspection?.selection === (selected?.start ?? null);
  const inspectedIndex = validInspection ? grid.columns.findIndex(column => column.bin.start === inspection?.time) : -1;
  const columnIndex = inspectedIndex >= 0 ? inspectedIndex : chosenIndex;
  const column = grid.columns[columnIndex];
  const inspectedRow = validInspection ? grid.rows.findIndex(row => row.low === inspection?.price) : -1;
  const rowIndex = inspectedRow >= 0 ? inspectedRow : column?.pocRows[0] ?? 0;
  const row = grid.rows[rowIndex];
  const inspectingWindowProfile = validInspection && inspection?.profile && profileScope === 'window';
  const inspected = inspectingWindowProfile ? row?.profile : column?.cells[rowIndex];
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
    const element = viewport.current;
    if (!element || chosenIndex < 0) return;
    const visibleWidth = element.clientWidth - priceWidth - pinnedProfileWidth;
    element.scrollLeft = Math.max(0, (chosenIndex + 0.5) * columnWidth - visibleWidth / 2);
  }, [chosenIndex, columnWidth, priceWidth, pinnedProfileWidth]);

  function inspectCell(columnNumber: number, rowNumber: number, select: boolean, profile = false) {
    const nextColumn = grid.columns[columnNumber], nextRow = grid.rows[rowNumber];
    if (!nextColumn || !nextRow) return;
    const selection = select ? nextColumn.bin.start : selected?.start ?? null;
    setInspection(previous => previous?.time === nextColumn.bin.start && previous.price === nextRow.low && previous.selection === selection && previous.profile === profile
      ? previous : { time: nextColumn.bin.start, price: nextRow.low, selection, profile });
    if (select && selected?.start !== nextColumn.bin.start) onSelect(nextColumn.bin);
  }

  function moveCell(event: KeyboardEvent<HTMLButtonElement>, currentColumn: number, currentRow: number) {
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
      <label>Profile <select aria-label="Footprint profile scope" value={profileScope} onChange={event => setProfileScope(event.target.value as 'selected' | 'window')}>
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
              const title = `[${timeLabel(series, item.bin.start)}, ${timeLabel(series, item.bin.end)}) ${item.bin.closed ? 'closed' : 'partial'}; price [${priceRow.low}, ${priceRow.high}) ${series.quote}; ${exactValues(value)}`;
              return <td key={item.bin.start.toString()} className={`${item.bin.start === chosen?.bin.start ? 'fp-selected ' : ''}${item.bin.closed ? '' : 'fp-open '}${poc ? 'fp-cell-poc ' : ''}${poc && item.pocRows.length > 1 ? 'fp-cell-tied' : ''}`}>
                <button type="button" data-fp-cell={`${rowNumber}:${columnNumber}`} tabIndex={active ? 0 : -1}
                  className={`fp-cell fp-${side}${active && value.count ? ' fp-inspected' : ''}`} title={title} aria-label={title}
                  style={{ '--fp-intensity': value.count ? 0.04 + Math.sqrt(value.strength) * 0.32 : 0 } as CSSProperties}
                  onMouseEnter={() => inspectCell(columnNumber, rowNumber, false)}
                  onFocus={() => inspectCell(columnNumber, rowNumber, true)}
                  onClick={() => inspectCell(columnNumber, rowNumber, true)}
                  onKeyDown={event => moveCell(event, columnNumber, rowNumber)}>
                  {!value.count ? <span className="fp-empty-cell">·</span> : mode === 'sides' ? <span className="fp-pair"><span className={value.knownCount ? 'fp-sell-number' : ''}>{value.knownCount ? formatFootprintQty(value.sell) : '—'}</span><span className="fp-times">×</span><span className={value.knownCount ? 'fp-buy-number' : ''}>{value.knownCount ? formatFootprintQty(value.buy) : '—'}</span></span> : <span className="fp-delta-number">{value.knownCount ? `${value.delta !== '0' && !value.delta.startsWith('-') ? '+' : ''}${formatFootprintQty(value.delta)}` : '—'}</span>}
                  {value.unknown !== '0' && <span className="fp-unknown-mark" title={`Unknown side: ${value.unknown}`} aria-label={`Unknown side ${value.unknown}`}>?</span>}
                </button>
              </td>;
            })}
            <td className={`fp-profile${isPoc ? ' fp-profile-poc' : ''}${tied ? ' fp-profile-tied' : ''}`} title={profileTitle}>
              <button type="button" className="fp-profile-cell" title={profileTitle} aria-label={profileTitle} onMouseEnter={() => inspectCell(chosenIndex, rowNumber, false, true)} onFocus={() => inspectCell(chosenIndex, rowNumber, false, true)} onClick={() => inspectCell(chosenIndex, rowNumber, true, true)}>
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
      {row && inspected && column ? <>
        <div className="fp-inspector-values"><strong>{inspectingWindowProfile ? 'Window profile' : timeLabel(series, column.bin.start)} · [{row.low}, {row.high})</strong><span className="fp-sell-number">Sell <b>{inspected.knownCount ? inspected.sell : 'unavailable'}</b></span><span className="fp-buy-number">Buy <b>{inspected.knownCount ? inspected.buy : 'unavailable'}</b></span><span>Unknown <b>{inspected.count ? inspected.unknown : 'unavailable'}</b></span><span>Δ <b>{inspected.knownCount ? inspected.delta : 'unavailable'}</b></span><span>Σ <b>{inspected.count ? inspected.volume : 'unavailable'}</b></span><span>{inspected.count} prints</span></div>
        <details className="fp-exact"><summary>Exact {inspectingWindowProfile ? 'window profile' : `cell · ${column.bin.closed ? 'closed' : 'partial'}`}</summary><div>
          <strong>{series.symbol} · base size · price in {series.quote}</strong>
          <span>Requested interval [{requestedStart.toString()}, {requestedEnd.toString()}) ns · {series.basis === 'utc' ? 'UTC epoch' : 'monotonic clock'}</span>
          <span>Observed range {observedStart < observedEnd ? `[${observedStart}, ${observedEnd}) ns` : 'unavailable'}</span>
          <span>Price [{row.low}, {row.high}) · row step {grid.step}</span>
          <span>{exactValues(inspected)}</span>
          <span>Arrow keys inspect cells; Home/End move price; Ctrl+Home/End move time. Unknown size contributes to volume, not delta. POC ties are all shown.</span>
        </div></details>
      </> : <span>Hover or focus a cell for exact observed quantities. Select its column to investigate.</span>}
    </div>
  </section>;
}
