// Run from the provisioned checkout's frontend directory:
// node --import tsx ABSOLUTE_SCRIPT [--size=52|10000] [--case=CASE_NAME]
// Module loading, fixtures, proofs and mutation checks are outside timed regions.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpus } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { buildUniverse, searchUniverse } = await import(
  pathToFileURL(resolve('src/market-universe.ts')).href
);

type Asset = { asset_id: string; ticker: string; native_token_id: string | null };
type Listing = {
  instrument_id: string; venue: string; api_family: string; native_symbol: string;
  base: Asset; quote: Asset; settlement: Asset | null; market_type: string;
  tick_size: string; lot_size: string; quantity_unit: string; status: string;
  data_access: string; execution_access: string; metadata_status: string;
  metadata_version: string; inverse: boolean; contract_multiplier: string;
  contract_value_currency: string;
};
type Row = {
  id: string; item: Listing; group: string; cohort: string; label: string;
  searchFields: readonly string[]; symbolFields: readonly string[];
  fragmentFields: readonly string[]; groupCohort: string;
};
type Filters = {
  venue: string; quote: string; market: string; settlement: string;
  availability: '' | 'available' | 'unavailable';
  members: ReadonlySet<string> | null; blocked: ReadonlySet<string>;
};
type Sort = { field: string; descending: boolean; values: ReadonlyMap<string, string> };
type Case = { name: string; run: () => readonly Row[]; request: unknown };

const venues = ['kraken', 'coinbase', 'binance-global', 'hyperliquid', 'bybit'];
const quoteIds: Record<string, string> = {
  USD: 'fiat:USD', USDT: 'tether:USDT', USDC: 'circle:USDC', EUR: 'fiat:EUR', BTC: 'bitcoin',
};
const repeats = 7;
const minimumBatchNs = 25_000_000n;
const maximumIterations = 1_048_576;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function freezeListing(item: Listing): Listing {
  Object.freeze(item.base);
  Object.freeze(item.quote);
  if (item.settlement) Object.freeze(item.settlement);
  return Object.freeze(item);
}

function listing(ticker: string, assetIndex: number, venueIndex: number, quoteTicker: string, quoteIndex: number, perpetual: boolean): Listing {
  const venue = venues[venueIndex]!;
  const market = perpetual ? 'perpetual' : 'spot';
  const api = perpetual ? 'perp' : venue === 'kraken' ? 'spot-v2' : 'spot';
  const native = venue === 'hyperliquid' && !perpetual
    ? `@${assetIndex * 5 + quoteIndex}`
    : venue === 'hyperliquid' && quoteTicker === 'USDC' && perpetual
      ? ticker
      : venue === 'binance-global' || venue === 'bybit'
        ? `${ticker}${quoteTicker}` : `${ticker}/${quoteTicker}`;
  const quote: Asset = { asset_id: quoteIds[quoteTicker]!, ticker: quoteTicker, native_token_id: null };
  const ordinal = assetIndex * 50 + venueIndex * 10 + quoteIndex * 2 + Number(perpetual);
  const candidate = ordinal % 29 === 13;
  const status = ordinal % 23 === 7 ? 'suspended' : candidate ? 'unknown' : 'active';
  // Shared base/quote identities deliberately produce cross-venue cohorts.
  // Some contracts retain distinct economic units even under the same ticker.
  const inverse = perpetual && quoteTicker === 'BTC';
  return freezeListing({
    instrument_id: `${venue}:${api}:${market}:${native}`, venue, api_family: api,
    native_symbol: native,
    base: { asset_id: ticker === 'BTC' ? 'bitcoin' : ticker === 'ETH' ? 'ethereum' : `asset:${ticker}`, ticker, native_token_id: null },
    quote, settlement: perpetual ? (inverse ? { asset_id: 'bitcoin', ticker: 'BTC', native_token_id: null } : { ...quote }) : null,
    market_type: market, tick_size: '0.00000001', lot_size: '0.00001',
    quantity_unit: inverse ? 'contracts' : 'base', status,
    data_access: ordinal % 31 === 11 ? 'unavailable' : candidate ? 'unknown' : 'available',
    execution_access: 'unsupported', metadata_status: candidate ? 'streaming_only' : 'verified',
    metadata_version: 'fixture-1', inverse,
    contract_multiplier: inverse ? '100' : '1', contract_value_currency: inverse ? 'fiat:USD' : '',
  });
}

