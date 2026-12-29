import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latestExecution, parseStudy, studyAt, STUDY_END_MS, STUDY_REVISION, STUDY_START_MS } from './history/study-model.ts';
import { createStudyClock, rebaseStudyClock, studyClockAt, studyClockFrame } from './history/study-clock.ts';

for (const hz of [60, 120, 144]) {
  for (const speed of [1, 2, 4, 8, 16]) {
    test(`historical clock retains fractional time over 10s at ${hz}Hz and ${speed}x`, () => {
      const clock = createStudyClock(STUDY_START_MS, 0, speed);
      let cursor = STUDY_START_MS;
      for (let frame = 1; frame <= hz * 10; frame++) {
        const now = Math.round(frame * 1000 / hz * 10) / 10;
        const next = studyClockFrame(clock, now, cursor, STUDY_END_MS);
        const expected = STUDY_START_MS + Math.floor(now * speed);
        assert.equal(Number.isInteger(next), true);
        assert.ok(next >= cursor);
        assert.ok(next <= expected);
        assert.ok(expected - next < 50);
        if (next !== cursor) {
          assert.ok(next - cursor >= 50);
          assert.equal(next, expected);
        }
        cursor = next;
      }
      assert.equal(studyClockAt(clock, 10_000, STUDY_END_MS), STUDY_START_MS + 10_000 * speed);
      // Pausing flushes the final sub-paint interval without losing fractional progress.
      const paused = rebaseStudyClock(clock, 10_000, 0, STUDY_END_MS);
      assert.equal(paused.atMs, STUDY_START_MS + 10_000 * speed);
      assert.equal(studyClockAt(paused, 20_000, STUDY_END_MS), paused.atMs);
    });
  }
}

test('historical paints tolerate early, duplicate and irregular browser timestamps without drift', () => {
  const clock = createStudyClock(STUDY_START_MS, 200, 4);
  let cursor = STUDY_START_MS;
  for (const now of [190, 195, 200, 200.1, 211.3, 212.4, 220.9, 220.9, 500.25, 520.8, 2700.7, 10_200]) {
    const next = studyClockFrame(clock, now, cursor, STUDY_END_MS);
    assert.ok(next >= cursor);
    assert.ok(next <= STUDY_START_MS + Math.floor(Math.max(0, now - 200) * 4));
    if (next !== cursor) assert.ok(next - cursor >= 50);
    cursor = next;
  }
  assert.equal(cursor, STUDY_START_MS + 40_000);
  assert.equal(studyClockFrame(clock, 199, cursor, STUDY_END_MS), cursor);
});

test('pause and resume retain unpainted fractions but do not charge paused wall time', () => {
  let clock = createStudyClock(STUDY_START_MS, 0, 4);
  assert.equal(studyClockFrame(clock, 10.125, STUDY_START_MS, STUDY_END_MS), STUDY_START_MS);
  clock = rebaseStudyClock(clock, 10.125, 0, STUDY_END_MS);
  assert.equal(clock.atMs, STUDY_START_MS + 40);
  assert.equal(studyClockAt(clock, 999, STUDY_END_MS), STUDY_START_MS + 40);
  clock = rebaseStudyClock(clock, 1000, 4, STUDY_END_MS);
  assert.equal(studyClockAt(clock, 999, STUDY_END_MS), STUDY_START_MS + 40);
  assert.equal(studyClockAt(clock, 1000.125, STUDY_END_MS), STUDY_START_MS + 41);
  assert.equal(studyClockFrame(clock, 1012.375, clock.atMs, STUDY_END_MS), STUDY_START_MS + 90);
});

test('speed changes settle the old rate and carry fractions into the new rate', () => {
  let clock = createStudyClock(STUDY_START_MS, 100, 4);
  clock = rebaseStudyClock(clock, 112.625, 8, STUDY_END_MS);
  assert.equal(clock.atMs, STUDY_START_MS + 50);
  assert.equal(studyClockAt(clock, 112.6875, STUDY_END_MS), STUDY_START_MS + 51);
  clock = rebaseStudyClock(clock, 112.6875, 2, STUDY_END_MS);
  assert.equal(studyClockAt(clock, 113.1875, STUDY_END_MS), STUDY_START_MS + 52);
  clock = rebaseStudyClock(clock, 113.1875, 0, STUDY_END_MS);
  clock = rebaseStudyClock(clock, 200, 0, STUDY_END_MS);
  clock = rebaseStudyClock(clock, 300, 16, STUDY_END_MS);
  assert.equal(studyClockAt(clock, 300.125, STUDY_END_MS), STUDY_START_MS + 54);
});

