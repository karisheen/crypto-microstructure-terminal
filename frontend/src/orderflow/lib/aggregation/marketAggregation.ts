// Adapted from zadescoxp/order-flow-screener (Apache-2.0), revision 2b451b5.
// Modified for Limit Orderbook: Vite integration, strict typing and local workspace.
import type {
  AggregatedOrderBook,
  NormalizedOrderBook,
  OrderBookLevel,
  Venue,
} from "@/lib/types/market";

export function aggregateBooks(
  books: Map<Venue, NormalizedOrderBook>
): AggregatedOrderBook | null {
  if (books.size === 0) return null;
  const bidMap = new Map<number, number>();
  const askMap = new Map<number, number>();
  const venues = [...new Set([...books.values()].map(book => book.venue))];
  for (const book of books.values()) {
    for (const level of book.bids) bidMap.set(level.price, (bidMap.get(level.price) ?? 0) + level.size);
    for (const level of book.asks) askMap.set(level.price, (askMap.get(level.price) ?? 0) + level.size);
  }
  const bids = toLevels(bidMap, "desc", venues);
  const asks = toLevels(askMap, "asc", venues);
  const bestBid = bids[0]?.price ?? 0;
  const bestAsk = asks[0]?.price ?? 0;
  const midPrice = bestBid && bestAsk ? (bestBid + bestAsk) / 2 : bestBid || bestAsk;
  const spread = bestBid && bestAsk ? bestAsk - bestBid : 0;
  return {
    bids,
    asks,
    venues,
    timestamp: Math.max(...[...books.values()].map((book) => book.timestamp)),
    spread,
    spreadPct: midPrice ? (spread / midPrice) * 100 : 0,
    midPrice,
  };
}

function toLevels(
  levels: Map<number, number>,
  direction: "asc" | "desc",
  venues: Venue[]
): OrderBookLevel[] {
  return [...levels.entries()]
    .sort((a, b) => direction === "desc" ? b[0] - a[0] : a[0] - b[0])
    .slice(0, 100)
    .map(([price, size]) => ({ price, size, venue: venues.length === 1 ? venues[0] : undefined }));
}

type Decimal = { coefficient: bigint; scale: number };

// Bound parsing before creating BigInts or powers. Native strings are authoritative;
// projected-only callers contribute exactly their supplied numeric decimal strings.
function decimal(value: string | number | null | undefined, maxChars = 128): Decimal | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  if (text.length > maxChars) return null;
  const match = /^\+?(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) return null;
  const fraction = match[2] ?? "";
  const scale = fraction.length - Number(match[3] ?? 0);
  // Derived base amounts may have long fixed-point padding, not more precision.
  const digits = (match[1] + fraction).replace(/^0+/, "") || "0";
  if (digits.length > 128 || !Number.isSafeInteger(scale) || Math.abs(scale) > 1000) return null;
  return { coefficient: BigInt(digits), scale };
}

function units(value: Decimal, scale: number): bigint {
  return value.coefficient * 10n ** BigInt(scale - value.scale);
}

function compare(left: Decimal, right: Decimal): number {
  const scale = Math.max(left.scale, right.scale);
  const a = units(left, scale), b = units(right, scale);
  return a < b ? -1 : a > b ? 1 : 0;
}

function decimalText(coefficient: bigint, scale: number): string {
  if (coefficient === 0n) return "0";
  const digits = coefficient.toString();
  if (scale <= 0) return digits + "0".repeat(-scale);
  const padded = digits.padStart(scale + 1, "0");
  return `${padded.slice(0, -scale)}.${padded.slice(-scale)}`.replace(/\.?0+$/, "");
}

/**
 * Common symmetric observed depth, not OFI or executable liquidity.
 * Caller qualifies the entire same-quote/base cohort. Two bounded decimal scans
 * visit each input row once per scan: O(n) work and O(venues) retained bounds.
 * The separately capped aggregate ladder never participates in this calculation.
 */
