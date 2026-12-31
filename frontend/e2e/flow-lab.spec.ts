import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { Catalog, Frame } from '../src/api';
import type { Study } from '../src/history/study-model';
import { test } from './display-fixture';

// Real Chromium, packaged display and licensed/authored observations only. Browser
// evaluation below reads rendered evidence, storage, layout and scroll positions; it never seeds them.
const study = JSON.parse(readFileSync(new URL('../src/history/reservoir.json', import.meta.url), 'utf8')) as Study;
const btc = study.markets.find(market => market.symbol === 'BTC')!;
const initial = Date.UTC(2026, 10, 17, 4, 9, 31);
const primary = 'hyperliquid:info:perpetual:BTC';
const time = (ms: number) => new Date(ms).toISOString().slice(11, 19);
const sampleTime = (ms: number) => new Date(ms).toISOString().slice(11, 23).replace(/0+$/, '').replace(/\.$/, '');
const interval = (start: number, seconds = 10) => `${time(start)}–${time(start + seconds * 1000)}`;
const event = (lab: Locator, start: number, seconds = 10) => lab.getByRole('button', {
  name: `Inspect interval ${interval(start, seconds)}`, exact: true,
});
const recall = (lab: Locator, start: number, seconds = 10) => lab.getByRole('button', {
  name: `Recall interval ${interval(start, seconds)}`, exact: true,
});
const comparisonCells = (comparison: Locator, label: string, includeHidden = false) => comparison.getByRole('row', { includeHidden })
  // Hidden headers need their retained text, not a visibility-dependent accessible name.
  .filter({ has: comparison.page().getByRole('rowheader', { includeHidden })
    .and(comparison.page().getByText(label, { exact: true })) })
  .getByRole('cell', { includeHidden });
const evidenceValue = (evidence: Locator, label: string) => evidence.locator('dl > div')
  .filter({ has: evidence.page().getByText(label, { exact: true }) }).locator('dd');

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
  const requests: string[] = [], sockets: string[] = [], titleDiagnostics: string[] = [];
  page.on('console', message => {
    if ((message.type() === 'warning' || message.type() === 'error') && /title/i.test(message.text())) {
      titleDiagnostics.push(message.text());
    }
  });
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
  return { page, root, lab, requests, sockets, stored, titleDiagnostics };
}

async function horizontalContainment(page: Page) {
  await expect.poll(() => page.evaluate(() =>
    document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
  )).toBe(true);
}