test('explicit seeks discard pre-seek pending time and fractions even at the same playhead', () => {
  for (const target of [STUDY_START_MS, STUDY_START_MS + 1000, STUDY_START_MS + 2000]) {
    let clock = createStudyClock(STUDY_START_MS + 1000, 0, 4);
    assert.equal(studyClockFrame(clock, 10.125, clock.atMs, STUDY_END_MS), clock.atMs);
    clock = createStudyClock(target, 10.125, 4);
    assert.equal(studyClockAt(clock, 10, STUDY_END_MS), target);
    assert.equal(studyClockAt(clock, 10.25, STUDY_END_MS), target);
    assert.equal(studyClockFrame(clock, 22.5, target, STUDY_END_MS), target);
    assert.equal(studyClockFrame(clock, 22.625, target, STUDY_END_MS), target + 50);
    const pausedSeek = createStudyClock(target, 30, 0);
    assert.equal(studyClockAt(pausedSeek, 10_000, STUDY_END_MS), target);
  }
});

test('terminal partial paints cap exactly and replay starts with a fresh clock', () => {
  let clock = createStudyClock(STUDY_END_MS - 20, 100, 4);
  assert.equal(studyClockFrame(clock, 104.875, clock.atMs, STUDY_END_MS), clock.atMs);
  assert.equal(studyClockFrame(clock, 105, clock.atMs, STUDY_END_MS), STUDY_END_MS);
  assert.equal(studyClockFrame(clock, 100_000, STUDY_END_MS, STUDY_END_MS), STUDY_END_MS);
  clock = rebaseStudyClock(clock, 100_000, 0, STUDY_END_MS);
  assert.equal(clock.atMs, STUDY_END_MS);
  clock = createStudyClock(STUDY_START_MS, 100_001, 4);
  assert.equal(studyClockFrame(clock, 100_000, STUDY_START_MS, STUDY_END_MS), STUDY_START_MS);
  assert.equal(studyClockFrame(clock, 100_013.5, STUDY_START_MS, STUDY_END_MS), STUDY_START_MS + 50);
});

type MutableLevel = [price: string, size: string, count: number];
type MutableBook = [timeMs: number, block: string, bids: MutableLevel[], asks: MutableLevel[]];
type MutableTrade = [timeMs: number, side: string, price: string, size: string];
type MutableBar = [timeMs: number, open: string, high: string, low: string, close: string, volume: string];
interface MutableMarket {
  symbol: string;
  quote: string;
  candles: MutableBar[];
  books: MutableBook[];
  trades: MutableTrade[];
}
interface MutableStudy {
  revision: string;
  startMs: number;
  endMs: number;
  markets: MutableMarket[];
}
const minute = 60_000;
const pairs = [
  ['BTC', 'USDT'], ['ETH', 'USDT'], ['SOL', 'USDT'],
  ['HYPE', 'USDC'], ['AAVE', 'USDT'], ['PENDLE', 'USDT'],
];
const candleStart = Date.UTC(2026, 10, 17, 0, 40);
const lastCandle = Date.UTC(2026, 10, 17, 4, 9);

function source(): MutableStudy {
  return { revision: STUDY_REVISION, startMs: STUDY_START_MS, endMs: STUDY_END_MS,
    markets: pairs.map(([symbol, quote]) => ({ symbol, quote, candles: [], books: [], trades: [] })) };
}

