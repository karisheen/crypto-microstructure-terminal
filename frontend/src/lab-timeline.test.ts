import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Timeline } from './lab/Timeline.tsx';
import { StudyFlow } from './history/StudyFlow.tsx';
import { ProjectionSurface } from './ProjectionSurface.tsx';
import { analyze } from './lab/model.ts';
import type { Bin, Print, Series } from './lab/model';
import { studySeries } from './lab/sources.ts';
import { parseStudy, studyAt, STUDY_START_MS } from './history/study-model.ts';
import type { StudyMarket } from './history/study-model';

const NS = 1_000_000_000n;
function print(second: number, size = '1', side: Print['side'] = 'buy', price = '100', segment = 'a'): Print {
  return { t: BigInt(second) * NS, size, side, price, segment };
}
function series(prints: readonly Print[], overrides: Partial<Series> = {}): Series {
  return { key: 'fixture', symbol: 'BTC', quote: 'USD', source: 'Authored observed flow', basis: 'utc',
    start: 0n, end: 80n * NS, prints, books: [], warnings: [], step: null, ...overrides };
}
function render(input: Series, bins: readonly Bin[], selected: Bin = bins.at(-1)!): string {
  return renderToStaticMarkup(createElement(Timeline, { series: input, bins, selected,
    onSelect: () => assert.fail('Rendering cannot change the selected interval') }));
}
const entities: Readonly<Record<string, string>> = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': "'",
};
function decode(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#x27);/g, entity => entities[entity]!);
}
function titles(html: string): string[] {
  return [...html.matchAll(/<title>(.*?)<\/title>/gs)].map(match => decode(match[1]!));
}
function valueText(html: string): string {
  const value = html.match(/aria-valuetext="([^"]*)"/);
  assert.ok(value, 'The actual slider must expose interval evidence');
  return decode(value[1]!);
}

test('rendered timeline titles and accessible readout retain clipped CVD origin, exact quantities and response benchmarks', () => {
  const input = series([print(4, '2'), print(8, '1', 'buy', '101'), print(11, '1', 'buy', '101')],
    { start: 3_125_000_000n, end: 20n * NS });
  const bins = analyze(input, 10);
  const html = render(input, bins, bins[0]!);
  const actualTitles = titles(html);
  assert.match(actualTitles[0]!, /requested interval 00:00:00–00:00:10 UTC/);
  assert.match(actualTitles[0]!, /CVD since 00:00:03\.125 UTC · partial start/);
  assert.ok(actualTitles.some(title => title.includes('known-side delta +3; CVD 3; CVD since 00:00:03.125 UTC · partial start; volume 3 base; buy 3; sell 0; unknown 0')));
  assert.ok(actualTitles.includes('3 base units · local-range linear axis, not zero-based'));
  const readout = valueText(html);
  assert.match(readout, /In-bin response \(first → last exact timestamp-group VWAP\): \+100\.0000 bp/);
  assert.match(readout, /Event VWAP → next VWAP: Unavailable; Final group → next VWAP: Unavailable/);
  assert.match(readout, /Final group age: 2\.000s \(2000000000 ns\) to exclusive cutoff/);
  assert.match(readout, /Both next-interval comparisons are withheld until the event and immediately next interval are closed/);
  assert.match(readout, /In-bin response may describe a partial interval/);
  assert.match(html, /class="flow-timeline-accumulation"[^>]*>CVD since 00:00:03\.125 UTC · partial start/);
});

test('timeline exposes both closed next-interval benchmarks and preserves signed sub-display responses', () => {
  const input = series([print(1, '1', 'buy', '1000000'), print(9, '1', 'buy', '1000000.001'),
    print(11, '1', 'buy', '1000000.001')], { end: 20n * NS });
  const bins = analyze(input, 10);
  const readout = valueText(render(input, bins, bins[0]!));
  assert.match(readout, /In-bin response \(first → last exact timestamp-group VWAP\): \+<0\.0001 bp/);
  assert.match(readout, /Event VWAP → next VWAP: \+<0\.0001 bp; Final group → next VWAP: 0\.0000 bp/);
  const pending = { ...input, end: 20n * NS - 1n };
  const pendingBins = analyze(pending, 10);
  assert.match(valueText(render(pending, pendingBins, pendingBins[0]!)), /Event VWAP → next VWAP: Unavailable; Final group → next VWAP: Unavailable/);
});

test('timeline titles and readout retain exact signed response boundaries for in-bin and following groups', () => {
  for (const [size, threshold] of [
    ['9999.000000000001', '<0.0001'],
    ['9999', '0.0001'],
    ['9998.999999999999', '0.0001'],
  ] as const) {
    for (const [price, sign] of [['100.01', '+'], ['99.99', '-']] as const) {
      const group = [print(2, size, 'buy', '100'), print(2, '1', 'buy', price)];
      const input = series([print(1), ...group], { end: 10n * NS });
      const first = analyze(input, 10);
      const label = `${sign}${threshold} bp`;
      const inBin = render(input, first);
      assert.ok(valueText(inBin).includes(`In-bin response (first → last exact timestamp-group VWAP): ${label}`));
      assert.ok(titles(inBin).some(title => title.includes(`In-bin response (first → last exact timestamp-group VWAP): ${label}`)));
      const nextInput = series([print(1), ...group.map(row => ({ ...row, t: row.t + 10n * NS }))],
        { end: 20n * NS });
      const nextBins = analyze(nextInput, 10);
      const following = render(nextInput, nextBins, nextBins[0]!);
      assert.ok(valueText(following).includes(`Event VWAP → next VWAP: ${label}; Final group → next VWAP: ${label}`));
      assert.ok(titles(following).some(title => title.includes(`Event VWAP → next VWAP: ${label}; Final group → next VWAP: ${label}`)));
    }
  }
});