export function computeBandObi(
  books: Map<Venue, NormalizedOrderBook>
): { value: number; bidVolume: string; askVolume: string; radius: string; midpoint: string } | null {
  if (books.size === 0) return null;
  const bounds: { bestBid: Decimal; outerBid: Decimal; bestAsk: Decimal; outerAsk: Decimal }[] = [];
  let priceScale = 0, sizeScale = 0;
  let bestBid: Decimal | null = null, bestAsk: Decimal | null = null;
  for (const book of books.values()) {
    const source = book.native ?? book;
    let bidHigh: Decimal | null = null, bidLow: Decimal | null = null;
    let askLow: Decimal | null = null, askHigh: Decimal | null = null;
    for (const side of ["bids", "asks"] as const) {
      for (const row of source[side]) {
        const price = decimal(row.price);
        const size = decimal(book.native ? ("base_quantity" in row ? row.base_quantity : null) : ("size" in row ? row.size : null), 512);
        if (!price || price.coefficient <= 0n || !size) return null;
        priceScale = Math.max(priceScale, price.scale);
        sizeScale = Math.max(sizeScale, size.scale);
        if (side === "bids") {
          if (!bidHigh || compare(price, bidHigh) > 0) bidHigh = price;
          if (!bidLow || compare(price, bidLow) < 0) bidLow = price;
        } else {
          if (!askLow || compare(price, askLow) < 0) askLow = price;
          if (!askHigh || compare(price, askHigh) > 0) askHigh = price;
        }
      }
    }
    if (!bidHigh || !bidLow || !askLow || !askHigh) return null;
    if (!bestBid || compare(bidHigh, bestBid) > 0) bestBid = bidHigh;
    if (!bestAsk || compare(askLow, bestAsk) < 0) bestAsk = askLow;
    bounds.push({ bestBid: bidHigh, outerBid: bidLow, bestAsk: askLow, outerAsk: askHigh });
  }
  if (!bestBid || !bestAsk || compare(bestBid, bestAsk) >= 0) return null;
  // Doubled coordinates keep half-tick midpoints and equal edge distances exact.
  const midpoint2 = units(bestBid, priceScale) + units(bestAsk, priceScale);
  let radius2: bigint | null = null;
  for (const bound of bounds) {
    const bidReach = midpoint2 - 2n * units(bound.outerBid, priceScale);
    const askReach = 2n * units(bound.outerAsk, priceScale) - midpoint2;
    const reach = bidReach < askReach ? bidReach : askReach;
    if (reach <= 0n) return null;
    if (radius2 === null || reach < radius2) radius2 = reach;
  }
  if (radius2 === null) return null;
  for (const bound of bounds) {
    if (midpoint2 - 2n * units(bound.bestBid, priceScale) > radius2
      || 2n * units(bound.bestAsk, priceScale) - midpoint2 > radius2) return null;
  }
  let bids = 0n, asks = 0n;
  for (const book of books.values()) {
    const source = book.native ?? book;
    for (const side of ["bids", "asks"] as const) {
      for (const row of source[side]) {
        // Already validated in the first scan; no input rows are copied or mutated.
        const price = decimal(row.price)!;
        const distance = side === "bids"
          ? midpoint2 - 2n * units(price, priceScale)
          : 2n * units(price, priceScale) - midpoint2;
        if (distance > radius2) continue;
        const size = decimal(book.native ? ("base_quantity" in row ? row.base_quantity : null) : ("size" in row ? row.size : null), 512)!;
        if (side === "bids") bids += units(size, sizeScale);
        else asks += units(size, sizeScale);
      }
    }
  }
  const total = bids + asks;
  if (total === 0n) return null;
  // Subtract exactly BEFORE the display projection: near balance must not become
  // zero merely because the two independently rounded volume Numbers coincide.
  const difference = bids - asks;
  const projectedTotal = Number(total);
  let value: number;
  if (Number.isFinite(projectedTotal)) {
    value = Number(difference) / projectedTotal;
  } else {
    // Scale only when the common integer units overflow the display number.
    const exponent = total.toString().length;
    value = Number(`${difference}e-${exponent}`) / Number(`${total}e-${exponent}`);
  }
  const bidVolume = decimalText(bids, sizeScale);
  const askVolume = decimalText(asks, sizeScale);
  const projectedBid = Number(bidVolume), projectedAsk = Number(askVolume);
  if (!Number.isFinite(value) || !Number.isFinite(projectedBid) || !Number.isFinite(projectedAsk)
    || bids > 0n && projectedBid === 0 || asks > 0n && projectedAsk === 0
    || difference !== 0n && value === 0) return null;
  return {
    value, bidVolume, askVolume,
    radius: decimalText(radius2 * 5n, priceScale + 1),
    midpoint: decimalText(midpoint2 * 5n, priceScale + 1),
  };
}

/** Derived EMA only; snapshot labels use exact base totals in formatDepthImbalance. */
export function formatObiPercentage(value: number, actualEndpoint: boolean): string {
  if (value === 0) return "0.0000%";
  const magnitude = Math.abs(value);
  const rounded = magnitude < 1e-6 ? "<0.0001" : (magnitude * 100).toFixed(4);
  return `${value > 0 ? "+" : "-"}${rounded === "100.0000" && !actualEndpoint ? "≈" : ""}${rounded}%`;
}
