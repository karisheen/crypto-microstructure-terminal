import type { Instrument } from './api';
import { venueLabel } from './format';
import { selectableInstrument } from './instrument-metadata';
import { compareDecimal } from './quote-model';

export interface UniverseRow {
  id: string;
  item: Instrument;
  cohort: string;
  /** A browsing label only, never an assertion of economic equivalence. */
  group: string;
  label: string;
  searchFields: readonly string[];
  symbolFields: readonly string[];
  fragmentFields: readonly string[];
  groupCohort: string;
}

// Keep the picker's separator semantics, but normalize catalog fields only once.
const normalize = (value: string) => value.toLowerCase().replace(/[\s/_:.-]+/g, '');
const textOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function marketOrder(a: UniverseRow, b: UniverseRow): number {
  return textOrder(a.group, b.group) || textOrder(a.cohort, b.cohort) || textOrder(a.id, b.id);
}

function reverseMarketOrder(a: UniverseRow, b: UniverseRow): number {
  return marketOrder(b, a);
}

function addSymbol(fields: string[], value: string): void {
  if (!value) return;
  const field = normalize(value);
  if (!fields.includes(field)) fields.push(field);
}

function addSearchField(fields: string[], value: string): void {
  const lower = value.toLowerCase();
  const compact = lower.replace(/[\s/_:.-]+/g, '');
  if (!fields.includes(compact)) fields.push(compact);
  if (lower === compact) return;
  for (const word of lower.split(/[\s/_:.-]+/)) {
    if (word && !fields.includes(word)) fields.push(word);
  }
}

function searchRank(row: UniverseRow, exact: string, compact: string, terms: readonly string[]): number {
  if (row.id === exact) return 0;
  if (row.symbolFields.includes(compact)) return 1;
  let substring = false;
  for (const field of row.fragmentFields) {
    const position = field.indexOf(compact);
    if (position === 0) return 2;
    if (position > 0) substring = true;
  }
  if (substring || row.searchFields.includes(compact)) return 3;
  // A single normalized term has already exhausted both kinds of fields.
  if (terms.length < 2) return -1;
  for (const term of terms) {
    if (row.searchFields.includes(term)) continue;
    let matched = false;
    for (const field of row.fragmentFields) {
      if (field.includes(term)) {
        matched = true;
        break;
      }
    }
    if (!matched) return -1;
  }
  return 3;
}

/** Build on catalog changes, not quote frames or age ticks. Keeps native objects intact. */
export function buildUniverse(instruments: readonly Instrument[]): UniverseRow[] {
  const rows = instruments.map((item): UniverseRow => {
    const cohort = JSON.stringify([item.base.asset_id, item.quote.asset_id, item.market_type, item.settlement?.asset_id ?? '',
      item.inverse ?? false, item.contract_multiplier ?? '', item.contract_value_currency ?? '', item.quantity_unit]);
    const fragmentFields: string[] = [];
    addSymbol(fragmentFields, item.native_symbol);
    addSymbol(fragmentFields, item.base.ticker);
    addSymbol(fragmentFields, item.quote.ticker);
    addSymbol(fragmentFields, item.settlement?.ticker ?? '');
    const symbolFields = fragmentFields.slice();
    addSymbol(symbolFields, item.base.asset_id);
    addSymbol(symbolFields, item.quote.asset_id);
    addSymbol(symbolFields, item.settlement?.asset_id ?? '');
    // IDs match as a whole; venue and product words match as words, never as
    // ticker prefixes (e.g. HYPE must not match Hyperliquid).
    const searchFields = [normalize(item.instrument_id)];
    addSearchField(searchFields, item.venue);
    addSearchField(searchFields, venueLabel(item.venue));
    addSearchField(searchFields, item.api_family);
    addSearchField(searchFields, item.market_type);
    return {
      id: item.instrument_id, item, cohort, group: item.base.ticker, label: item.native_symbol,
      symbolFields, fragmentFields, searchFields,
      groupCohort: JSON.stringify([item.base.ticker, cohort]),
    };
  });
  // The same browse-group/cohort order needs no intermediate picker groups.
  return rows.sort(marketOrder);
}