test('timeline distinguishes empty, unknown-side, continuity-gap and partial evidence without measured zero substitutes', () => {
  const input = series([print(1), print(21, '2', 'unknown'), print(31), print(41)],
    { end: 45n * NS, flowGaps: [[30n * NS, 40n * NS]] });
  const bins = analyze(input, 10);
  assert.match(valueText(render(input, bins, bins[1]!)), /known-side delta subtotal unavailable; CVD unavailable; CVD unavailable · empty bin/);
  assert.match(valueText(render(input, bins, bins[2]!)), /Unknown-side prints only; known-side delta subtotal unavailable; CVD unavailable; CVD unavailable · unknown side/);
  assert.match(valueText(render(input, bins, bins[3]!)), /CVD unavailable · continuity gap/);
  assert.match(valueText(render(input, bins, bins[4]!)), /Partial · Known-side prints/);
});

test('CVD paths do not join resets, segment changes or partial intervals', () => {
  const input = series([print(1), print(11), print(21, '1', 'buy', '100', 'b'),
    print(31, '1', 'buy', '100', 'b'), print(51, '1', 'buy', '100', 'b'),
    print(61, '1', 'unknown', '100', 'b'), print(71, '1', 'buy', '100', 'b')]);
  const bins = analyze(input, 10);
  const html = render(input, bins);
  const path = html.match(/class="flow-timeline-cvd" d="([^"]*)"/)?.[1];
  assert.ok(path);
  assert.equal((path.match(/M/g) ?? []).length, 4);
  assert.equal((path.match(/L/g) ?? []).length, 2);
  const resetBins = bins.map((bin, index) => index === 1 ? { ...bin, cvdStart: bin.start, cvdReason: 'window_start' as const } : bin);
  const resetPath = render(input, resetBins).match(/class="flow-timeline-cvd" d="([^"]*)"/)?.[1];
  assert.equal((resetPath?.match(/L/g) ?? []).length, 1);
  const partialInput = { ...input, end: 15n * NS };
  const partialPath = render(partialInput, analyze(partialInput, 10)).match(/class="flow-timeline-cvd" d="([^"]*)"/)?.[1];
  assert.equal((partialPath?.match(/L/g) ?? []).length, 0);
});

test('native timeline labels elapsed anchors and final admission-frontier age without a receipt-time claim', () => {
  const input = series([print(101), print(109)], { basis: 'mono', start: 100n * NS, end: 110n * NS });
  const readout = valueText(render(input, analyze(input, 10)));
  assert.match(readout, /CVD since \+0\.0s elapsed · window start/);
  assert.match(readout, /Final group age: 1\.000s \(1000000000 ns\) to exclusive cutoff · admission frontier groups, not original receipt times/);
});

test('ETH rendered anchors explain rebucketing while Market overview retains the extract-wide signed total', () => {
  const study = parseStudy(readFileSync(new URL('./history/reservoir.json', import.meta.url), 'utf8'));
  const market = study.markets.find(item => item.symbol === 'ETH')!;
  assert.ok(market);
  const view = studyAt(market, Date.UTC(2026, 10, 17, 4, 9, 49, 999));
  const input = studySeries(view);
  const five = analyze(input, 5), ten = analyze(input, 10);
  assert.equal(five.at(-1)!.cvd, '0.7276');
  assert.equal(ten.at(-1)!.cvd, '-286.6875');
  const fiveHtml = render(input, five);
  assert.match(valueText(fiveHtml), /CVD 0\.7276; CVD since 04:09:40 UTC · prior bin empty/);
  assert.match(fiveHtml, /class="flow-timeline-accumulation"[^>]*>CVD since 04:09:40 UTC · prior bin empty/);
  assert.match(valueText(render(input, ten)), /CVD -286\.6875; CVD since 04:06:00 UTC · extract start/);
  const overview = renderToStaticMarkup(createElement(StudyFlow, { view }));
  assert.match(overview, /Extract-wide observed signed total since 04:06:00 UTC/);
  assert.match(overview, /-286\.6875/);
});

test('Market overview SVG titles carry actual bucket quantities and retain grouped gaps', () => {
  const market: StudyMarket = { symbol: 'BTC', quote: 'USDT', candles: [], books: [], trades: [
    [STUDY_START_MS + 1000, 'buy', '100', '2'], [STUDY_START_MS + 11000, 'sell', '100', '1'],
  ] };
  const html = renderToStaticMarkup(createElement(StudyFlow, { view: studyAt(market, STUDY_START_MS + 15000) }));
  assert.deepEqual(titles(html), [
    '04:06:00 UTC · Δ 2 · max |Δ| 2 · Extract-wide observed signed total since 04:06:00 UTC: 2',
    '04:06:10 UTC · Δ -1 · max |Δ| 2 · Extract-wide observed signed total since 04:06:00 UTC: 1',
  ]);
  assert.doesNotMatch(html, /<polyline/);
  assert.match(html, /gaps remain unjoined, not segmented CVD/);
});

test('projection SVG title renders the exact row label together with its geometry description', () => {
  const html = renderToStaticMarkup(createElement(ProjectionSurface, {
    title: 'Observed plan', xAxis: 'Time', yAxis: 'Price', heightAxis: 'Size', selected: 'one',
    marks: [{ key: 'one', x0: 0, x1: 0, y0: 0, y1: 1, height: -0.5, tone: 'negative', label: 'Exact sample & size -2' }],
    onSelect: () => assert.fail('Rendering cannot select a row'),
  }));
  assert.deepEqual(titles(html), ['Exact sample & size -2; Negative height; instant or collapsed floor extent, no area added']);
});