function fixture(size: number): readonly Listing[] {
  const items: Listing[] = [];
  if (size === 52) {
    for (const [assetIndex, ticker] of ['BTC', 'ETH', 'SOL', 'HYPE', 'kPEPE'].entries()) {
      for (let venue = 0; venue < venues.length; venue++) {
        for (const perpetual of [false, true]) items.push(listing(ticker, assetIndex, venue, 'USDC', 2, perpetual));
      }
    }
    items.push(listing('HYPER', 5, 0, 'USDC', 2, false));
    items.push(listing('WHYPE', 6, 1, 'USDC', 2, false));
  } else {
    const tickers = ['BTC', 'ETH', 'SOL', 'HYPE', 'kPEPE', 'HYPER', 'WHYPE',
      ...Array.from({ length: 193 }, (_, index) => `TOKEN${String(index).padStart(3, '0')}`)];
    for (const [assetIndex, ticker] of tickers.entries()) {
      for (let venue = 0; venue < venues.length; venue++) {
        for (const [quoteIndex, quote] of ['USD', 'USDT', 'USDC', 'EUR', 'BTC'].entries()) {
          for (const perpetual of [false, true]) items.push(listing(ticker, assetIndex, venue, quote, quoteIndex, perpetual));
        }
      }
    }
  }
  // Deterministic non-catalog input order, independent of host RNG or clock.
  let seed = 0x34c0ffee;
  for (let index = items.length - 1; index > 0; index--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const other = seed % (index + 1);
    [items[index], items[other]] = [items[other]!, items[index]!];
  }
  assert.equal(items.length, size);
  assert.equal(new Set(items.map(item => item.instrument_id)).size, size);
  return Object.freeze(items);
}

function orderedProof(rows: readonly Row[], source: ReadonlyMap<string, Listing>) {
  return rows.map(row => {
    assert.equal(row.item, source.get(row.id), 'catalog must retain the original native item');
    return [row.id, row.group, row.cohort, row.label, row.item.native_symbol];
  });
}

function measure(entry: Case, source: ReadonlyMap<string, Listing>) {
  // First invocation is deliberately untimed; the complete ordered proof is retained.
  const first = entry.run();
  const proof = orderedProof(first, source);
  const canonical = JSON.stringify(proof);
  const proofHash = digest(canonical);
  let sink: readonly Row[] = first;
  const batch = (iterations: number) => {
    const cpuStart = process.cpuUsage();
    const wallStart = process.hrtime.bigint();
    for (let index = 0; index < iterations; index++) sink = entry.run();
    const wall = process.hrtime.bigint() - wallStart;
    const cpu = process.cpuUsage(cpuStart);
    return { wall, user: BigInt(cpu.user) * 1000n, system: BigInt(cpu.system) * 1000n };
  };
  for (let index = 0; index < 3; index++) sink = entry.run();
  let iterations = 1;
  while (batch(iterations).wall < minimumBatchNs) {
    assert.ok(iterations < maximumIterations, 'calibration did not reach the minimum timer window');
    iterations *= 2;
  }
  const warm = [];
  for (let sample = 0; sample < repeats; sample++) {
    const timing = batch(iterations);
    // No per-operation clocks, checks, hashes, logging, profiler, or explicit GC.
    const observed = JSON.stringify(orderedProof(sink, source));
    assert.equal(observed, canonical, `${entry.name}: ordered output changed after warming`);
    warm.push({
      iterations,
      wall_ns: timing.wall.toString(),
      cpu_ns: (timing.user + timing.system).toString(),
      cpu_user_ns: timing.user.toString(), cpu_system_ns: timing.system.toString(),
      wall_ns_per_operation: Number(timing.wall) / iterations,
      cpu_ns_per_operation: Number(timing.user + timing.system) / iterations,
      proof_sha256: proofHash,
    });
  }
  return { request: entry.request, first: { timed: false, count: proof.length, ordered_output: proof, sha256: proofHash }, warm };
}