async function expectUnclipped(locator: Locator) {
  await expect.poll(() => locator.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    let left = 0, top = 0, right = window.innerWidth, bottom = window.innerHeight;
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), rect = parent.getBoundingClientRect();
      if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
        left = Math.max(left, rect.left + parent.clientLeft);
        right = Math.min(right, rect.left + parent.clientLeft + parent.clientWidth);
      }
      if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
        top = Math.max(top, rect.top + parent.clientTop);
        bottom = Math.min(bottom, rect.top + parent.clientTop + parent.clientHeight);
      }
    }
    return bounds.width > 0 && bounds.height > 0
      && bounds.left >= left - 0.5 && bounds.right <= right + 0.5
      && bounds.top >= top - 0.5 && bounds.bottom <= bottom + 0.5;
  }), `Full bounds of ${locator} must fit inside the viewport and every clipping ancestor`).toBe(true);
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
  await expect(sample.getByRole('option')).toHaveText(admitted.map((book, index) => `#${index + 1} · ${sampleTime(book[0])}`));
  for (const [index, book] of admitted.entries()) {
    const label = `#${index + 1} · ${sampleTime(book[0])}`;
    await sample.selectOption({ label });
    await expect(sample.locator('option:checked')).toHaveText(label);
    const evidence = depth.getByLabel('Selected depth evidence', { exact: true });
    await expect(evidence).toContainText((BigInt(book[0]) * 1_000_000n).toString());
    await expect(evidence).toContainText(`block ${book[1]}`);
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
  const { page, lab, titleDiagnostics } = await historical(display.page, display.api);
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
  const bookIndex = btc.books.filter(book => book[0] >= study.startMs && book[0] <= initial).indexOf(book);
  await expect(sample.locator('option:checked')).toHaveText(`#${bookIndex + 1} · ${sampleTime(book[0])}`);
  await expect(evidence).toContainText((BigInt(book[0]) * 1_000_000n).toString());
  await expect(evidence).toContainText(`block ${book[1]}`);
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
  const titles = await depth.locator('svg title').allTextContents();
  expect(titles).toContain(`${sampleTime(book[0])} · observed sample`);
  expect(titles).toEqual(expect.arrayContaining([expect.stringContaining(
    `${level.side} · price ${level.price} ${btc.quote} · size ${level.size} base units · ${sampleTime(book[0])}`,
  )]));
  expect(titleDiagnostics).toEqual([]);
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
    if (numerator === 0n) return '0.0000 bp';
    const denominator = from.notional * to.volume;
    const magnitude = numerator < 0n ? -numerator : numerator;
    const digits = magnitude * 10_000n < denominator
      ? '<0.0001' : (Number(magnitude) / Number(denominator)).toFixed(4);
    return `${numerator > 0n ? '+' : '-'}${digits} bp`;
  };
  const finalGroup = (start: number, cursor: number) => {
    const rows = prints(start, cursor);
    return vwap(rows.filter(row => row[0] === rows.at(-1)![0]));
  };
  const response = (start: number, cursor: number) => {
    const rows = prints(start, cursor);
    return bp(vwap(rows.filter(row => row[0] === rows[0]![0])), finalGroup(start, cursor));
  };
  await root.locator('summary').filter({ hasText: /^Set time$/ }).click();
  const clock = root.getByLabel('Historical clock', { exact: true });
  const pending = b + 10_000 - 2, closed = pending + 1;
  await clock.fill(new Date(pending).toISOString().slice(11, 23));
  await event(lab, a!).click();
  await lab.getByRole('button', { name: 'Bookmark interval', exact: true }).click();
  await event(lab, b).click();
  const comparison = lab.getByRole('region', { name: 'Interval comparison', exact: true });
  const responses = comparisonCells(comparison, 'In-bin response');
  const laterResponses = comparisonCells(comparison, 'Event VWAP → next VWAP');
  const finalResponses = comparisonCells(comparison, 'Final group → next VWAP');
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
    await expect(finalResponses).toHaveText([
      cursor === closed ? bp(finalGroup(a!, cursor), vwap(prints(b, cursor))) : 'Pending · next interval has not closed',
      cursor === closed ? 'Pending · next interval has not closed' : 'Pending · selected interval is partial',
    ]);
  }
  await page.close();
});

