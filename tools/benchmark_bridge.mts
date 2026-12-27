import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Run in the checkout's frontend directory:
// node --import tsx /absolute/path/to/benchmark_bridge.mts
// Only synthetic input; no transport, filesystem output, or forced collections.
const { createTerminalStore } = await import(pathToFileURL(resolve(process.cwd(),
  'src/orderflow/lib/store/terminalStore.ts')).href);
const { NativeMarketBridge } = await import(pathToFileURL(resolve(process.cwd(),
  'src/orderflow/lib/session/NativeMarketBridge.ts')).href);

const WARM_RUNS = 11;
const PAGE_ROWS = 1000;
const GROUP_ROWS = 4;
const BASE_DELIVERY = 9_007_199_254_740_993n;
const BASE_TIME = 1_704_067_200_000_000_000n;
const START = { delivery: '0', event: -1 };
const primary = {
  instrument_id: 'synthetic:one:BTC-USD', venue: 'one', api_family: 'spot', native_symbol: 'BTC-USD',
  base: { asset_id: 'btc', ticker: 'BTC', native_token_id: null },
  quote: { asset_id: 'USD', ticker: 'USD', native_token_id: null }, settlement: null,
  market_type: 'spot', tick_size: '0.01', lot_size: '0.001', quantity_unit: 'base',
  status: 'active', data_access: 'public', execution_access: 'none', metadata_version: '1', metadata_status: 'verified',
};

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
freeze(primary);

function trade(index: number) {
  const cents = 3_000_000 + ((index * 17) % 41 - 20) * 25;
  const millis = 1 + index % 9;
  const delivery = Math.floor(index / GROUP_ROWS);
  const elapsed = BigInt(delivery * GROUP_ROWS) * 100_000_000n + BigInt(delivery % 997);
  const time = String(BASE_TIME + elapsed);
  return {
    instrument_id: primary.instrument_id,
    cursor: { delivery: String(BASE_DELIVERY + BigInt(delivery)), event: index % GROUP_ROWS },
    display_time_ns: time,
    source_identity: { session_id: 'synthetic-capture', segment_id: 'segment', clock_id: 'clock', connection_epoch: '1' },
    trade: {
      trade_id: `print-${index}`, dedup_key: `dedup-${index}`, price: (cents / 100).toFixed(2),
      quantity: (millis / 1000).toFixed(3), quantity_unit: 'base',
      taker_side: index % 11 === 0 ? 'unknown' : index % 3 === 0 ? 'sell' : 'buy',
      side_provenance: index % 11 === 0 ? 'unavailable' : 'venue', is_subscription_history: false,
    },
    asof: { session_id: 'synthetic-session', ingest_ordinal: String(delivery + 1),
      event_index: String(index % GROUP_ROWS), clock_id: 'clock', receive_wall_ns: time,
      receive_mono_ns: String(1_000_000n + elapsed), exchange_event_wall_ns: null },
    stream_id: 'synthetic-trades', base_quantity: (millis / 1000).toFixed(3),
    quote_notional: (cents * millis / 100_000).toFixed(5),
  };
}
type Trade = ReturnType<typeof trade>;
type Cursor = Trade['cursor'];

function book(last: Trade) {
  const levels = (side: number) => Array.from({ length: 20 }, (_, index) => {
    const price = 30_000 + side * (index + 1) * 0.5;
    const quantity = (20 + index % 7) / 100;
    return { price: price.toFixed(2), quantity: quantity.toFixed(2),
      base_quantity: quantity.toFixed(2), quote_notional: (price * quantity).toFixed(4) };
  });
  return {
    instrument_id: primary.instrument_id, bids: levels(-1), asks: levels(1),
    quality: { lifecycle: 'live', integrity: 'valid', source_mode: 'replay', recorded_source_mode: 'live',
      reason_codes: [], capture_complete: true,
      coverage: { subscribed_depth: '20', retained_bid_levels: '20', retained_ask_levels: '20', full_depth: false } },
    asof: last.asof, revision: last.cursor.delivery,
    presentation: { depth_limit: 20, bids_omitted: 0, asks_omitted: 0 },
    eligibility: { eligible: true, reasons: [] },
  };
}

