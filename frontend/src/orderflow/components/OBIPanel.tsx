// Adapted from zadescoxp/order-flow-screener (Apache-2.0), revision 2b451b5. Modified for Limit Orderbook: Vite integration, strict typing and local workspace.

import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useSessionStore } from "@/lib/session/SessionContext";
import { useCanvas, withAlpha, monoFont, type Palette } from "@/hooks/useCanvas";
import { formatClock } from "@/lib/format";
import { formatObiPercentage } from "@/lib/aggregation/marketAggregation";
import { formatDepthImbalance } from "../../depth-ladder-model";
import { Icon } from "@/components/ui/Icons";
import { Panel } from "@/components/ui/Primitives";
import { showTooltip, hideTooltip } from "./GlobalTooltip";
import type { OBISnapshot } from "@/lib/types/market";

// ─── Order Book Imbalance ────────────────────────────────────────
// OBI = (bid − ask) / (bid + ask) within a common depth band.
// Shows supported snapshots and their bounded, contiguous-history EMA.

const EMA_ALPHA = 0.15;

interface HistoryPoint {
  readonly snapshot: OBISnapshot;
  readonly ema: number;
  readonly emaEndpoint: boolean;
}

function obiTone(value: number): "buy" | "sell" | "muted" {
  if (value > 0.2) return "buy";
  if (value < -0.2) return "sell";
  return "muted";
}

