// Adapted from zadescoxp/order-flow-screener (Apache-2.0), revision 2b451b5. Modified for Limit Orderbook: Vite integration, strict typing and local workspace.

import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

export interface TooltipState {
  visible: boolean;
  x: number;
  y: number;
  title: string;
  lines: string[];
}

let tooltipListener: ((state: TooltipState) => void) | null = null;

export function showTooltip(title: string, content: string, e: ReactMouseEvent | MouseEvent) {
  tooltipListener?.({
    visible: true,
    x: (e as MouseEvent).clientX,
    y: (e as MouseEvent).clientY,
    title,
    lines: content.split("\n"),
  });
}

export function hideTooltip() {
  tooltipListener?.({ visible: false, x: 0, y: 0, title: "", lines: [] });
}

const WIDTH = 272;
const MARGIN = 12;

export default function GlobalTooltip() {
  const [state, setState] = useState<TooltipState>({ visible: false, x: 0, y: 0, title: "", lines: [] });
  const ref = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState(() => ({
    width: WIDTH,
    height: 140,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  }));

  useEffect(() => {
    tooltipListener = setState;
    return () => {
      if (tooltipListener === setState) tooltipListener = null;
    };
  }, []);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!state.visible || !node) return;
    const measure = () => {
      const { width, height } = node.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      setGeometry(previous => previous.width === width && previous.height === height
        && previous.viewportWidth === viewportWidth && previous.viewportHeight === viewportHeight
        ? previous
        : { width, height, viewportWidth, viewportHeight });
    };
    // Measure before the first paint, then only when content/viewport size
    // changes. Cursor movement reuses these dimensions without a layout read.
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [state.visible]);

  if (!state.visible) return null;

  const { width, height, viewportWidth: vw, viewportHeight: vh } = geometry;
  let left = state.x + 16;
  let top = state.y + 16;
  if (left + width > vw - MARGIN) left = state.x - width - 12;
  if (top + height > vh - MARGIN) top = state.y - height - 12;
  // Flipping sides alone can put a wide tooltip off the opposite edge.
  left = Math.max(MARGIN, Math.min(left, vw - width - MARGIN));
  top = Math.max(MARGIN, Math.min(top, vh - height - MARGIN));

  const explanationIndex = state.lines.findIndex((line) => line.startsWith("What this means"));
  const dataLines = (explanationIndex >= 0 ? state.lines.slice(0, explanationIndex) : state.lines);
  const explanation = explanationIndex >= 0 ? state.lines[explanationIndex]?.replace(/^What this means:\s*/, "") : null;

  return (
    <div ref={ref} className="tooltip" style={{ left, top, width: `min(${WIDTH}px, calc(100vw - ${MARGIN * 2}px))`, boxSizing: "border-box" }} role="tooltip">
      <div className="tooltip-title">{state.title}</div>
      <div className="tooltip-rows">
        {dataLines.map((line, i) => {
          if (!line.trim()) return <div key={i} className="tooltip-gap" />;
          const colon = line.indexOf(":");
          if (colon > 0) {
            return (
              <div key={i} className="tooltip-row">
                <span>{line.slice(0, colon)}</span>
                <strong>{line.slice(colon + 1).trim()}</strong>
              </div>
            );
          }
          return <div key={i} className="tooltip-note">{line}</div>;
        })}
      </div>
      {explanation && <div className="tooltip-explain">{explanation}</div>}
    </div>
  );
}
