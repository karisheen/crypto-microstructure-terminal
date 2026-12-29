import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { Catalog, Frame } from '../src/api';
import type { Study } from '../src/history/study-model';
import { test } from './display-fixture';

// Real Chromium, packaged display and licensed/authored observations only. Browser
// evaluation below reads storage, layout and scroll positions; it never seeds them.
const study = JSON.parse(readFileSync(new URL('../src/history/reservoir.json', import.meta.url), 'utf8')) as Study;
const btc = study.markets.find(market => market.symbol === 'BTC')!;
const initial = Date.UTC(2026, 10, 17, 4, 9, 31);
const primary = 'hyperliquid:info:perpetual:BTC';
const time = (ms: number) => new Date(ms).toISOString().slice(11, 19);
const interval = (start: number, seconds = 10) => `${time(start)}–${time(start + seconds * 1000)}`;
const event = (lab: Locator, start: number, seconds = 10) => lab.getByRole('button', {
  name: `Inspect interval ${interval(start, seconds)}`, exact: true,
});
const recall = (lab: Locator, start: number, seconds = 10) => lab.getByRole('button', {
  name: `Recall interval ${interval(start, seconds)}`, exact: true,
});

async function json<T>(api: APIRequestContext, path: string): Promise<T> {
  const response = await api.get(path, { timeout: 2000, maxRedirects: 0 });
  try {
    expect(response.ok(), path).toBe(true);
    return await response.json() as T;
  } finally { await response.dispose(); }
}

async function owners(api: APIRequestContext) {
  return (await json<{ sessions: { id: string }[] }>(api, '/api/v1/sessions')).sessions;
}

async function storage(page: Page) {
  return page.evaluate(async () => ({
    local: Object.entries(localStorage), session: Object.entries(sessionStorage),
    databases: await indexedDB.databases(), caches: await caches.keys(),
    workers: (await navigator.serviceWorker.getRegistrations()).map(worker => worker.scope),
  }));
}

async function historical(terminal: Page, api: APIRequestContext) {
  const context = terminal.context();
  await terminal.close();
  await expect.poll(() => owners(api)).toEqual([]);
  const page = await context.newPage();
  const requests: string[] = [], sockets: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/')) requests.push(`${request.method()} ${path}`);
  });
  page.on('websocket', socket => sockets.push(socket.url()));
  await page.goto('/?study=reservoir');
  const root = page.getByRole('main', { name: 'Historical reservoir study', exact: true });
  await expect(root).toBeVisible();
  await expect(root.getByRole('slider', { name: 'Historical time', exact: true })).toHaveValue(String(initial));
  const stored = await storage(page);
  expect(stored).toEqual({ local: [], session: [], databases: [], caches: [], workers: [] });
  await root.getByRole('button', { name: 'Flow Lab', exact: true }).click();
  const lab = root.getByRole('region', { name: 'Flow Lab', exact: true });
  // The host lazy-loads the workspace; wait for its actual accessible controls.
  await expect(lab.getByRole('combobox', { name: 'Flow interval', exact: true })).toHaveValue('10');
  await expect(lab.getByRole('region', { name: 'Executed footprint', exact: true })).toBeVisible();
  await expect(lab.getByRole('region', { name: 'Flow timeline', exact: true })).toBeVisible();
  await expect(lab.getByRole('complementary', { name: 'Event investigation', exact: true })).toBeVisible();
  return { page, root, lab, requests, sockets, stored };
}

async function horizontalContainment(page: Page) {
  await expect.poll(() => page.evaluate(() =>
    document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
  )).toBe(true);
}