export default function OBIPanel() {
  const history = useSessionStore((s) => s.obiHistory);
  const current = useSessionStore((s) => s.currentOBI);
  const unavailableReason = useSessionStore((s) => s.displayStatus.reasons
    .filter((reason) => reason.startsWith("OBI unavailable: "))
    .join(" · "));
  const hoverRef = useRef<{ points: readonly HistoryPoint[]; start: number; slot: number } | null>(null);
  const tooltipVisibleRef = useRef(false);
  const clearTooltip = useCallback(() => {
    if (!tooltipVisibleRef.current) return;
    tooltipVisibleRef.current = false;
    hideTooltip();
  }, []);

  const points = useMemo<readonly HistoryPoint[]>(() => {
    let previous: number | undefined;
    let allBid = true, allAsk = true;
    return history.map((snapshot) => {
      const ema = previous === undefined ? snapshot.value : previous + EMA_ALPHA * (snapshot.value - previous);
      previous = ema;
      allBid = allBid && snapshot.askVolume === "0";
      allAsk = allAsk && snapshot.bidVolume === "0";
      return { snapshot, ema, emaEndpoint: ema === 1 && allBid || ema === -1 && allAsk };
    });
  }, [history]);
  const latest = points[points.length - 1];
  const smooth = latest?.ema ?? null;

  useLayoutEffect(() => {
    hoverRef.current = null;
    clearTooltip();
    return clearTooltip;
  }, [current, points, clearTooltip]);

  const draw = useCallback(
    (ctx: CanvasRenderingContext2D, W: number, H: number, p: Palette) => {
      ctx.fillStyle = p.bgPanel;
      ctx.fillRect(0, 0, W, H);
      hoverRef.current = null;
      if (!current || points.length === 0) return;
      const start = Math.max(0, points.length - Math.max(10, Math.floor(W / 2)));
      const count = points.length - start;
      const slot = W / Math.max(count - 1, 1);
      const xOf = (index: number) => count === 1 ? W / 2 : (index - start) * slot;
      const pad = 6;
      const yOf = (v: number) => pad + ((1 - v) / 2) * (H - pad * 2);
      const y0 = yOf(0);

      for (const level of [0.5, -0.5]) {
        ctx.strokeStyle = p.grid;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(yOf(level)) + 0.5);
        ctx.lineTo(W, Math.round(yOf(level)) + 0.5);
        ctx.stroke();
      }
      ctx.fillStyle = p.border;
      ctx.fillRect(0, Math.round(y0), W, 1);
      ctx.font = monoFont(8, 600);
      ctx.fillStyle = p.textMuted;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText("BID", 4, yOf(0.8));
      ctx.fillText("ASK", 4, yOf(-0.8));

      ctx.beginPath();
      const width = count === 1 ? 2 : Math.max(1, slot);
      for (let i = start; i < points.length; i++) {
        // The dense projection and this loop's bounds prove the point exists.
        const { snapshot: snap, ema } = points[i]!;
        const x = xOf(i);
        const y = yOf(snap.value);
        const emaY = yOf(ema);
        ctx.fillStyle = withAlpha(snap.value > 0 ? p.buy : snap.value < 0 ? p.sell : p.neutral, 0.45);
        ctx.fillRect(x - width / 2, Math.min(y, y0), width, Math.abs(y - y0));
        if (i === start) ctx.moveTo(x, emaY);
        else ctx.lineTo(x, emaY);
        if (count === 1) {
          ctx.fillStyle = p.text;
          ctx.fillRect(x - 1, emaY - 1, 2, 2);
        }
      }
      ctx.strokeStyle = p.text;
      ctx.lineWidth = 1.25;
      ctx.stroke();
      hoverRef.current = { points, start, slot };
    },
    [current, points]
  );

  const { containerRef, canvasRef } = useCanvas(draw);

  const tone = current ? obiTone(current.value) : "muted";
  const currentPercentage = current ? formatDepthImbalance(current.bidVolume, current.askVolume) : "Unavailable";
  const longTotals = current && (current.bidVolume.length > 18 || current.askVolume.length > 18);

  return (
    <Panel
      title="Book Imbalance" icon={<Icon.Gauge />}
      subtitle="Common depth"
      value={<span className={`tone-${tone}`}>{currentPercentage}</span>}
      className="obi-panel"
    >
      <div className="obi-gauge">
        {current ? <>
          <p className="obi-scope">Adaptive ±{current.radius} {current.quote} · {current.members} eligible {current.members === 1 ? "member" : "members"}</p>
          <p className="obi-volumes">Bid <span className="obi-quantity" title={current.bidVolume}>{current.bidVolume}</span> / Ask <span className="obi-quantity" title={current.askVolume}>{current.askVolume}</span> base units</p>
          {longTotals && <details className="obi-exact"><summary>Exact base depth totals</summary><p>Bid {current.bidVolume}<br />Ask {current.askVolume}</p></details>}
          <div className="obi-track" role="meter" aria-label="Common depth imbalance" aria-valuemin={-100} aria-valuemax={100} aria-valuenow={current.value * 100} aria-valuetext={currentPercentage}>
            <span className="obi-mid" />
            <span className={`obi-marker tone-bg-${tone}`} style={{ left: `${((current.value + 1) / 2) * 100}%` }} />
            {smooth !== null && <span className="obi-ema" style={{ left: `${((smooth + 1) / 2) * 100}%` }} title="Observed-snapshot EMA α=0.15; variable radius, not event OFI" />}
          </div>
          <div className="obi-legend">
            <span className="tone-sell">Ask heavy</span>
            {latest && <span>EMA {formatObiPercentage(latest.ema, latest.emaEndpoint)}</span>}
            <span className="tone-buy">Bid heavy</span>
          </div>
        </> : <p className="obi-unavailable">{unavailableReason || "OBI unavailable: no supported current snapshot"}</p>}
        <details className="legend-hint">
          <summary>Common depth · method &amp; scope</summary>
          <p>(Bid − ask) / (bid + ask), as a percentage of observed base depth. The adaptive symmetric radius is the shortest covered distance from the pooled best-quote midpoint across both sides of every eligible member. Both best quotes must lie inside; endpoints are included.</p>
          {current && <p>Current midpoint {current.midpoint} {current.quote}. Each member contributes its retained native rows, not the capped merged ladder.</p>}
          <p>Observed snapshots, not event OFI. The light trace is EMA α=0.15 over the bounded contiguous supported history, reset on unavailability or a scope break. Radius can vary between snapshots; the EMA is not a fixed-band comparison. Members are not synchronized; this is not executable depth.</p>
        </details>
        <p className="obi-caption">Observed snapshots · variable radius · not event OFI or synchronized executable depth.</p>
      </div>
      <div
        ref={containerRef}
        className="canvas-host obi-history"
        onMouseMove={(e) => {
          const hover = hoverRef.current;
          if (!current || !hover || hover.points !== points || e.currentTarget.hasAttribute("data-canvas-failed")) return clearTooltip();
          const rect = e.currentTarget.getBoundingClientRect();
          const { start, slot } = hover;
          const index = points.length - start === 1 ? start : start + Math.round((e.clientX - rect.left) / slot);
          const point = points[index];
          if (!point) return clearTooltip();
          const { snapshot: snap, ema, emaEndpoint } = point;
          tooltipVisibleRef.current = true;
          showTooltip(
            `Common depth ${formatDepthImbalance(snap.bidVolume, snap.askVolume)}`,
            [
              `Time: ${formatClock(snap.timestamp)}`,
              `Adaptive radius: ±${snap.radius} ${snap.quote}`,
              `Midpoint: ${snap.midpoint} ${snap.quote}`,
              `Eligible members: ${snap.members}`,
              `Bid depth: ${snap.bidVolume} base units`,
              `Ask depth: ${snap.askVolume} base units`,
              `EMA: ${formatObiPercentage(ema, emaEndpoint)} · α=0.15`,
              "",
              "Observed snapshots, not event OFI. Exact +100% is all bid, exact -100% all ask; ≈100% retains opposing depth. Radius varies; members are not synchronized and depth is not executable. Missing depth is not zero.",
            ].join("\n"),
            e
          );
        }}
        onMouseLeave={clearTooltip}
      >
        <canvas ref={canvasRef} aria-label="Observed common-depth snapshot history and EMA; variable radius, not event OFI" />
      </div>
    </Panel>
  );
}
