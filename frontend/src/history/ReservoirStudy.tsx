import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { applyTheme, DEFAULT_THEME } from '../orderflow/lib/theme';
import rawStudy from './reservoir.json?raw';
import { latestExecution, parseStudy, studyAt } from './study-model';
import { createStudyClock, rebaseStudyClock, studyClockFrame } from './study-clock';
import type { StudyClock } from './study-clock';
import type { StudyBar, StudyMarket } from './study-model';
import { StudyChart } from './StudyChart';
import { StudyDepth, StudyTape } from './StudyDepth';
import { StudyFlow, StudyLiquidity } from './StudyFlow';
import { LabBoundary, lazyLabPanel } from '../lab/LabBoundary';
import './study-flow.css';
import './study.css';

// The market overview must not fetch Flow Lab until requested.
const StudyLab = lazyLabPanel(() => import('../lab/NativeLab').then(module => module.StudyLab));
const study = parseStudy(rawStudy);
const initialMs = Date.UTC(2026, 10, 17, 4, 9, 31);
const clamp = (time: number) => Math.max(study.startMs, Math.min(study.endMs, time));
const clock = (time: number) => new Date(time).toISOString().slice(11, 19);
const preciseClock = (time: number) => new Date(time).toISOString().slice(11, 23);
const instant = (time: number) => new Date(time).toISOString();

function requireMarket(symbol: string): StudyMarket {
  const market = study.markets.find(item => item.symbol === symbol);
  if (!market) throw new Error(`Historical market ${symbol} is not present in the licensed extract.`);
  return market;
}

// Publisher candle timestamps denote bar opens; never present an unfinished bar as a price.
function lastClosedBar(market: StudyMarket, atMs: number): StudyBar | undefined {
  const bars = market.candles;
  let low = 0;
  let high = bars.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (bars[mid]![0] + 60_000 <= atMs) low = mid + 1;
    else high = mid;
  }
  return bars[low - 1];
}

// Step between execution timestamps, admitting every tied print together.
function executionTime(market: StudyMarket, atMs: number, direction: -1 | 1): number | null {
  let low = 0;
  let high = market.trades.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const time = market.trades[mid]![0];
    if (time < atMs || direction === 1 && time === atMs) low = mid + 1;
    else high = mid;
  }
  return market.trades[direction === -1 ? low - 1 : low]?.[0] ?? null;
}