// Exact Python repr sizing for these printable ASCII DTOs, not retention sizing.
function reprBytes(value: unknown): number {
  if (value === null) return 4;
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value === 'number') {
    assert.ok(Number.isSafeInteger(value));
    return String(value).length;
  }
  if (typeof value === 'string') {
    assert.match(value, /^[\x20-\x26\x28-\x5b\x5d-\x7e]*$/);
    return value.length + 2;
  }
  if (Array.isArray(value)) {
    return 2 + value.reduce((sum, item) => sum + reprBytes(item), 0) + Math.max(0, value.length - 1) * 2;
  }
  assert.ok(value !== undefined && typeof value === 'object');
  const entries = Object.entries(value);
  return 2 + entries.reduce((sum, [key, item]) => sum + reprBytes(key) + 2 + reprBytes(item), 0)
    + Math.max(0, entries.length - 1) * 2;
}

function page(rows: Trade[], last: Trade, depth = book(last), floor: Cursor = START,
  frontier = last.display_time_ns) {
  assert.ok(rows.length <= PAGE_ROWS);
  assert.ok(rows.reduce((sum, row) => sum + reprBytes(row), 0) <= 2 * 1024 * 1024);
  return freeze({
    version: '1', session_id: 'synthetic-session', generation: '1', source_identity: 'recording:synthetic:offline',
    cursor: last.cursor, highwater: last.cursor.delivery, has_more: false, gap: false,
    instruments: [primary], trades: rows, boundaries: [], books: [depth],
    display_frontier_ns: frontier, retention: { floor, stream_floors: {} },
    now: { clock_id: 'clock', mono_ns: String(1_000_000n + BigInt(frontier) - BASE_TIME), wall_ns: frontier },
  });
}
type Page = ReturnType<typeof page>;
interface Case { name: string; seed: Page[]; targets: Page[]; before: Trade[]; after: Trade[] }

function* cases(): Generator<Case> {
  for (const size of [128, 3200]) {
    const history = freeze(Array.from({ length: size }, (_, index) => trade(index)));
    const seed: Page[] = [];
    // One bridge accumulates all pages; every page has its own advancing frontier.
    for (let offset = 0; offset < size; offset += PAGE_ROWS) {
      const rows = history.slice(offset, offset + PAGE_ROWS);
      seed.push(page(rows, rows.at(-1)!));
    }
    const last = history.at(-1)!;
    const depth = book(last);
    const extra = freeze(Array.from({ length: 8 }, (_, index) => trade(size + index)));
    const end = extra.at(-1)!;
    const make = (name: string, target: Page, after: Trade[]): Case =>
      ({ name: `${name}_${size}`, seed, targets: [target], before: history, after });
    yield { name: `cold_book_${size}`, seed: [], targets: seed, before: [], after: history };
    yield make('append8_book', page(extra, end, depth), [...history, ...extra]);
    yield make('stable_frontier_book', page([], last, depth), history);
    yield make('moving_frontier_book', page([], last, depth, START,
      String(BigInt(last.display_time_ns) + 2_000_000_000n)), history);
    yield make('moving_floor_book', page([], last, depth, history[3]!.cursor), history.slice(4));
    yield make('rollover8_book', page(extra, end, depth, history[7]!.cursor), [...history.slice(8), ...extra]);
  }
}

// Preserve IEEE-754 values (including -0), bigint precision, and observable
// array/object/Map/Set iteration order. Store action functions are not state.
function canonical(value: unknown): unknown {
  if (typeof value === 'number') {
    const bytes = Buffer.allocUnsafe(8);
    bytes.writeDoubleBE(value);
    return ['number', bytes.toString('hex')];
  }
  if (value === undefined) return ['undefined'];
  if (typeof value === 'bigint') return ['bigint', String(value)];
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map) return ['map', [...value].map(([key, item]) => [canonical(key), canonical(item)])];
  if (value instanceof Set) return ['set', [...value].map(canonical)];
  if (Array.isArray(value)) return ['array', value.map(canonical)];
  return ['object', Object.entries(value).filter(([, item]) => typeof item !== 'function')
    .map(([key, item]) => [key, canonical(item)])];
}
function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}
function setup() {
  const store = createTerminalStore();
  const bridge = new NativeMarketBridge(store);
  bridge.reset({ sessionId: 'synthetic-session', generation: '1', sourceId: 'replay', sourceMode: 'replay', primary });
  store.getState().setTimeframe('1m');
  bridge.configure();
  return { store, bridge };
}
type Context = ReturnType<typeof setup>;