type UniverseFilters = {
  venue: string;
  quote: string;
  market: string;
  settlement: string;
  availability: '' | 'available' | 'unavailable';
  members: ReadonlySet<string> | null;
  blocked: ReadonlySet<string>;
};
type UniverseSort = { field: string; descending: boolean; values: ReadonlyMap<string, string> };

/** Search metadata only. Values are the caller's explicit measured-sort snapshot. */
export function searchUniverse(rows: readonly UniverseRow[], query: string, filters: UniverseFilters, sort: UniverseSort): UniverseRow[] {
  const exact = query.trim();
  const lower = exact.toLowerCase();
  const compact = lower.replace(/[\s/_:.-]+/g, '');
  const terms = compact !== lower ? lower.split(/[\s/_:.-]+/).filter(Boolean) : [];
  const marketSort = !sort.field || sort.field === 'market';
  if (!compact && !filters.venue && !filters.quote && !filters.market && !filters.settlement &&
    !filters.availability && filters.members === null && marketSort && !sort.descending) return rows.slice();

  const results: UniverseRow[] = [];
  let uniformRank = -1;
  let ranks: Map<UniverseRow, number> | null = null;
  for (const row of rows) {
    const item = row.item;
    if (filters.venue && item.venue !== filters.venue || filters.quote && item.quote.asset_id !== filters.quote ||
      filters.market && item.market_type !== filters.market || filters.settlement && item.settlement?.asset_id !== filters.settlement ||
      filters.members !== null && !filters.members.has(row.id)) continue;
    if (filters.availability) {
      const available = selectableInstrument(item) && !filters.blocked.has(item.venue);
      if (available !== (filters.availability === 'available')) continue;
    }
    const rank = compact ? searchRank(row, exact, compact, terms) : 0;
    if (rank < 0) continue;
    if (ranks) ranks.set(row, rank);
    else if (uniformRank < 0) uniformRank = rank;
    else if (rank !== uniformRank) {
      ranks = new Map();
      for (const previous of results) ranks.set(previous, uniformRank);
      ranks.set(row, rank);
    }
    results.push(row);
  }
  if (results.length < 2) return results;
  if (!ranks && marketSort) {
    return results.sort(sort.descending ? reverseMarketOrder : marketOrder);
  }
  // Uniform relevance needs neither per-row ranks nor group/cohort minima.
  const groups = ranks ? new Map<string, number>() : null;
  const cohorts = ranks ? new Map<string, number>() : null;
  if (ranks && groups && cohorts) {
    for (const row of results) {
      const rank = ranks.get(row)!;
      const groupRank = groups.get(row.group);
      if (groupRank === undefined || rank < groupRank) groups.set(row.group, rank);
      const cohortRank = cohorts.get(row.groupCohort);
      if (cohortRank === undefined || rank < cohortRank) cohorts.set(row.groupCohort, rank);
    }
  }
  const direction = sort.descending ? -1 : 1;
  results.sort((a, b) => {
    // Relevance chooses the first browse group and cohort; neither is split apart.
    if (a.group !== b.group) return (groups ? groups.get(a.group)! - groups.get(b.group)! : 0) ||
      textOrder(a.group, b.group) * (marketSort ? direction : 1);
    if (a.cohort !== b.cohort) return (cohorts ? cohorts.get(a.groupCohort)! - cohorts.get(b.groupCohort)! : 0) ||
      textOrder(a.cohort, b.cohort) * (marketSort ? direction : 1);
    const relevance = ranks ? ranks.get(a)! - ranks.get(b)! : 0;
    if (relevance) return relevance;
    if (!marketSort) {
      const left = sort.values.get(a.id), right = sort.values.get(b.id);
      // Missing observations stay last in either direction, never become zero.
      if (left === undefined || right === undefined) {
        if (left !== right) return left === undefined ? 1 : -1;
      } else {
        const measured = compareDecimal(left, right);
        if (measured) return measured * direction;
      }
    }
    return textOrder(a.id, b.id) * (marketSort ? direction : 1);
  });
  return results;
}