export default function ReservoirStudy() {
  const [atMs, setAtMs] = useState(() => clamp(initialMs));
  const [selected, setSelected] = useState('BTC');
  const [playing, setPlaying] = useState(false);
  const [flowOpen, setFlowOpen] = useState(false);
  const [speed, setSpeed] = useState(4);
  const cursor = useRef(atMs);
  const playback = useRef<StudyClock | null>(null);
  const marketStrip = useRef<HTMLElement>(null);
  const flowTrigger = useRef<HTMLButtonElement>(null);
  const closeFlow = useCallback(() => {
    setFlowOpen(false);
    flowTrigger.current?.focus();
  }, []);
  const market = requireMarket(selected);
  const view = useMemo(() => studyAt(market, atMs), [market, atMs]);
  const selectedBar = lastClosedBar(market, atMs);
  const latest = useMemo(() => latestExecution(view.trades), [view.trades]);
  const latestFill = latest?.kind === 'print' ? latest.print : null;
  const touch = view.book;
  const previousExecution = executionTime(market, atMs, -1);

  useEffect(() => { applyTheme(DEFAULT_THEME); }, []);
  useLayoutEffect(() => {
    const strip = marketStrip.current;
    const active = strip?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (!strip || !active) return;
    const stripRect = strip.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    if (activeRect.left < stripRect.left) strip.scrollLeft += activeRect.left - stripRect.left;
    else if (activeRect.right > stripRect.right) strip.scrollLeft += activeRect.right - stripRect.right;
  }, [selected]);
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let publishedAt = performance.now();
    const advance = (now: number) => {
      const next = studyClockFrame(playback.current!, now, cursor.current, study.endMs);
      // Keep the actual elapsed-time anchor; only bound analytical publication work.
      if (next !== cursor.current && (!flowOpen || now - publishedAt >= 100 || next === study.endMs)) {
        publishedAt = now;
        cursor.current = next;
        setAtMs(next);
      }
      if (next === study.endMs) { setPlaying(false); return; }
      frame = requestAnimationFrame(advance);
    };
    frame = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(frame);
  }, [playing, flowOpen]);

  const seek = (value: number) => {
    const next = clamp(value);
    playback.current = createStudyClock(next, performance.now(), playing ? speed : 0);
    cursor.current = next;
    setAtMs(next);
    if (next === study.endMs) setPlaying(false);
  };

  const pauseAt = useCallback((value: number) => {
    const next = clamp(value);
    playback.current = createStudyClock(next, performance.now(), 0);
    cursor.current = next;
    setAtMs(next);
    setPlaying(false);
  }, []);

  const seekFromLab = useCallback((ns: bigint) => {
    // Lab seeks to bin end - 1ns, an exact timestamp group, or the displayed frontier to freeze.
    // Floor, never round into the next bin or advance beyond the admitted cursor.
    pauseAt(Math.min(cursor.current, Number(ns / 1_000_000n)));
  }, [pauseAt]);

  const setPlayback = (nextPlaying: boolean, nextSpeed: number) => {
    const now = performance.now();
    const rate = nextPlaying ? nextSpeed : 0;
    const next = playback.current
      ? rebaseStudyClock(playback.current, now, rate, study.endMs)
      : createStudyClock(cursor.current, now, rate);
    playback.current = next;
    cursor.current = next.atMs;
    setAtMs(next.atMs);
    setPlaying(nextPlaying && next.atMs !== study.endMs);
    setSpeed(nextSpeed);
  };

  return <main className={`reservoir-study${flowOpen ? ' study-lab-open' : ''}`} data-testid="reservoir-study" aria-label="Historical reservoir study">
    <header className="study-command">
      <div className="study-command-top">
        <div className="study-identity"><span className="tapephase-wordmark">Tapephase</span><span className="study-state">Historical</span></div>
        <div className="study-scope"><strong>Hyperliquid perps</strong><span>17 Nov 2026 UTC</span><span>USDC settlement</span><span className="study-scope-note">Publisher 1m candles · top-20 L2 sampled 1m · crossed fills</span></div>
        <a className="study-return" href="/">Return to normal terminal <span aria-hidden="true">↗</span></a>
      </div>
      <nav ref={marketStrip} className="study-markets" aria-label="Historical markets">{study.markets.map(item => {
        const bar = lastClosedBar(item, atMs);
        return <button key={item.symbol} type="button" className="study-market" aria-label={`Select ${item.symbol} perpetual`} aria-pressed={selected === item.symbol} onClick={() => setSelected(item.symbol)}>
          <span className="study-market-primary"><span className="study-market-name">{item.symbol}<span className="study-market-quote"> / {item.quote}</span></span><span className="study-market-price">{bar ? bar[4] : '—'}</span></span>
          <span className="study-market-time">{bar ? <>Closed 1m · <time dateTime={instant(bar[0] + 60_000)}>{clock(bar[0] + 60_000)} UTC</time></> : 'No closed bar'}</span>
        </button>;
      })}</nav>
      <div className="study-transport" aria-label="Historical playback controls">
        <div className="study-transport-controls"><button type="button" className="study-play" aria-label={playing ? 'Pause historical study' : 'Play historical study'} onClick={() => {
          if (!playing && cursor.current === study.endMs) seek(study.startMs);
          setPlayback(!playing, speed);
        }}><span aria-hidden="true">{playing ? 'Ⅱ' : '▶'}</span> {playing ? 'Pause' : 'Play'}</button>
          <label className="study-speed">Speed <select aria-label="Historical speed" value={speed} onChange={event => setPlayback(playing, Number(event.target.value))}>{[1, 2, 4, 8, 16].map(rate => <option key={rate} value={rate}>{rate}×</option>)}</select></label>
          <span className="study-clock-label">UTC</span><time data-testid="study-playhead" dateTime={instant(atMs)}>{preciseClock(atMs)}</time>
          <details className="study-time-jump"><summary>Set time</summary><label>Seek to UTC <input aria-label="Historical clock" type="time" step="0.001" min={preciseClock(study.startMs)} max={preciseClock(study.endMs)} value={preciseClock(atMs)} onChange={event => {
            const value = event.target.value;
            if (value) seek(Date.parse(`2026-11-17T${value.length === 5 ? `${value}:00` : value}Z`));
          }} /></label></details>
        </div>
        <div className="study-execution-controls" role="group" aria-label="Step execution time" title="Pause at the previous or next execution timestamp. All fills tied at the same millisecond are admitted together.">
          <button type="button" aria-label="Previous execution" disabled={previousExecution === null} onClick={() => { if (previousExecution !== null) pauseAt(previousExecution); }}>Previous execution</button>
          <button type="button" aria-label="Next execution" title="Pause at the next execution timestamp, or the extract end if none remains." disabled={atMs === study.endMs} onClick={() => pauseAt(executionTime(market, atMs, 1) ?? study.endMs)}>Next execution</button>
        </div>
        <button ref={flowTrigger} type="button" className="study-lab-toggle" aria-pressed={flowOpen} onClick={() => setFlowOpen(value => !value)}>{flowOpen ? 'Market overview' : 'Flow Lab'}</button>
        <div className="study-timeline"><span>{clock(study.startMs)}</span><input aria-label="Historical time" type="range" min={study.startMs} max={study.endMs} step="1" value={atMs} onChange={event => seek(Number(event.target.value))} onKeyDown={event => {
          // Keep millisecond seeks exact without changing the transport's one-second arrow keys.
          const direction = event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1
            : event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : 0;
          if (!direction) return;
          event.preventDefault();
          seek(cursor.current + direction * 1000);
        }} /><span>{clock(study.endMs)}</span></div>
      </div>
    </header>

    <div className="study-readout" aria-label="Selected market evidence"><div className="study-readout-market"><span className="study-eyebrow">SELECTED MARKET</span><strong>{market.symbol}<span> / {market.quote}</span></strong><span>Hyperliquid perp</span></div>
      <div className="study-readout-item"><span className="study-eyebrow">LAST CLOSED 1M</span><strong>{selectedBar?.[4] ?? '—'}</strong><span>{selectedBar ? <>Closed <time dateTime={instant(selectedBar[0] + 60_000)}>{clock(selectedBar[0] + 60_000)} UTC</time></> : 'No closed candle'}</span></div>
      <div className="study-readout-item"><span className="study-eyebrow">SAMPLED TOUCH · TOP 20</span><strong>{touch ? <><span className="study-buy">{touch[2][0]?.[0] ?? '—'}</span><span className="study-touch-divider"> / </span><span className="study-sell">{touch[3][0]?.[0] ?? '—'}</span></> : '—'}</strong><span>{touch ? <>Sampled <time dateTime={instant(touch[0])}>{preciseClock(touch[0])} UTC</time> · block {touch[1]}</> : 'No book sample in window'}</span></div>
      <div className="study-readout-item study-latest-execution" role="group" aria-label="Latest crossed executions">
        {latest?.kind === 'group' ? <>
          <div className="study-execution-heading"><span className="study-eyebrow">Latest timestamp group</span><span className="study-execution-clock">{latest.count} fills · <time dateTime={instant(latest.timeMs)}>{preciseClock(latest.timeMs)} UTC</time></span></div>
          <strong>≈ {latest.vwap} {market.quote} VWAP</strong>
          <div className="study-group-volumes"><span>Buy {latest.buy} {market.symbol}</span><span>Sell {latest.sell} {market.symbol}</span></div>
        </> : <>
          <span className="study-eyebrow">LAST CROSSED FILL</span>
          <strong className={latestFill ? (latestFill[1] === 'buy' ? 'study-buy' : 'study-sell') : undefined}>{latestFill ? `${latestFill[2]} ${market.quote} · ${latestFill[3]} ${market.symbol}` : '—'}</strong>
          <span>{latestFill ? <>{latestFill[1].toUpperCase()} · <time dateTime={instant(latestFill[0])}>{preciseClock(latestFill[0])} UTC</time></> : 'No crossed fills in window'}</span>
        </>}
      </div>
    </div>

    {flowOpen ? <div className="study-lab-host"><LabBoundary key={selected} onDismiss={closeFlow} dismissLabel="Market overview" className="study-lab-loading">
      <StudyLab.Boundary fallback={<p role="status" className="study-lab-loading">Loading Flow Lab… <button type="button" onClick={closeFlow}>Market overview</button></p>}>
        <StudyLab.Panel view={view} onSeek={seekFromLab} />
      </StudyLab.Boundary>
    </LabBoundary></div> : <div className="study-workspace">
      <div className="study-chart-cell"><StudyChart view={view} /></div>
      <div className="study-depth-cell"><StudyDepth view={view} /></div>
      <div className="study-tape-cell"><StudyTape view={view} /></div>
      <div className="study-flow-cell"><StudyFlow view={view} /></div>
      <div className="study-liquidity-cell"><StudyLiquidity view={view} /></div>
    </div>}

    <footer className="study-footer">Not live; no account/funding/index/mark · Data: <a href="https://hydromancer.xyz/" target="_blank" rel="noopener noreferrer">Hydromancer B.V.</a> · <a href="https://reservoir.hydromancer.xyz/" target="_blank" rel="noopener noreferrer">Hydromancer Reservoir (reservoir.hydromancer.xyz)</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a> · <a href="https://huggingface.co/datasets/Hydromancer/hyperliquid-reservoir/tree/6b40203b4363771c26d4b1ecfda7dca92263e3d4" target="_blank" rel="noopener noreferrer" aria-label={`Official HF mirror revision ${study.revision}`} title={study.revision}>HF rev {study.revision.slice(0, 8)}</a> · Modified: six perps, UTC window; 1m publisher candles/top-20 L2 samples, crossed fills.</footer>
  </main>;
}