async function containedWheel(page: Page, lab: Locator) {
  // The footprint toolbar is outside its overscroll-contained nested viewport.
  // Its top-left padding also avoids controls and classic scrollbar gutters.
  const target = lab.locator('.flow-lab-workspace');
  const toolbar = target.locator('.fp-toolbar');
  await expect(target).toBeVisible();
  await expect(toolbar).toBeVisible();
  await expect(toolbar).toBeInViewport();
  await toolbar.hover({ position: { x: 2, y: 2 } });
  expect(await toolbar.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return {
      hit: document.elementFromPoint(rect.left + 2, rect.top + 2) === element,
      scrollable: element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth,
    };
  })).toEqual({ hit: true, scrollable: false });
  const viewport = await target.evaluate(element => ({
    height: element.clientHeight,
    overflow: getComputedStyle(element).overflowY,
    top: element.scrollTop, maximum: element.scrollHeight - element.clientHeight,
  }));
  expect(viewport.height).toBeGreaterThan(40);
  expect(viewport.maximum).toBeGreaterThan(20);
  expect(viewport.overflow).toMatch(/auto|scroll/);
  expect(page.viewportSize()).toEqual({ width: 390, height: 844 });
  expect(viewport.top).toBe(0);
  const documentBefore = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
  // One real gesture from the toolbar reaches the bottom without moving the
  // pointer onto an overscroll-contained plot midway through the descent.
  await page.mouse.wheel(0, viewport.maximum + viewport.height);
  await expect.poll(() => target.evaluate(element => element.scrollTop)).not.toBe(viewport.top);
  expect(await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))).toEqual(documentBefore);
  await horizontalContainment(page);
  await expect.poll(() => target.evaluate(element =>
    Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop)
  )).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))).toEqual(documentBefore);

  // Use the visible crop of actual Investigation content, never its scrollbar
  // gutter. Moving the mouse directly avoids hover's implicit scroll-into-view.
  const note = lab.getByRole('complementary', { name: 'Event investigation', exact: true })
    .getByRole('region', { name: 'Session bookmarks', exact: true }).locator('.flow-invest-note');
  const surface = await note.evaluate(element => {
    const rect = element.getBoundingClientRect();
    let left = Math.max(0, rect.left), right = Math.min(window.innerWidth, rect.right);
    let top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom);
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
      if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
        left = Math.max(left, bounds.left + parent.clientLeft);
        right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth);
      }
      if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
        top = Math.max(top, bounds.top + parent.clientTop);
        bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight);
      }
    }
    const x = (left + right) / 2, y = (top + bottom) / 2;
    return { x, y, width: right - left, height: bottom - top, hit: element.contains(document.elementFromPoint(x, y)) };
  });
  expect(surface.width).toBeGreaterThan(0);
  expect(surface.height).toBeGreaterThan(0);
  expect(surface.hit).toBe(true);
  const bottom = await target.evaluate(element => element.scrollTop);
  await page.mouse.move(surface.x, surface.y);
  await page.mouse.wheel(0, -420);
  await expect.poll(() => target.evaluate(element => element.scrollTop)).toBeLessThan(bottom);
  expect(await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))).toEqual(documentBefore);
}