function fixture() {
  const study = source();
  const btc = study.markets[0]!;
  btc.candles.push(
    [candleStart, '100.000000000000000001', '101', '99', '100.5', '0'],
    [lastCandle, '101', '102', '100', '101.5', '1.000000000000000001'],
  );
  btc.books.push(
    [STUDY_START_MS, '900719925474099312345',
      [['100.000000000000000001', '0.100000000000000001', 2], ['99', '0.2', 1]],
      [['100.000000000000000004', '0.000000000000000002', 1], ['101', '0.3', 3]]],
    [STUDY_START_MS + 120_000, '900719925474099312346', [['100', '1', 1]], [['101', '2', 1]]],
  );
  btc.trades.push(
    [STUDY_START_MS + 1_100, 'buy', '100.000000000000000001', '0.100000000000000001'],
    [STUDY_START_MS + 1_100, 'sell', '100.000000000000000001', '0.000000000000000002'],
    [STUDY_START_MS + 1_900, 'buy', '100.01', '0.000000000000000003'],
    [STUDY_START_MS + 120_000, 'sell', '100.02', '0.2'],
  );
  return study;
}

function parse(value: MutableStudy) { return parseStudy(JSON.stringify(value)); }

test('historical clock never rounds a fractional epoch forward into future source samples', () => {
  const clock = createStudyClock(STUDY_START_MS, 0, 1);
  const before = studyClockAt(clock, 1099.99999, STUDY_END_MS);
  assert.equal(before, STUDY_START_MS + 1099);
  const market = parse(fixture()).markets[0]!;
  assert.equal(studyAt(market, before).trades.length, 0);
  assert.equal(studyAt(market, studyClockAt(clock, 1100, STUDY_END_MS)).trades.length, 2);
});

test('as-of selection cannot borrow an unclosed candle, future book, or crossed fill', () => {
  const market = parse(fixture()).markets[0]!;
  const before = studyAt(market, STUDY_START_MS + 1_099);
  assert.equal(before.candles.length, 1);
  assert.equal(before.candles[0]!.start_ns, (BigInt(candleStart) * 1_000_000n).toString());
  assert.equal(before.candles[0]!.end_ns, (BigInt(candleStart + minute) * 1_000_000n).toString());
  assert.equal(before.candles[0]!.closed, true);
  assert.equal(before.trades.length, 0);
  assert.deepEqual(before.flow, []);
  assert.equal(before.book?.[1], '900719925474099312345');
  const during = studyAt(market, STUDY_START_MS + 119_999);
  assert.equal(during.book, before.book);
  assert.equal(during.candles.length, 1);
  assert.equal(during.trades.length, 3);
  const later = studyAt(market, STUDY_START_MS + 120_000);
  assert.equal(later.book?.[1], '900719925474099312346');
  assert.equal(later.trades.length, 4);
  assert.equal(studyAt(market, lastCandle + minute - 1).candles.length, 1);
  const closed = studyAt(market, lastCandle + minute);
  assert.equal(closed.candles.length, 2);
  assert.equal(closed.candles[1]!.start_ns, (BigInt(lastCandle) * 1_000_000n).toString());
  assert.equal(closed.candles[1]!.volume, '1.000000000000000001');
});

test('exact midpoint, spread, sizes and UTC one-second signed flow retain source precision', () => {
  const market = parse(fixture()).markets[0]!;
  const first = studyAt(market, STUDY_START_MS + 1_100);
  assert.equal(first.mid, '100.0000000000000000025');
  assert.equal(first.spread, '0.000000000000000003');
  assert.equal(first.bidTotal, '0.300000000000000001');
  assert.equal(first.askTotal, '0.300000000000000002');
  assert.equal(first.trades.length, 2);
  assert.deepEqual(first.trades.map(row => row[1]), ['buy', 'sell']);
  assert.deepEqual(first.flow, [{ timeMs: STUDY_START_MS + 1_000,
    buy: '0.100000000000000001', sell: '0.000000000000000002',
    delta: '0.099999999999999999', cumulative: '0.099999999999999999' }]);
  const endOfSecond = studyAt(market, STUDY_START_MS + 1_900);
  assert.equal(endOfSecond.flow[0]!.delta, '0.100000000000000002');
  const gap = studyAt(market, STUDY_START_MS + 119_999);
  assert.equal(gap.flow.length, 1);
  assert.equal(gap.flow[0]!.timeMs, STUDY_START_MS + 1_000);
  const next = studyAt(market, STUDY_START_MS + 120_000);
  assert.equal(next.flow.length, 2);
  assert.deepEqual(next.flow[1], { timeMs: STUDY_START_MS + 120_000, buy: '0', sell: '0.2',
    delta: '-0.2', cumulative: '-0.099999999999999998' });
  assert.equal(next.mid, '100.5');
});