test('bundled BTC bursts distinguish both later benchmarks and exclusive-cutoff ages through hidden-panel rewind', async ({ display }) => {
  const { page, root, lab, requests, sockets, stored, titleDiagnostics } = await historical(display.page, display.api);
  const a = Date.UTC(2026, 10, 17, 4, 8, 10), b = Date.UTC(2026, 10, 17, 4, 8, 40);
  const evidence = lab.getByRole('region', { name: 'Selected interval evidence', exact: true, includeHidden: true });
  const comparison = lab.getByRole('region', { name: 'Interval comparison', exact: true, includeHidden: true });
  const compare = lab.getByRole('button', { name: `Compare interval ${interval(a)}`, exact: true });
  await event(lab, a).click();
  await expect(evidence.getByRole('heading', { level: 3 })).toHaveText(interval(a));
  await expect(evidenceValue(evidence, 'In-bin response')).toHaveText('-0.1540 bp');
  await expect(evidenceValue(evidence, 'Final group age')).toContainText('1.979s');
  await lab.getByRole('button', { name: 'Bookmark interval', exact: true }).click();
  await event(lab, b).click();
  await expect(evidence.getByRole('heading', { level: 3 })).toHaveText(interval(b));
  await expect(comparison.getByRole('table')).toHaveCount(1);
  await expect(comparison.getByRole('columnheader')).toHaveText([
    'Measure', /^A · bookmark\s*04:08:10–\s*04:08:20$/, /^B · selection\s*04:08:40–\s*04:08:50$/,
  ]);
  await expect(comparisonCells(comparison, 'Prints')).toHaveText(['32', '29']);
  await expect(comparisonCells(comparison, 'Known delta (BTC)')).toHaveText(['-4.99182', '-6.11926']);
  await expect(comparisonCells(comparison, 'Volume multiple')).toHaveText(['2.54×', '2.69×']);
  await expect(comparisonCells(comparison, 'In-bin response')).toHaveText(['-0.1540 bp', '+0.4438 bp']);
  await expect(comparisonCells(comparison, 'Event VWAP → next VWAP')).toHaveText(['-0.1976 bp', '+0.4646 bp']);
  await expect(comparisonCells(comparison, 'Final group → next VWAP')).toHaveText(['-0.1748 bp', '+0.0203 bp']);
  await expect(comparisonCells(comparison, 'Final group age')).toContainText(['1.979s', '1.948s']);
  await expect(comparison.locator('.flow-invest-note').filter({ hasText: /^In-bin response/ }))
    .toContainText(/In-bin response[^.]*first → last timestamp-group VWAP/);
  await expect(evidence.getByRole('definition', { includeHidden: true })).toHaveCount(0);
  const inputs = comparison.locator('details.flow-invest-inputs');
  const inputToggle = inputs.locator(':scope > summary');
  await inputToggle.click();
  await expect(inputs).toHaveAttribute('open', '');
  await expect(comparisonCells(inputs, 'Buy (BTC)')).toHaveText(['1.04561', '0.055']);
  await expect(comparisonCells(inputs, 'Sell (BTC)')).toHaveText(['6.03743', '6.17426']);
  await expect(comparisonCells(inputs, 'Volume (BTC)')).toHaveText(['7.08304', '6.22926']);
  await expect(evidenceValue(inputs, 'Final group · ns')).toHaveText([
    (BigInt(a + 8_021) * 1_000_000n).toString(), (BigInt(b + 8_052) * 1_000_000n).toString(),
  ]);
  await expect(evidenceValue(inputs, 'Final group age · ns')).toHaveText(['1979000000', '1948000000']);
  await expect(evidenceValue(inputs, 'Final group VWAP · derived decimal')).toHaveText(['64930', '64923']);
  await inputToggle.click();
  await expect(inputs).not.toHaveAttribute('open');
  await expect(comparison.getByRole('table')).toHaveCount(1);
  await expect(comparisonCells(comparison, 'Buy (BTC)')).toHaveCount(0);

  const flow = lab.getByRole('region', { name: 'Flow timeline', exact: true })
    .getByRole('slider', { name: 'Inspect flow interval', exact: true });
  await flow.focus();
  await flow.press('ArrowLeft');
  await expect(flow).toBeFocused();
  await expect(evidence.getByRole('heading', { level: 3 })).toHaveText(interval(b - 10_000));
  await flow.press('ArrowRight');
  await expect(flow).toBeFocused();
  await expect(flow).toHaveAttribute('aria-valuetext', new RegExp(interval(b)));
  await expect(event(lab, b)).toHaveAttribute('aria-pressed', 'true');
  await expect(evidence.getByRole('heading', { level: 3 })).toHaveText(interval(b));
  const intervalTitle = flow.locator('title').filter({ hasText: /^04:08:40–04:08:50 UTC;/ });
  await expect(intervalTitle).toContainText('known-side delta -6.11926');
  await expect(intervalTitle).toContainText('volume 6.22926 base');
  await expect(flow.locator(':scope > title')).toContainText(interval(b));

  await compare.focus();
  await compare.press('Enter');
  await expect(comparison).toBeFocused();

  await root.locator('summary').filter({ hasText: /^Set time$/ }).click();
  const clock = root.getByLabel('Historical clock', { exact: true });
  const transport = root.getByRole('slider', { name: 'Historical time', exact: true });
  const pending = 'Pending · next interval has not closed';
  const assertComparison = async (closed: boolean, hidden = false) => {
    // A's next interval is already closed. Only B's later evidence is pending;
    // absence must not be rendered as a measured zero or as in-bin response.
    // One DOM read binds every measured row to the same render. Read hidden
    // header text directly; accessible names can omit concealed descendants.
    await expect.poll(() => comparison.getByRole('row', { includeHidden: hidden }).evaluateAll(rows => {
      const values: Record<string, string[]> = {};
      for (const row of rows) {
        const label = row.querySelector('th[scope="row"]');
        if (!label) continue;
        const cells = values[label.textContent!.trim()] ??= [];
        for (const cell of row.querySelectorAll(':scope > td')) cells.push(cell.textContent!.trim());
      }
      return values;
    })).toMatchObject({
      'Event VWAP → next VWAP': ['-0.1976 bp', closed ? '+0.4646 bp' : pending],
      'Final group → next VWAP': ['-0.1748 bp', closed ? '+0.0203 bp' : pending],
      'In-bin response': ['-0.1540 bp', '+0.4438 bp'],
      'Final group age': ['1.979s', '1.948s'],
      'Prints': ['32', '29'],
      'Known delta (BTC)': ['-4.99182', '-6.11926'],
      'Volume multiple': ['2.54×', '2.69×'],
    });
    await expect(evidence.getByRole('definition', { includeHidden: true })).toHaveCount(0);
    await expect(evidence.getByRole('heading', { level: 3, includeHidden: hidden })).toHaveText(interval(b));
  };
  const assertSelected = async (closed: boolean, hidden = false) => {
    await expect(comparison).toHaveCount(0);
    await expect.poll(() => evidence.getByRole('term', { includeHidden: hidden }).evaluateAll(terms => {
      const values: Record<string, (string | undefined)[]> = {};
      for (const term of terms) {
        const definitions = values[term.textContent!.trim()] ??= [];
        definitions.push(term.nextElementSibling?.textContent?.trim());
      }
      return values;
    })).toMatchObject({
      'Event VWAP → next VWAP': [closed ? '+0.4646 bp' : pending],
      'Final group → next VWAP': [closed ? '+0.0203 bp' : pending],
      'In-bin response': ['+0.4438 bp'],
      'Final group age': ['1.948s'],
      'Prints': ['29'],
      'Known delta · BTC': ['-6.11926'],
      'Volume multiple': ['2.69×'],
      'Buy · BTC': ['0.055'],
      'Sell · BTC': ['6.17426'],
      'Volume · BTC': ['6.22926'],
    });
    await expect(evidence.getByRole('heading', { level: 3, includeHidden: hidden })).toHaveText(interval(b));
  };
  const reopenComparison = async () => {
    await compare.press('Enter');
    await expect(comparison).toBeFocused();
    await expect(compare).toHaveAttribute('aria-pressed', 'true');
  };
  for (const cursor of [b + 9_999, b + 19_998, b + 19_999, b + 19_998]) {
    await clock.fill(new Date(cursor).toISOString().slice(11, 23));
    await expect(transport).toHaveValue(String(cursor));
    await expect(root.getByTestId('study-playhead')).toHaveAttribute('datetime', new Date(cursor).toISOString());
    const closed = cursor === b + 19_999;
    await assertComparison(closed);
    await comparison.getByRole('button', { name: 'Close interval comparison', exact: true }).click();
    await expect(compare).toBeFocused();
    await assertSelected(closed);
    await reopenComparison();
    await assertComparison(closed);
  }

  // Hidden retained panels must rejoin the current prefix in both comparison
  // and single-view states, including concealed DOM before either reopens.
  const investigationToggle = lab.getByRole('button', { name: 'Investigation', exact: true });
  const timelineToggle = lab.getByRole('button', { name: 'Timeline', exact: true });
  for (const comparing of [true, false]) {
    await clock.fill('04:08:59.999');
    await expect(transport).toHaveValue(String(b + 19_999));
    if (!comparing) {
      await comparison.press('Escape');
      await expect(compare).toBeFocused();
    }
    const assertCurrent = comparing ? assertComparison : assertSelected;
    await assertCurrent(true);
    await investigationToggle.click();
    await timelineToggle.click();
    await expect(investigationToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(timelineToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(evidence).toBeHidden();
    await clock.fill('04:08:49.999');
    await expect(transport).toHaveValue(String(b + 9_999));
    await assertCurrent(false, true);
    await expect(lab.locator('.flow-investigation')).not.toContainText('+0.4646 bp');
    await expect(lab.locator('.flow-investigation')).not.toContainText('+0.0203 bp');
    const concealedIntervalTitle = lab.locator('.flow-lab-timeline svg title')
      .filter({ hasText: /^04:08:40–04:08:50 UTC;/ });
    await expect(concealedIntervalTitle).toContainText('Event VWAP → next VWAP: Unavailable');
    await expect(concealedIntervalTitle).toContainText('Final group → next VWAP: Unavailable');
    await expect(concealedIntervalTitle).toContainText('In-bin response (first → last exact timestamp-group VWAP): +0.4438 bp');
    await expect(concealedIntervalTitle).toContainText('Final group age: 1.948s (1948000000 ns) to exclusive cutoff');
    await investigationToggle.focus();
    await investigationToggle.press('Enter');
    await expect(investigationToggle).toBeFocused();
    await expect(investigationToggle).toHaveAttribute('aria-pressed', 'true');
    await assertCurrent(false);
    await timelineToggle.click();
    await expect(timelineToggle).toHaveAttribute('aria-pressed', 'true');
    await expect(flow).toHaveAttribute('aria-valuetext', new RegExp(interval(b)));
    await expect(intervalTitle).toContainText('Event VWAP → next VWAP: Unavailable');
    await expect(intervalTitle).toContainText('Final group → next VWAP: Unavailable');
    await expect(recall(lab, a)).toBeVisible();
    if (!comparing) {
      await reopenComparison();
      await assertComparison(false);
    }
  }
  await expect(root.getByRole('button', { name: 'Play historical study', exact: true })).toBeVisible();
  await expect(transport).toHaveValue(String(b + 9_999));
  expect(titleDiagnostics).toEqual([]);
  expect(await storage(page)).toEqual(stored);
  expect(requests).toEqual([]);
  expect(sockets).toEqual([]);
  expect(await owners(display.api)).toEqual([]);
});

test('comparison closes to the active bookmark after an explicit switch and a nonterminal width roundtrip', async ({ display }) => {
  const { page, lab } = await historical(display.page, display.api);
  const a = Date.UTC(2026, 10, 17, 4, 8, 10);
  const b = Date.UTC(2026, 10, 17, 4, 8, 40);
  const c = Date.UTC(2026, 10, 17, 4, 8, 50);
  const comparison = lab.getByRole('region', { name: 'Interval comparison', exact: true });
  const compareA = lab.getByRole('button', { name: `Compare interval ${interval(a)}`, exact: true });
  const compareB = lab.getByRole('button', { name: `Compare interval ${interval(b)}`, exact: true });
  const headers = comparison.getByRole('columnheader');
  const width = lab.getByRole('combobox', { name: 'Flow interval', exact: true });
  const selection = lab.getByLabel('Selected interval; use Left and Right arrows, Home or End', { exact: true });

  await event(lab, a).click();
  await lab.getByRole('button', { name: 'Bookmark interval', exact: true }).click();
  await event(lab, b).click();
  await lab.getByRole('button', { name: 'Bookmark interval', exact: true }).click();
  await event(lab, c).click();
  await compareA.focus();
  await compareA.press('Enter');
  await expect(comparison).toBeFocused();
  await expect(headers).toHaveText(['Measure', new RegExp(`A · bookmark\\s*${interval(a)}`), new RegExp(`B · selection\\s*${interval(c)}`)]);
  await comparison.getByRole('button', { name: 'Close interval comparison', exact: true }).click();
  await expect(compareA).toBeFocused();

  await compareB.focus();
  await compareB.press('Enter');
  await expect(comparison).toBeFocused();
  await expect(headers).toHaveText(['Measure', new RegExp(`A · bookmark\\s*${interval(b)}`), new RegExp(`B · selection\\s*${interval(c)}`)]);
  await comparison.press('Escape');
  await expect(compareB).toBeFocused();

  await compareB.press('Enter');
  await expect(comparison).toBeFocused();
  await event(lab, b).click();
  await width.selectOption('30');
  await expect(selection).toContainText(interval(Date.UTC(2026, 10, 17, 4, 8, 30), 30));
  await expect(compareB).toHaveCount(0);
  await width.selectOption('10');
  await expect(event(lab, b)).toHaveAttribute('aria-pressed', 'true');
  await expect(selection).toContainText(interval(b));
  await event(lab, c).click();
  await expect(headers).toHaveText(['Measure', new RegExp(`A · bookmark\\s*${interval(b)}`), new RegExp(`B · selection\\s*${interval(c)}`)]);
  await comparison.getByRole('button', { name: 'Close interval comparison', exact: true }).click();
  await expect(compareB).toBeFocused();
  await page.close();
});

test('historical extract end makes both adjacent benchmarks unavailable, not forever pending', async ({ display }) => {
  const { page, root, lab } = await historical(display.page, display.api);
  const b = Date.UTC(2026, 10, 17, 4, 8, 40);
  const last = Date.UTC(2026, 10, 17, 4, 10, 20);
  const clock = root.getByRole('slider', { name: 'Historical time', exact: true });
  const evidence = lab.getByRole('region', { name: 'Selected interval evidence', exact: true });
  const comparison = lab.getByRole('region', { name: 'Interval comparison', exact: true });
  const next = comparisonCells(comparison, 'Event VWAP → next VWAP');
  const final = comparisonCells(comparison, 'Final group → next VWAP');
  const beyond = /^Unavailable · .*beyond (?:the )?(?:historical )?extract/i;

  await event(lab, b).click();
  await root.locator('summary').filter({ hasText: /^Set time$/ }).click();
  await root.getByLabel('Historical clock', { exact: true }).fill('04:08:59.998');
  await expect(clock).toHaveValue(String(b + 19_998));
  await expect(evidenceValue(evidence, 'Event VWAP → next VWAP')).toHaveText('Pending · next interval has not closed');
  await expect(evidenceValue(evidence, 'Final group → next VWAP')).toHaveText('Pending · next interval has not closed');

  await clock.focus();
  await clock.press('End');
  await expect(clock).toHaveValue(String(study.endMs));
  await event(lab, last).click();
  await expect(evidence.getByRole('heading', { level: 3 })).toHaveText(interval(last));
  await expect(evidenceValue(evidence, 'Event VWAP → next VWAP')).toHaveText(beyond);
  await expect(evidenceValue(evidence, 'Final group → next VWAP')).toHaveText(beyond);
  const flow = lab.getByRole('region', { name: 'Flow timeline', exact: true })
    .getByRole('slider', { name: 'Inspect flow interval', exact: true });
  await flow.focus();
  await flow.press('End');
  await expect(flow).toHaveAttribute('aria-valuetext', /04:10:30–04:10:40/);
  await expect(evidence.getByRole('heading', { level: 3 })).toHaveText(interval(last + 10_000));
  await expect(evidenceValue(evidence, 'Event VWAP → next VWAP')).toHaveText(beyond);
  await expect(evidenceValue(evidence, 'Final group → next VWAP')).toHaveText(beyond);
  await event(lab, b).click();
  await lab.getByRole('button', { name: 'Bookmark interval', exact: true }).click();
  await event(lab, last).click();
  await expect(comparison).toBeVisible();
  await expect(next.nth(1)).toHaveText(beyond);
  await expect(final.nth(1)).toHaveText(beyond);
  await page.close();
});

test('phone keyboard comparison exposes both benchmark rows without clipping', async ({ display }) => {
  const { page, lab } = await historical(display.page, display.api);
  await page.setViewportSize({ width: 390, height: 844 });
  const a = Date.UTC(2026, 10, 17, 4, 8, 10);
  const b = Date.UTC(2026, 10, 17, 4, 8, 40);
  await event(lab, a).click();
  await lab.getByRole('button', { name: 'Bookmark interval', exact: true }).click();
  await event(lab, b).click();
  const compare = lab.getByRole('button', { name: `Compare interval ${interval(a)}`, exact: true });
  await compare.focus();
  await compare.press('Enter');
  const comparison = lab.getByRole('region', { name: 'Interval comparison', exact: true });
  await expect(comparison).toBeFocused();
  await page.keyboard.press('Tab');
  const close = comparison.getByRole('button', { name: 'Close interval comparison', exact: true });
  await expect(close).toBeFocused();
  const headers = comparison.getByRole('columnheader');
  await expect(headers).toHaveText([
    'Measure', /^A · bookmark\s*04:08:10–\s*04:08:20$/, /^B · selection\s*04:08:40–\s*04:08:50$/,
  ]);
  await expect(comparisonCells(comparison, 'Event VWAP → next VWAP')).toHaveText(['-0.1976 bp', '+0.4646 bp']);
  await expect(comparisonCells(comparison, 'Final group → next VWAP')).toHaveText(['-0.1748 bp', '+0.0203 bp']);
  await expect(comparisonCells(comparison, 'Final group age')).toContainText(['1.979s', '1.948s']);
  await horizontalContainment(page);
  for (const target of [
    close, headers.nth(1), headers.nth(2),
    ...['Event VWAP → next VWAP', 'Final group → next VWAP'].flatMap(label => {
      const row = comparison.getByRole('row').filter({ has: page.getByRole('rowheader', { name: label, exact: true }) });
      return [row.getByRole('rowheader'), row.getByRole('cell').nth(0), row.getByRole('cell').nth(1)];
    }),
  ]) await expectUnclipped(target);
  await page.close();
});

test('ETH rebucketing keeps the selected instant and explains CVD resets without moving the playhead', async ({ display }) => {
  const { page, root, lab, requests, sockets, stored, titleDiagnostics } = await historical(display.page, display.api);
  await root.getByRole('button', { name: 'Select ETH perpetual', exact: true }).click();
  await root.locator('summary').filter({ hasText: /^Set time$/ }).click();
  await root.getByLabel('Historical clock', { exact: true }).fill('04:09:49.999');
  const cursor = Date.UTC(2026, 10, 17, 4, 9, 49, 999);
  const transport = root.getByRole('slider', { name: 'Historical time', exact: true });
  const playhead = root.getByTestId('study-playhead');
  await expect(transport).toHaveValue(String(cursor));
  const start = Date.UTC(2026, 10, 17, 4, 9, 40);
  await event(lab, start).click();
  const width = lab.getByRole('combobox', { name: 'Flow interval', exact: true });
  const timeline = lab.getByRole('region', { name: 'Flow timeline', exact: true });
  const readout = timeline.getByRole('group');
  const flow = timeline.getByRole('slider', { name: 'Inspect flow interval', exact: true });
  const evidence = lab.getByRole('region', { name: 'Selected interval evidence', exact: true });
  const selection = lab.getByLabel('Selected interval; use Left and Right arrows, Home or End', { exact: true });

  // Select once at ten seconds. Each width must keep the latest included
  // instant (49.999), not rerank the event or retain its old starting instant.
  for (const seconds of [5, 10, 5, 10]) {
    await width.selectOption(String(seconds));
    const selectedStart = seconds === 5 ? start + 5_000 : start;
    const selectedInterval = interval(selectedStart, seconds);
    await expect(event(lab, selectedStart, seconds)).toHaveAttribute('aria-pressed', 'true');
    await expect(evidence.getByRole('heading', { level: 3 })).toHaveText(selectedInterval);
    await expect(selection).toContainText(selectedInterval);
    await expect(flow).toHaveAttribute('aria-valuetext', new RegExp(selectedInterval));
    await expect(readout).toContainText(seconds === 5
      ? /CVD since 04:09:40 UTC · prior bin empty · \+0\.7276(?![\d.])/
      : /CVD since 04:06:00 UTC · extract start · -286\.6875(?![\d.])/);
    await expect(transport).toHaveValue(String(cursor));
    await expect(playhead).toHaveAttribute('datetime', new Date(cursor).toISOString());
    await expect(root.getByRole('button', { name: 'Play historical study', exact: true })).toBeVisible();
  }

  await root.getByRole('button', { name: 'Market overview', exact: true }).click();
  const overview = root.getByRole('region', { name: 'Crossed fill cumulative delta', exact: true });
  await expect(overview.getByRole('img')).toHaveAccessibleName(
    'Extract-wide observed signed total since 04:06:00 UTC; observed 5-second buckets through 04:09:49 UTC; gaps remain unjoined, not segmented CVD; arrow keys inspect observed buckets',
  );
  await expect(overview.locator('.study-analytic-metrics').getByText('-286.6875', { exact: true })).toBeVisible();
  await expect(transport).toHaveValue(String(cursor));
  await expect(playhead).toHaveAttribute('datetime', new Date(cursor).toISOString());
  expect(titleDiagnostics).toEqual([]);
  expect(await storage(page)).toEqual(stored);
  expect(requests).toEqual([]);
  expect(sockets).toEqual([]);
  expect(await owners(display.api)).toEqual([]);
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

  // Inspect the same painted receipt through Tape, without adding a clock or
  // requiring this real, bounded native window to contain executions.
  const selectedEvidence = lab.getByRole('region', { name: 'Selected interval evidence', exact: true });
  const nativePrints = Number(await evidenceValue(selectedEvidence, 'Prints').innerText());
  await lab.getByRole('button', { name: 'Tape', exact: true }).click();
  const tape = lab.getByRole('region', { name: 'Execution tape', exact: true });
  await expect(tape).toBeVisible();
  await expect(dialog.getByText('Frozen inspection only', { exact: true })).toBeVisible();
  await expect(lab.getByText('Elapsed · admission frontier', { exact: true })).toBeVisible();
  await expect(lab.getByRole('button', { name: /^(?:Jump to interval|Jump to group|Follow tape|Freeze replay)$/ })).toHaveCount(0);
  const timestampEvidence = tape.getByRole('region', { name: 'Timestamp evidence', exact: true });
  const groups = tape.getByRole('button', { name: /^Inspect group / });
  if (nativePrints > 0) {
    await expect(groups.first()).toBeVisible();
    await expect(timestampEvidence).toBeVisible();
    await timestampEvidence.getByRole('button', { name: 'All group prints', exact: true }).click();
    const constituents = timestampEvidence.locator('li').filter({
      has: page.getByRole('button', { name: /^Select constituent \d+/ }),
    });
    await expect(constituents.first()).toBeVisible();
    const count = await constituents.count();
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(nativePrints);
    let groupFrontier: string | null = null;
    for (let index = 0; index < count; index++) {
      const constituent = constituents.nth(index);
      const receipt = await constituent.getByText('Original Receipt (monotonic ns)', { exact: true })
        .locator('+ dd').innerText();
      const frontier = await constituent.getByText('Admission Frontier (monotonic ns)', { exact: true })
        .locator('+ dd').innerText();
      expect(receipt).toMatch(/^\d+$/);
      expect(frontier).toMatch(/^\d+$/);
      // Late receipts may share a frontier; equality is allowed, not required.
      expect(BigInt(receipt)).toBeLessThanOrEqual(BigInt(frontier));
      if (groupFrontier === null) groupFrontier = frontier;
      else expect(frontier).toBe(groupFrontier);
    }
  } else {
    await expect(groups).toHaveCount(0);
    await expect(timestampEvidence).toHaveCount(0);
  }
  const tapeSnapshot = await tape.innerText();
  const duringTape = await json<Frame>(api, `/api/v1/sessions/${selected.session_id}`);
  await expect.poll(async () => (await json<Frame>(api, `/api/v1/sessions/${selected.session_id}`)).frame_id)
    .not.toBe(duringTape.frame_id);
  await expect(tape).toHaveText(tapeSnapshot, { useInnerText: true });
  await expect(dialog).toHaveAttribute('data-view-id', painted!);
  await expect(dialog).toHaveAttribute('data-generation', selected.generation);
  await expect(chart).toHaveAttribute('data-painted-view-id', painted!);
  expect(mutations).toEqual([]);
  expect(sockets).toEqual([]);
  // No pin or interval change: the original snapshot and modal-return checks
  // below still exercise the same footprint interface and selected interval.
  await lab.getByRole('button', { name: 'Footprint', exact: true }).click();
  await expect(tape).toBeHidden();
  await expect(lab.getByRole('region', { name: 'Executed footprint', exact: true })).toBeVisible();
  await expect(lab).toHaveText(snapshot, { useInnerText: true });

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