test('historical Flow Lab links selection and comparison, and Jump settles the real paused causal clock', async ({ display }) => {
  const { page, root, lab, requests, sockets, stored } = await historical(display.page, display.api);
  const closed = [...new Set(btc.trades.map(print => Math.floor(print[0] / 10_000) * 10_000))]
    .filter(start => start >= study.startMs && start + 10_000 <= initial + 1).sort((a, b) => a - b);
  expect(closed.length).toBeGreaterThan(2);
  const a = closed[0]!, b = closed[1]!;
  await event(lab, a).click();
  await expect(event(lab, a)).toHaveAttribute('aria-pressed', 'true');
  await lab.getByRole('button', { name: 'Bookmark interval', exact: true }).click();
  await expect(recall(lab, a)).toBeVisible();
  await event(lab, b).click();
  const comparison = lab.getByRole('region', { name: 'Interval comparison', exact: true });
  await expect(comparison).toBeVisible();
  await expect(comparison).toContainText(interval(a));
  await expect(comparison).toContainText(interval(b));
  const printCounts = [a, b].map(start => String(btc.trades.filter(print => print[0] >= start && print[0] < start + 10_000).length));
  await expect(comparison.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Prints', exact: true }) })
    .getByRole('cell')).toHaveText(printCounts);
  await recall(lab, a).click();
  await expect(event(lab, a)).toHaveAttribute('aria-pressed', 'true');

  const flow = lab.getByRole('region', { name: 'Flow timeline', exact: true })
    .getByRole('slider', { name: 'Inspect flow interval', exact: true });
  await flow.focus();
  await flow.press('Home');
  const index = (b - study.startMs) / 10_000;
  for (let step = 0; step < index; step++) await flow.press('ArrowRight');
  await expect(flow).toHaveAttribute('aria-valuenow', String(index));
  await expect(flow).toHaveAttribute('aria-valuetext', new RegExp(time(b)));
  await expect(event(lab, b)).toHaveAttribute('aria-pressed', 'true');
  await expect(lab.getByRole('region', { name: 'Executed footprint', exact: true })).toBeVisible();

  await event(lab, b).click();
  const clock = root.getByRole('slider', { name: 'Historical time', exact: true });
  await root.getByRole('button', { name: 'Play historical study', exact: true }).click();
  await expect(root.getByRole('button', { name: 'Pause historical study', exact: true })).toBeVisible();
  await expect.poll(async () => Number(await clock.inputValue())).toBeGreaterThan(initial);
  await expect(event(lab, b)).toHaveAttribute('aria-pressed', 'true');
  await lab.getByRole('button', { name: 'Jump to interval', exact: true }).click();
  const jumped = b + 10_000 - 1;
  await expect(clock).toHaveValue(String(jumped));
  await expect(root.getByTestId('study-playhead')).toHaveAttribute('datetime', new Date(jumped).toISOString());
  await expect(root.getByRole('button', { name: 'Play historical study', exact: true })).toBeVisible();
  await expect(root.getByRole('button', { name: 'Pause historical study', exact: true })).toHaveCount(0);
  for (const name of await lab.getByRole('button', { name: /^Inspect interval / }).evaluateAll(buttons =>
    buttons.map(button => button.getAttribute('aria-label') ?? button.textContent ?? ''))) {
    const stamp = name.match(/\d{2}:\d{2}:\d{2}/)?.[0];
    expect(stamp).toBeDefined();
    expect(stamp! <= time(jumped)).toBe(true);
  }

  await root.getByRole('button', { name: 'Market overview', exact: true }).click();
  await expect(lab).toHaveCount(0);
  const chart = root.locator('[data-study-chart]');
  await expect(chart).toHaveAttribute('data-candle-count', String(btc.candles.filter(bar => bar[0] + 60_000 <= jumped).length));
  const prints = root.getByRole('region', { name: 'Crossed executions', exact: true }).locator('tr[data-trade-ms]');
  await expect(prints.first()).toBeVisible();
  const shown = await prints.evaluateAll(rows => rows.map(row => Number(row.getAttribute('data-trade-ms'))));
  expect(shown).toEqual(btc.trades.filter(print => print[0] <= jumped).slice(-shown.length).reverse().map(print => print[0]));
  await expect(clock).toHaveValue(String(jumped));
  expect(await storage(page)).toEqual(stored);
  expect(requests).toEqual([]);
  expect(sockets).toEqual([]);
  expect(await owners(display.api)).toEqual([]);
});