test('identity, pinned revision and native strings remain distinct and input-safe', () => {
  const study = parse(fixture());
  assert.deepEqual(study.markets.map(row => [row.symbol, row.quote]), pairs);
  const market = study.markets[0]!;
  const first = studyAt(market, STUDY_START_MS + 1_100);
  const again = studyAt(market, STUDY_START_MS + 1_150);
  assert.equal(first.trades, again.trades);
  assert.equal(first.flow, again.flow);
  assert.equal(first.candles, again.candles);
  assert.notEqual(first.trades[0], first.trades[1]);
  assert.equal(first.trades[0]![2], first.trades[1]![2]);
  assert.equal(first.book?.[1], '900719925474099312345');
  assert.equal(first.book, market.books[0]);
  assert.equal(Object.isFrozen(study.markets), true);
  assert.equal(Object.isFrozen(market.books[0]![2][0]), true);
  assert.equal(Object.isFrozen(first.trades), true);
  assert.equal(Object.isFrozen(first.flow), true);
  assert.equal(Object.isFrozen(first.candles[0]), true);
  assert.equal(market.candles[0]![1], '100.000000000000000001');
  const tampered = fixture();
  tampered.revision = '0'.repeat(40);
  assert.throws(() => parse(tampered), /pin/);
  const wrongScope = fixture();
  wrongScope.markets[3]!.quote = 'USDT';
  assert.throws(() => parse(wrongScope), /identity/);
});

test('sparse native samples are not interpolated, even when bars and books are absent', () => {
  const study = source();
  study.markets[0]!.trades.push([STUDY_START_MS + 240_000 - 1, 'sell', '1', '2']);
  const market = parse(study).markets[0]!;
  const before = studyAt(market, STUDY_START_MS + 239_998);
  assert.equal(before.book, null);
  assert.equal(before.mid, null);
  assert.equal(before.candles.length, 0);
  assert.deepEqual(before.flow, []);
  const last = studyAt(market, STUDY_START_MS + 239_999);
  assert.equal(last.flow.length, 1);
  assert.equal(last.flow[0]!.cumulative, '-2');
  assert.equal(last.flow[0]!.timeMs, STUDY_START_MS + 239_000);
});

test('latest mixed timestamp group is permutation invariant without reordering or revealing future fills', () => {
  const timeMs = Date.UTC(2026, 10, 17, 4, 8, 13, 950);
  const tied: MutableTrade[] = [
    [timeMs, 'sell', '64930', '0.01232'],
    [timeMs, 'buy', '64931', '0.02802'],
  ];
  const expected = { kind: 'group', timeMs, count: 2, buy: '0.02802', sell: '0.01232', vwap: '64930.694' };
  let flow: unknown;
  for (const rows of [tied, [...tied].reverse()]) {
    const input = source();
    input.markets[0]!.trades = [
      [timeMs - 1, 'buy', '64929', '0.1'],
      ...rows,
      [timeMs + 1, 'sell', '1', '999'],
      [timeMs + 1, 'buy', '999999', '999'],
    ];
    const market = parse(input).markets[0]!;
    const before = studyAt(market, timeMs - 1);
    assert.deepEqual(latestExecution(before.trades), { kind: 'print', print: market.trades[0] });
    const at = studyAt(market, timeMs);
    assert.deepEqual(latestExecution(at.trades), expected);
    assert.deepEqual(at.trades.slice(1), rows);
    if (flow) assert.deepEqual(at.flow, flow);
    flow = at.flow;
    studyAt(market, timeMs + 1);
    assert.deepEqual(latestExecution(studyAt(market, timeMs).trades), expected);
    assert.equal(latestExecution(studyAt(market, timeMs - 2).trades), null);
    assert.deepEqual(market.trades, input.markets[0]!.trades);
  }
});