function check(context: Context, survivors: Trade[], lastPage?: Page) {
  const state = context.store.getState();
  assert.equal(state.session?.trades ?? 0, survivors.length, 'incorrect retained study count');
  assert.deepEqual(state.recentTrades.map((row: { native: unknown }) => row.native),
    survivors.slice(-500).reverse(), 'incorrect native tape content or order');
  if (!lastPage) return;
  assert.deepEqual(context.bridge.cursor, lastPage.cursor, 'incorrect exact cursor');
  assert.equal(state.nativeAdmission?.highwater, lastPage.highwater);
  assert.deepEqual(state.displayStatus.retainedTradeInstrumentIds,
    [...new Set(survivors.map(row => row.instrument_id))]);
  assert.equal(state.displayStatus.unknownSideTrades,
    survivors.filter(row => row.trade.taker_side === 'unknown').length);
  assert.equal(state.orderBook?.bids.length, 20);
  assert.equal(state.orderBook?.asks.length, 20);
}
function proof(context: Context) {
  const state = context.store.getState();
  return {
    state_sha256: hash(state),
    domains: Object.fromEntries(Object.entries(state).filter(([, item]) => typeof item !== 'function')
      .map(([key, item]) => [key, hash(item)])),
    cursor: canonical(context.bridge.cursor), scope_revision: canonical(context.bridge.scopeRevision),
    retained_rows: state.session?.trades ?? 0, tape_rows: state.recentTrades.length,
  };
}

function measure(spec: Case) {
  const wall: string[] = [], user: number[] = [], system: number[] = [];
  let expected: { before: ReturnType<typeof proof>; after: ReturnType<typeof proof> } | undefined;
  for (let run = 0; run <= WARM_RUNS; run++) {
    const context = setup();
    for (const input of spec.seed) assert.equal(context.bridge.accept(input), true);
    check(context, spec.before, spec.seed.at(-1));
    const fullProof = run === 0 || run === WARM_RUNS;
    const before = fullProof ? proof(context) : undefined;
    let accepted = true;
    const acceptTargets = () => {
      for (const input of spec.targets) {
        const result = context.bridge.accept(input);
        accepted = result && accepted;
      }
    };
    if (run === 0) {
      acceptTargets(); // One genuinely untimed invocation, then eleven warm trials.
    } else {
      const cpuStart = process.cpuUsage();
      const wallStart = process.hrtime.bigint();
      acceptTargets();
      const elapsed = process.hrtime.bigint() - wallStart;
      const cpu = process.cpuUsage(cpuStart);
      wall.push(String(elapsed));
      user.push(cpu.user);
      system.push(cpu.system);
    }
    assert.equal(accepted, true, 'native target page rejected');
    check(context, spec.after, spec.targets.at(-1));
    if (fullProof) {
      const result = { before: before!, after: proof(context) };
      if (spec.name.startsWith('stable_frontier_book_')) {
        assert.equal(result.after.state_sha256, result.before.state_sha256,
          'stable empty page changed observer state');
      }
      if (run === 0) expected = result;
      else assert.deepEqual(result, expected, 'untimed/final-warm observer state mismatch');
    }
  }
  return {
    retained_before: spec.before.length, retained_after: spec.after.length,
    page_rows: spec.targets.map(input => input.trades.length),
    wall_ns: wall, cpu_user_us: user, cpu_system_us: system, proof: expected!,
  };
}

assert.equal(process.argv.length, 2, 'This benchmark takes no arguments.');
process.stdout.write(`${JSON.stringify({
  warm_runs: WARM_RUNS, untimed_runs: 1,
  unit: 'target burst; setup, seed pages, assertions and digests excluded',
  wall_encoding: 'decimal nanosecond strings', cpu_unit: 'microseconds',
  proof_sampling: 'full observer state before/after untimed and final warm trials; exact count/tape/cursor checks every trial',
  results: Object.fromEntries([...cases()].map(spec => [spec.name, measure(spec)])),
})}\n`);