test('rewind and market changes fence bookmarks; sparse depth stays sampled and mobile scrolling stays internal', async ({ display }) => {
  const { page, root, lab, requests, sockets, stored } = await historical(display.page, display.api);
  const start = btc.trades.map(print => Math.floor(print[0] / 10_000) * 10_000)
    .filter(start => start >= study.startMs && start + 10_000 <= initial + 1).at(-1)!;
  await event(lab, start).click();
  await lab.getByRole('button', { name: 'Bookmark interval', exact: true }).click();
  await expect(recall(lab, start)).toBeVisible();
  const clock = root.getByRole('slider', { name: 'Historical time', exact: true });
  await clock.focus();
  await clock.press('Home');
  await expect(clock).toHaveValue(String(study.startMs));
  await expect(recall(lab, start)).toHaveCount(0);
  await expect(lab.getByRole('region', { name: 'Interval comparison', exact: true })).toHaveCount(0);
  const jump = lab.getByRole('button', { name: 'Jump to interval', exact: true });
  await expect(jump).toBeDisabled();
  await lab.getByRole('button', { name: 'Depth map', exact: true }).click();
  const depth = lab.getByRole('region', { name: 'Depth history', exact: true });
  await expect(depth).toBeVisible();
  expect(btc.books.filter(book => book[0] <= study.startMs)).toEqual([]);
  await expect(depth.getByRole('combobox', { name: 'Observed depth sample', exact: true })).toHaveCount(0);

  await clock.focus();
  await clock.press('End');
  await expect(clock).toHaveValue(String(study.endMs));
  const sample = depth.getByRole('combobox', { name: 'Observed depth sample', exact: true });
  await expect(sample).toBeVisible();
  const admitted = btc.books.filter(book => book[0] >= study.startMs && book[0] <= study.endMs);
  expect(admitted.length).toBeGreaterThan(1);
  // Only discrete authored samples are selectable; a long gap does not invent books.
  await expect(sample.getByRole('option').filter({ hasText: /^#\d+ · / })).toHaveCount(admitted.length);
  for (const [index, book] of admitted.entries()) {
    await sample.selectOption({ label: `#${index + 1} · ${time(book[0])}` });
    const evidence = depth.getByLabel('Selected depth evidence', { exact: true });
    await expect(evidence).toContainText((BigInt(book[0]) * 1_000_000n).toString());
    await expect(evidence).toContainText(book[1]);
  }
  await lab.getByRole('button', { name: 'Footprint', exact: true }).click();
  await expect(lab.getByRole('region', { name: 'Executed footprint', exact: true })).toBeVisible();
  await lab.getByRole('combobox', { name: 'Flow interval', exact: true }).selectOption('5');
  await expect(recall(lab, start)).toHaveCount(0);
  await expect(lab.getByRole('region', { name: 'Interval comparison', exact: true })).toHaveCount(0);
  await lab.getByRole('combobox', { name: 'Flow interval', exact: true }).selectOption('10');
  await root.getByRole('button', { name: 'Select HYPE perpetual', exact: true }).click();
  await expect(lab).toContainText('HYPE');
  await expect(lab.getByRole('button', { name: /^Recall interval / })).toHaveCount(0);
  await root.getByRole('button', { name: 'Select BTC perpetual', exact: true }).click();
  await expect(lab).toContainText('BTC');
  await expect(lab.getByRole('button', { name: /^Recall interval / })).toHaveCount(0);

  for (const viewport of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await expect(lab.getByRole('region', { name: 'Executed footprint', exact: true })).toBeVisible();
    await expect(lab.getByRole('region', { name: 'Flow timeline', exact: true })).toBeVisible();
    await horizontalContainment(page);
  }
  await containedWheel(page, lab);
  await lab.getByRole('button', { name: 'Depth map', exact: true }).click();
  await expect(depth).toBeVisible();
  await horizontalContainment(page);
  expect(await storage(page)).toEqual(stored);
  await page.reload();
  await expect(root.getByRole('slider', { name: 'Historical time', exact: true })).toHaveValue(String(initial));
  await root.getByRole('button', { name: 'Flow Lab', exact: true }).click();
  await expect(lab.getByRole('combobox', { name: 'Flow interval', exact: true })).toHaveValue('10');
  await expect(lab.getByRole('button', { name: /^Recall interval / })).toHaveCount(0);
  expect(await storage(page)).toEqual(stored);
  expect(requests).toEqual([]);
  expect(sockets).toEqual([]);
  expect(await owners(display.api)).toEqual([]);
});

test('a prior depth sample changes price without changing the selected event interval', async ({ display }) => {
  const { page, lab } = await historical(display.page, display.api);
  const starts = [...new Set(btc.trades.map(print => Math.floor(print[0] / 10_000) * 10_000))];
  const start = starts.find(start => {
    const book = btc.books.filter(book => book[0] >= study.startMs && book[0] < start + 10_000).at(-1);
    return start + 10_000 <= initial + 1 && book && Math.floor(book[0] / 10_000) * 10_000 < start;
  });
  expect(start, 'A closed event interval has an eligible prior sample in an earlier bin').toBeDefined();
  const book = btc.books.filter(book => book[0] >= study.startMs && book[0] < start! + 10_000).at(-1)!;
  await event(lab, start!).click();
  await lab.getByRole('button', { name: 'Depth map', exact: true }).click();
  const depth = lab.getByRole('region', { name: 'Depth history', exact: true });
  const sample = depth.getByRole('combobox', { name: 'Observed depth sample', exact: true });
  const price = depth.getByRole('combobox', { name: 'Depth evidence price', exact: true });
  const evidence = depth.getByRole('region', { name: 'Selected depth evidence', exact: true });
  const sampleValue = await sample.inputValue();
  await expect(sample.locator('option:checked')).toHaveText(new RegExp(` · ${time(book[0])}$`));
  const original = await price.inputValue();
  const options = await price.getByRole('option').evaluateAll(options => options.map(option => ({
    value: (option as HTMLOptionElement).value, label: option.textContent!,
  })));
  const next = options.find(option => option.value !== original)!;
  expect(next).toBeDefined();
  await price.selectOption(next.value);
  await expect(price).toHaveValue(next.value);
  await expect(price.locator('option:checked')).toHaveText(next.label);
  const level = [
    ...book[2].map(level => ({ side: 'bid', price: level[0], size: level[1] })),
    ...book[3].map(level => ({ side: 'ask', price: level[0], size: level[1] })),
  ].find(level => next.label === `${level.price} ${btc.quote} · ${level.side}`)!;
  expect(level).toBeDefined();
  await expect(evidence).toContainText(`${level.side} price ${level.price} ${btc.quote} · resting size ${level.size} base units`);
  await expect(sample).toHaveValue(sampleValue);
  await expect(event(lab, start!)).toHaveAttribute('aria-pressed', 'true');

  const navigation = depth.getByRole('group', {
    name: 'Depth sample navigation: left and right select samples, up and down select prices, Home and End select first and last sample',
    exact: true,
  });
  const nextIndex = options.findIndex(option => option.value === next.value);
  const direction = nextIndex + 1 < options.length ? 1 : -1;
  await navigation.press(direction === 1 ? 'ArrowDown' : 'ArrowUp');
  await expect(price).toHaveValue(options[nextIndex + direction]!.value);
  await expect(sample).toHaveValue(sampleValue);
  await expect(event(lab, start!)).toHaveAttribute('aria-pressed', 'true');
  await expect(lab.getByRole('button', { name: 'Jump to interval', exact: true })).toBeEnabled();
  await page.close();
});

test('comparison responses use observed prints and lose future evidence on rewind', async ({ display }) => {
  const { page, root, lab } = await historical(display.page, display.api);
  const prints = (start: number, cursor: number) =>
    btc.trades.filter(print => print[0] >= start && print[0] < start + 10_000 && print[0] <= cursor);
  const starts = [...new Set(btc.trades.map(print => Math.floor(print[0] / 10_000) * 10_000))];
  const a = starts.find(start => start >= study.startMs && start + 20_000 <= initial
    && new Set(prints(start, initial).map(print => print[0])).size > 1
    && new Set(prints(start + 10_000, start + 20_000 - 2).map(print => print[0])).size > 1);
  expect(a, 'Two adjacent observed intervals have distinct timestamp groups').toBeDefined();
  const b = a! + 10_000;
  // Independent rational VWAPs keep identical timestamp-group prices at exactly
  // zero response, rather than introducing signed zero from floating-point sums.
  const places = Math.max(...btc.trades.flatMap(row => [row[2], row[3]])
    .map(value => value.split('.')[1]?.length ?? 0));
  const decimal = (value: string) => {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole + fraction.padEnd(places, '0'));
  };
  type WeightedPrice = { notional: bigint; volume: bigint };
  const vwap = (rows: typeof btc.trades): WeightedPrice => {
    let notional = 0n, volume = 0n;
    for (const row of rows) {
      const size = decimal(row[3]);
      notional += decimal(row[2]) * size;
      volume += size;
    }
    return { notional, volume };
  };
  const bp = (from: WeightedPrice, to: WeightedPrice) => {
    const numerator = 10_000n * (to.notional * from.volume - from.notional * to.volume);
    const value = Number(numerator) / Number(from.notional * to.volume);
    return `${value > 0 ? '+' : ''}${value.toFixed(2)} bp`;
  };
  const response = (start: number, cursor: number) => {
    const rows = prints(start, cursor);
    return bp(vwap(rows.filter(row => row[0] === rows[0]![0])), vwap(rows.filter(row => row[0] === rows.at(-1)![0])));
  };
  await root.locator('summary').filter({ hasText: /^Set time$/ }).click();
  const clock = root.getByLabel('Historical clock', { exact: true });
  const pending = b + 10_000 - 2, closed = pending + 1;
  await clock.fill(new Date(pending).toISOString().slice(11, 23));
  await event(lab, a!).click();
  await lab.getByRole('button', { name: 'Bookmark interval', exact: true }).click();
  await event(lab, b).click();
  const comparison = lab.getByRole('region', { name: 'Interval comparison', exact: true });
  const responses = comparison.getByRole('row')
    .filter({ has: page.getByRole('rowheader', { name: 'In-bin response', exact: true }) }).getByRole('cell');
  const laterResponses = comparison.getByRole('row')
    .filter({ has: page.getByRole('rowheader', { name: 'Later response', exact: true }) }).getByRole('cell');
  for (const [step, cursor] of [pending, closed, pending].entries()) {
    if (step > 0) await clock.fill(new Date(cursor).toISOString().slice(11, 23));
    await expect(root.getByRole('slider', { name: 'Historical time', exact: true })).toHaveValue(String(cursor));
    await expect(event(lab, b)).toHaveAttribute('aria-pressed', 'true');
    await expect(recall(lab, a!)).toBeVisible();
    await expect(responses).toHaveText([response(a!, cursor), response(b, cursor)]);
    await expect(laterResponses).toHaveText([
      cursor === closed ? bp(vwap(prints(a!, cursor)), vwap(prints(b, cursor))) : 'Pending · next interval has not closed',
      cursor === closed ? 'Pending · next interval has not closed' : 'Pending · selected interval is partial',
    ]);
  }
  await page.close();
});

test.describe('narrow desktop Flow Lab geometry', () => {
  test.use({ viewport: { width: 1466, height: 900 } });

  test('Freeze preserves the dashboard header, active canvas dimensions and painted receipt', async ({ display }) => {
    const { page, api } = display;
    const catalog = await json<Catalog>(api, '/api/v1/instruments');
    const demo = catalog.sources.find(source => source.mode === 'demo' && source.status === 'ready');
    if (!demo) throw new Error('Geometry evidence requires the actual ready offline native demo');
    const creating = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/sessions'
      && response.request().method() === 'POST');
    await page.goto(`/?source=${encodeURIComponent(demo.id)}`);
    const response = await creating;
    expect(response.ok()).toBe(true);
    const frame = await response.json() as Frame;
    expect(frame.status).toBe('paused');
    await expect(page.locator('.status')).toContainText('Connected');
    // Keep the default dashboard's side panels: Resting alone has a wider pane
    // and misses the Freeze/Resume wrapping boundary near a 1047px header.
    await page.getByRole('tablist', { name: 'Chart workspace', exact: true })
      .getByRole('tab', { name: 'Liquidity & flow', exact: true }).click();
    const pane = page.getByTestId('chart-pane-heatmap');
    const chart = pane.getByTestId('market-charts');
    const canvas = pane.getByTestId('liquidity-canvas');
    const freeze = pane.getByTestId('view-freeze');
    const trigger = pane.getByRole('button', { name: 'Flow Lab', exact: true });
    await expect(pane).toBeVisible();
    await expect(canvas).toBeInViewport();
    await expect(chart).toHaveAttribute('data-presented-instrument', frame.selection.instrument_id);
    await expect(chart).toHaveAttribute('data-presented-generation', frame.generation);
    await expect(chart).toHaveAttribute('data-painted-view-id', /.+/);
    await expect(trigger).toBeEnabled();
    await expect(freeze).toHaveAttribute('aria-pressed', 'false');
    const snapshot = () => pane.evaluate(element => {
      const header = element.querySelector('.chart-pane-header')!.getBoundingClientRect();
      const chart = element.querySelector('[data-testid="market-charts"]')!;
      const plot = element.querySelector('.m4-chart-plot')!.getBoundingClientRect();
      const canvas = element.querySelector<HTMLCanvasElement>('[data-testid="liquidity-canvas"]')!;
      return {
        header: { width: header.width, height: header.height },
        plot: { width: plot.width, height: plot.height },
        backing: { width: canvas.width, height: canvas.height },
        pixels: { width: Number(chart.getAttribute('data-pixel-width')), height: Number(chart.getAttribute('data-pixel-height')) },
        painted: chart.getAttribute('data-painted-view-id'),
        drawn: chart.getAttribute('data-drawn-view-id'),
        start: chart.getAttribute('data-start-ns'),
        end: chart.getAttribute('data-end-ns'),
      };
    });
    // One read binds the receipt to its active geometry; an empty receipt must
    // fail immediately rather than becoming the expected identity.
    const before = await snapshot();
    expect(before.painted).toMatch(/.+/);
    expect(before.drawn).toBe(before.painted);
    expect(before.header.width).toBeGreaterThan(1000);
    expect(before.header.width).toBeLessThan(1100);
    expect(before.header.height).toBeGreaterThan(0);
    expect(before.plot.width).toBeGreaterThan(0);
    expect(before.plot.height).toBeGreaterThan(0);
    expect(before.pixels.width).toBeGreaterThan(0);
    expect(before.pixels.height).toBeGreaterThan(0);
    expect(before.backing).toEqual(before.pixels);
    await freeze.click();
    await expect(freeze).toHaveAttribute('aria-pressed', 'true');
    expect(await snapshot()).toEqual(before);
    await expect(trigger).toBeEnabled();
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Flow Lab inspection', exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('data-view-id', before.painted!);
    await dialog.getByRole('button', { name: 'Close Flow Lab', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(await snapshot()).toEqual(before);
    await horizontalContainment(page);
  });
});

test('native BTC perpetual Flow Lab is a painted local snapshot with modal keyboard return and no new acquisition', async ({ display }) => {
  const { page, api } = display;
  await page.getByRole('button', { name: 'Open market monitor', exact: true }).focus();
  await page.keyboard.press('/');
  const directory = page.getByRole('dialog', { name: 'Market directory', exact: true });
  await directory.getByLabel('Search instruments', { exact: true }).fill(primary);
  const selecting = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/subscriptions'
    && response.request().method() === 'POST' && response.request().postDataJSON().instrument_id === primary);
  await directory.getByRole('button', { name: `Open ${primary}`, exact: true }).click();
  const response = await selecting;
  expect(response.ok()).toBe(true);
  const selected = await response.json() as Frame;
  expect(selected.source).toMatchObject({ id: 'live', mode: 'live', synthetic: true, display_only: true });
  expect(selected.selection.instrument_id).toBe(primary);
  await expect(directory).toBeHidden();
  await page.getByRole('tablist', { name: 'Chart workspace', exact: true })
    .getByRole('tab', { name: 'Resting', exact: true }).click();
  const pane = page.getByTestId('chart-pane-heatmap');
  const chart = pane.getByTestId('market-charts');
  await expect(chart).toBeVisible();
  await expect(chart).toHaveAttribute('data-mode', 'heatmap');
  await expect(chart).toHaveAttribute('data-presented-instrument', primary);
  await expect(chart).toHaveAttribute('data-presented-generation', selected.generation);
  await expect(chart).toHaveAttribute('data-painted-view-id', /.+/);
  // Freeze the view through its real control to make the exact opening receipt
  // deterministic. Native ingestion remains live and is checked independently.
  const freeze = pane.getByTestId('view-freeze');
  await freeze.click();
  await expect(freeze).toHaveAttribute('aria-pressed', 'true');
  await expect(chart).toHaveAttribute('data-painted-view-id', /.+/);
  const painted = await chart.getAttribute('data-painted-view-id');
  const trigger = pane.getByRole('button', { name: 'Flow Lab', exact: true });
  await expect(trigger).toBeEnabled();
  const before = await json<Frame>(api, `/api/v1/sessions/${selected.session_id}`);
  const stored = await storage(page);
  const mutations: string[] = [], sockets: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && /^\/api\/v1\/(?:sessions|subscriptions|comparisons|replay|display\/(?:watch|listings))$/.test(path)) {
      mutations.push(path);
    }
  });
  page.on('websocket', socket => sockets.push(socket.url()));
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Flow Lab inspection', exact: true });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(element => element.matches(':modal'))).toBe(true);
  await expect(dialog).toHaveAttribute('data-view-id', painted!);
  await expect(dialog).toHaveAttribute('data-generation', selected.generation);
  const lab = dialog.getByRole('region', { name: 'Flow Lab', exact: true });
  await expect(lab.getByRole('combobox', { name: 'Flow interval', exact: true })).toHaveValue('10');
  await expect(lab.getByRole('region', { name: 'Executed footprint', exact: true })).toBeVisible();
  await expect(lab.getByRole('button', { name: 'Jump to interval', exact: true })).toHaveCount(0);
  const snapshot = await lab.innerText();
  await expect.poll(async () => (await json<Frame>(api, `/api/v1/sessions/${selected.session_id}`)).frame_id)
    .not.toBe(before.frame_id);
  await expect(lab).toHaveText(snapshot, { useInnerText: true });
  await expect(dialog).toHaveAttribute('data-view-id', painted!);
  const close = dialog.getByRole('button', { name: 'Close Flow Lab', exact: true });
  await close.focus();
  await page.keyboard.press('/');
  await expect(directory).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(close).toBeFocused();
  await expect(lab).toHaveText(snapshot, { useInnerText: true });
  await page.keyboard.press('Shift+Tab');
  expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('region', { name: 'Flow timeline', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close Flow Lab', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  const after = await json<Frame>(api, `/api/v1/sessions/${selected.session_id}`);
  expect(after.generation).toBe(before.generation);
  expect(after.selection).toEqual(before.selection);
  expect(after.telemetry.ingestion.map(lane => lane.key)).toEqual(before.telemetry.ingestion.map(lane => lane.key));
  expect(after.monitor?.rows.map(row => row.instrument_id)).toEqual(before.monitor?.rows.map(row => row.instrument_id));
  expect((await owners(api)).map(owner => owner.id)).toEqual([selected.session_id]);
  expect(mutations).toEqual([]);
  expect(sockets).toEqual([]);
  expect(await storage(page)).toEqual(stored);
});