test('same-side timestamp groups retain exact sizes, with no invented final print or rounded zero price', () => {
  const timeMs = STUDY_START_MS + 1000;
  const input = source();
  const rows: MutableTrade[] = [
    [timeMs, 'buy', '100.000000000000000001', '0.100000000000000001'],
    [timeMs, 'buy', '100.000000000000000001', '0.000000000000000002'],
    [timeMs, 'buy', '100.000000000000000001', '0.000000000000000003'],
  ];
  for (const order of [rows, [...rows].reverse(), [rows[1]!, rows[2]!, rows[0]!]]) {
    input.markets[0]!.trades = order;
    assert.deepEqual(latestExecution(studyAt(parse(input).markets[0]!, timeMs).trades), {
      kind: 'group', timeMs, count: 3, buy: '0.100000000000000006', sell: '0', vwap: '100',
    });
  }
  const tiny = `0.${'0'.repeat(39)}1`;
  input.markets[0]!.trades = [[timeMs, 'sell', tiny, tiny], [timeMs, 'sell', tiny, tiny]];
  assert.deepEqual(latestExecution(studyAt(parse(input).markets[0]!, timeMs).trades), {
    kind: 'group', timeMs, count: 2, buy: '0', sell: `0.${'0'.repeat(39)}2`, vwap: '1e-40',
  });
});

test('latest unique execution preserves its exact side, price and size, and absence remains unavailable', () => {
  const input = fixture();
  const market = parse(input).markets[0]!;
  assert.equal(latestExecution(studyAt(market, STUDY_START_MS).trades), null);
  assert.deepEqual(latestExecution(studyAt(market, STUDY_START_MS + 1900).trades), {
    kind: 'print', print: market.trades[2],
  });
  assert.deepEqual(latestExecution(studyAt(market, STUDY_END_MS).trades), {
    kind: 'print', print: market.trades[3],
  });
  assert.equal(latestExecution(studyAt(parse(source()).markets[0]!, STUDY_END_MS).trades), null);
});

test('invalid time bounds, decimals, ranges, ordering and non-book identities reject the whole extract', () => {
  const invalid: Array<[string, (study: MutableStudy) => void]> = [
    ['timestamp', study => { study.markets[0]!.trades[0]![0] = STUDY_END_MS + 1; }],
    ['timestamp', study => { study.markets[0]!.books[0]![0] = NaN; }],
    ['Unaligned', study => { study.markets[0]!.candles[0]![0] = candleStart + 1; }],
    ['timestamp', study => { study.markets[0]!.candles[1]![0] = lastCandle + minute; }],
    ['candle', study => { study.markets[0]!.candles[1]![0] = candleStart; }],
    ['OHLCV', study => { study.markets[0]!.candles[0]![2] = '99.5'; }],
    ['decimal', study => { study.markets[0]!.candles[0]![5] = '-0.1'; }],
    ['decimal', study => { study.markets[0]!.trades[0]![3] = '1e-3'; }],
    ['decimal', study => { study.markets[0]!.books[0]![2][0][0] = '0.00000000000000000000000000000000000000001'; }],
    ['quantity', study => { study.markets[0]!.books[0]![2][0][1] = '0'; }],
    ['ordered', study => { study.markets[0]!.books[0]![2][1][0] = '101'; }],
    ['book', study => { study.markets[0]!.books[0]![3][0][0] = '100.000000000000000001'; }],
    ['count', study => { study.markets[0]!.books[0]![2][0][2] = 0; }],
    ['levels', study => { study.markets[0]!.books[0]![3] = []; }],
    ['Regressing', study => { study.markets[0]!.trades[1]![0] = STUDY_START_MS; }],
    ['sample', study => { study.markets[0]!.books[1]![0] = STUDY_START_MS; }],
    ['side', study => { study.markets[0]!.trades[0]![1] = 'unknown'; }],
  ];
  for (const [message, corrupt] of invalid) {
    const study = fixture();
    corrupt(study);
    assert.throws(() => parse(study), new RegExp(message));
  }
  const extra = fixture() as MutableStudy & { privateAccount?: string };
  extra.privateAccount = 'should never be a study field';
  assert.throws(() => parse(extra), /fields/);
  assert.throws(() => studyAt(parse(fixture()).markets[0]!, STUDY_END_MS + 1), /timestamp/);
});