const argumentsByName = new Map<string, string>();
for (const argument of process.argv.slice(2)) {
  const match = /^--(size|case)=(.+)$/.exec(argument);
  assert.ok(match, 'usage: node --import tsx ABSOLUTE_SCRIPT [--size=52|10000] [--case=CASE_NAME]');
  assert.ok(!argumentsByName.has(match[1]!), 'duplicate option');
  argumentsByName.set(match[1]!, match[2]!);
}
const selectedSize = argumentsByName.get('size');
assert.ok(selectedSize === undefined || selectedSize === '52' || selectedSize === '10000', 'size must be 52 or 10000');
const cases: Record<string, unknown> = {};
const fixtures: Record<string, unknown> = {};

for (const size of selectedSize ? [Number(selectedSize)] : [52, 10_000]) {
  const items = fixture(size);
  const sourceSnapshot = JSON.stringify(items);
  const source = new Map(items.map(item => [item.instrument_id, item]));
  // Setup is independent of the catalog-build measurement.
  const rows: readonly Row[] = buildUniverse(items);
  for (const row of rows) {
    Object.freeze(row.searchFields);
    Object.freeze(row.symbolFields);
    Object.freeze(row.fragmentFields);
    Object.freeze(row);
  }
  Object.freeze(rows);
  const rowsSnapshot = JSON.stringify(rows);
  // Adjacent values exceed binary64 precision. Include tiny signed values, zero,
  // decimal lexical traps, exact ties, and absent observations within cohorts.
  const decimalSets = [
    ['9007199254740993.000000000000000002', '9007199254740993.000000000000000001', '-0.000000000000000001', '0'],
    ['10', '2', '-10', '-2'],
    ['0.100000000000000002', '0.100000000000000001', '1.00', '1.0'],
  ];
  const assetOrder = [...new Set(items.map(item => item.base.ticker))].sort();
  const assetRanks = new Map(assetOrder.map((ticker, index) => [ticker, index]));
  const values = new Map<string, string>();
  for (const item of items) {
    const venueIndex = venues.indexOf(item.venue);
    const decimal = decimalSets[assetRanks.get(item.base.ticker)! % decimalSets.length]![venueIndex];
    if (decimal !== undefined) values.set(item.instrument_id, decimal);
  }
  const members = new Set(items.filter(item => item.base.ticker === 'HYPE' || item.base.ticker === 'BTC' || item.base.ticker === 'ETH').map(item => item.instrument_id));
  const blocked = new Set(['bybit']);
  const filters: Filters = Object.freeze({ venue: '', quote: '', market: '', settlement: '', availability: '', members: null, blocked: new Set<string>() });
  const market: Sort = Object.freeze({ field: 'market', descending: false, values: new Map<string, string>() });
  const frozenAscending: Sort = Object.freeze({ field: 'mid', descending: false, values });
  const frozenDescending: Sort = Object.freeze({ field: 'mid', descending: true, values });
  const filtered: Filters = Object.freeze({ ...filters, quote: 'circle:USDC', market: 'perpetual', settlement: 'circle:USDC', availability: 'available', members, blocked });
  const exact = items.find(item => item.base.ticker === 'HYPE' && item.venue === 'hyperliquid' && item.market_type === 'spot' && item.quote.ticker === 'USDC')!;
  const entries: Case[] = [{ name: 'catalog_build', run: () => buildUniverse(items), request: { operation: 'buildUniverse' } }];
  function query(name: string, text: string, chosenFilters = filters, chosenSort = market) {
    entries.push({
      name, run: () => searchUniverse(rows, text, chosenFilters, chosenSort),
      request: {
        operation: 'searchUniverse', query: text,
        filters: { ...chosenFilters, members: chosenFilters.members === null ? null : [...chosenFilters.members].sort(), blocked: [...chosenFilters.blocked].sort() },
        sort: { field: chosenSort.field, descending: chosenSort.descending, snapshot: chosenSort.values === values ? 'measured_values' : null },
      },
    });
  }
  query('browse', '');
  query('typed_prefix_h', 'H');
  query('typed_prefix_hy', 'HY');
  query('typed_prefix_hyp', 'HYP');
  query('typed_hype', 'HYPE');
  query('exact_native_id', exact.instrument_id);
  query('exact_native_symbol', exact.native_symbol);
  query('exact_asset_id', exact.base.asset_id);
  query('multi_term', 'hyperliquid HYPE spot');
  query('multi_term_separators', 'binance global BTC/USDC spot');
  query('filtered', '', filtered);
  query('filtered_venue', '', Object.freeze({ ...filtered, venue: 'hyperliquid' }));
  query('unavailable', '', Object.freeze({ ...filters, availability: 'unavailable', blocked }));
  query('frozen_sort_ascending', '', filters, frozenAscending);
  query('frozen_sort_descending', '', filters, frozenDescending);
  query('filtered_frozen_ascending', '', filtered, frozenAscending);
  query('filtered_frozen_descending', '', filtered, frozenDescending);
  query('ranked_frozen_descending', 'HYPE', filters, frozenDescending);
  query('market_descending', '', filters, Object.freeze({ ...market, descending: true }));
  query('miss', 'NO_SUCH_MARKET_7Q9');
  const selectedCase = argumentsByName.get('case');
  assert.ok(selectedCase === undefined || entries.some(entry => entry.name === selectedCase), 'unknown case name');
  const collectionSnapshot = () => JSON.stringify({
    values: [...values], members: [...members], blocked: [...blocked],
    filtersBlocked: [...filters.blocked], marketValues: [...market.values],
  });
  const collectionsBefore = collectionSnapshot();
  const prefix = size === 52 ? 'representative_52' : 'stress_10000';
  fixtures[prefix] = {
    count: items.length, input_sha256: digest(sourceSnapshot),
    venues, browse_groups: new Set(rows.map(row => row.group)).size,
    economic_cohorts: new Set(rows.map(row => row.cohort)).size,
    measured_values: [...values].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
    proof_columns: ['id', 'group', 'cohort', 'label', 'native_symbol'],
  };
  for (const entry of entries) {
    if (selectedCase !== undefined && selectedCase !== entry.name) continue;
    cases[`${prefix}.${entry.name}`] = measure(entry, source);
    assert.equal(JSON.stringify(items), sourceSnapshot, 'source instruments mutated');
    assert.equal(JSON.stringify(rows), rowsSnapshot, 'source catalog mutated');
    assert.equal(collectionSnapshot(), collectionsBefore, 'frozen sort or filter snapshot mutated');
  }
}

process.stdout.write(`${JSON.stringify({
  metadata: {
    protocol: 'catalog-wall-cpu-v1', fixture_revision: 1,
    module: 'src/market-universe.ts', node: process.version, v8: process.versions.v8,
    platform: process.platform, arch: process.arch, cpu_model: cpus()[0]?.model ?? null,
    repeats, minimum_calibration_wall_ns: minimumBatchNs.toString(),
    first_call: 'untimed complete ordered proof',
    timing: 'warm sequential batches; totals in integer nanosecond strings; divide by iterations',
    cpu_clock: 'process.cpuUsage (microsecond resolution converted to nanoseconds)',
    warmup: 'three untimed calls then doubled calibration batches, excluded from samples',
    instrumentation: 'none inside operation loops; no profiler or explicit GC',
    source_unchanged: true, fixtures,
  },
  cases,
})}\n`);
