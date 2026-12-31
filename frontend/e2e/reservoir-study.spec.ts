import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { Study } from '../src/history/study-model';
import { test } from './display-fixture';

const source = JSON.parse(readFileSync(new URL('../src/history/reservoir.json', import.meta.url), 'utf8')) as Study;
const day = (hour: number, minute: number, second = 0) => Date.UTC(2026, 10, 17, hour, minute, second);
const first = day(4, 6);
const initial = day(4, 9, 31);
const last = day(4, 10, 30);

async function sessions(api: APIRequestContext) {
  const response = await api.get('/api/v1/sessions', { timeout: 2000, maxRedirects: 0 });
  try {
    expect(response.ok()).toBe(true);
    return (await response.json() as { sessions: { id: string }[] }).sessions;
  } finally { await response.dispose(); }
}

async function storage(page: Page) {
  // Observe the real browser stores, without seeding state or replacing APIs.
  return page.evaluate(async () => ({
    local: Object.entries(localStorage), session: Object.entries(sessionStorage),
    databases: await indexedDB.databases(), caches: await caches.keys(),
    workers: (await navigator.serviceWorker.getRegistrations()).map(worker => worker.scope),
  }));
}

const marketNames = source.markets.map(item => `Select ${item.symbol} perpetual`);

async function temporalEvidence(page: Page, cursor: number, symbol = 'BTC') {
  const root = page.getByTestId('reservoir-study');
  const market = source.markets.find(item => item.symbol === symbol)!;
  const iso = new Date(cursor).toISOString();
  const playhead = root.getByTestId('study-playhead');
  // Wait only for the cursor commit. Re-read it with all its evidence in one
  // observation, without retrying a wrong clock, book, candle or execution.
  await expect(playhead).toHaveAttribute('datetime', iso);
  const snapshot = await playhead
    .or(root.getByRole('slider', { name: 'Historical time', exact: true }))
    .or(root.getByLabel('Historical clock', { exact: true }))
    .or(root.getByRole('button', { name: /^(Play|Pause) historical study$/ }))
    .or(root.getByRole('button', { name: /^Select .+ perpetual$/ }))
    .or(root.locator('[data-study-chart]'))
    .or(root.getByRole('region', { name: /^(Sampled L2|Crossed executions)$/ }))
    .evaluateAll((nodes, names) => {
      // Consume each role match once: duplicates and a Pause control must fail too.
      const take = (selector: string) => {
        const index = nodes.findIndex(node => node.matches(selector));
        if (index === -1) throw new Error(`Missing study evidence: ${selector}`);
        return nodes.splice(index, 1)[0]!;
      };
      const named = (name: string) => take(`[aria-label="${name}"]:not([aria-labelledby])`);
      const visible = (node: Element) => {
        const { width, height } = node.getBoundingClientRect();
        return width > 0 && height > 0 && node.checkVisibility({ visibilityProperty: true });
      };
      const times = (node: Element) => Array.from(node.querySelectorAll('time'), time => time.getAttribute('datetime'));
      const head = take('[data-testid="study-playhead"]');
      const slider = named('Historical time') as HTMLInputElement;
      const clock = named('Historical clock') as HTMLInputElement;
      const play = named('Play historical study');
      const chart = take('[data-study-chart]');
      const sampled = named('Sampled L2');
      const tape = named('Crossed executions');
      const markets = names.map(name => {
        const button = named(name);
        return { name, pressed: button.getAttribute('aria-pressed'), times: times(button) };
      });
      return {
        datetime: head.getAttribute('datetime'), text: head.textContent,
        slider: slider.value, clock: clock.valueAsNumber, playVisible: visible(play),
        unexpected: nodes.map(node => node.getAttribute('aria-label')),
        chart: {
          visible: visible(chart), label: chart.getAttribute('aria-label'),
          count: chart.getAttribute('data-candle-count'), end: chart.getAttribute('data-last-closed-end'),
        },
        markets,
        book: {
          visible: visible(sampled), ms: sampled.getAttribute('data-book-ms'), times: times(sampled),
          block: sampled.querySelector('.history-book-provenance span')?.textContent,
        },
        trades: Array.from(tape.querySelectorAll('tbody tr, tr[data-trade-ms]'), row => ({
          ms: row.getAttribute('data-trade-ms'), times: times(row),
        })),
      };
    }, marketNames);

  const closed = market.candles.findLastIndex(bar => bar[0] + 60_000 <= cursor);
  const book = market.books.findLast(item => item[0] <= cursor);
  if (cursor === first) expect(book).toBeUndefined();
  else expect(book).toBeDefined();
  const crossed = market.trades.findLastIndex(item => item[0] <= cursor) + 1;
  if (crossed) expect(snapshot.trades.length).toBeGreaterThan(0);
  expect(snapshot, `${symbol} evidence at ${iso}`).toEqual({
    datetime: iso, text: iso.slice(11, 23),
    slider: String(cursor), clock: cursor - day(0, 0), playVisible: true, unexpected: [],
    chart: {
      visible: true, label: `${symbol} historical publisher candles`,
      count: String(closed + 1), end: new Date(market.candles[closed]![0] + 60_000).toISOString(),
    },
    markets: source.markets.map((item, index) => {
      const latest = item.candles.findLast(bar => bar[0] + 60_000 <= cursor);
      return {
        name: marketNames[index], pressed: String(item.symbol === symbol),
        times: latest ? [new Date(latest[0] + 60_000).toISOString()] : [],
      };
    }),
    book: {
      visible: true, ms: book ? String(book[0]) : null, times: book ? [new Date(book[0]).toISOString()] : [],
      block: book ? `Block ${book[1]}` : 'No sample at cursor',
    },
    trades: Array.from({ length: Math.min(crossed, snapshot.trades.length) }, (_, offset) => {
      const ms = market.trades[crossed - 1 - offset]![0];
      return { ms: String(ms), times: [new Date(ms).toISOString()] };
    }),
  });
}

async function noRootOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() =>
    document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
  )).toBe(true);
}

test('licensed historical study is offline, bounded, inspectable and responsive in the real packaged display', async ({ display }) => {
  const { page: terminal, api, origin } = display;
  expect(new URL(origin).hostname).toBe('127.0.0.1');
  const entry = terminal.getByRole('link', { name: 'Open historical study' });
  if (!await entry.isVisible()) await terminal.locator('summary').filter({ hasText: /^Data source$/ }).click();
  await expect(entry).toHaveAttribute('href', '/?study=reservoir');
  // The fixture boots the normal display first. Close its real owner before entering
  // the study so backend cleanup cannot masquerade as study isolation.
  await terminal.close();
  await expect.poll(() => sessions(api), { message: 'Normal display releases its owner before the study opens' }).toEqual([]);

  const page = await terminal.context().newPage();
  const apiRequests: string[] = [], websockets: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) apiRequests.push(`${request.method()} ${url.pathname}`);
  });
  page.on('websocket', socket => websockets.push(socket.url()));
  await page.goto('/?study=reservoir');
  const root = page.getByRole('main', { name: 'Historical reservoir study' });
  await expect(root).toBeVisible();
  await expect(root).toHaveAttribute('data-testid', 'reservoir-study');
  await expect(root.getByText('Historical', { exact: true })).toBeVisible();
  await expect(root).toContainText('17 Nov 2026 UTC');
  await expect(root.getByRole('link', { name: 'Return to normal terminal' })).toHaveAttribute('href', '/');
  const chartCredit = root.getByRole('link', { name: 'Charts by TradingView', exact: true });
  const chartLibraryCredit = root.getByRole('link', { name: 'Charting by TradingView', exact: true });
  const license = root.getByRole('link', { name: /CC BY/i });
  const issuer = root.getByRole('link', { name: 'Hydromancer B.V.' });
  const reservoir = root.getByRole('link', { name: /Hydromancer Reservoir/ });
  const mirror = root.getByRole('link', { name: 'Official HF mirror revision 6b40203b4363771c26d4b1ecfda7dca92263e3d4', exact: true });
  for (const link of [chartCredit, chartLibraryCredit, license, issuer, reservoir, mirror]) await expect(link).toBeVisible();
  await expect(chartCredit).toHaveAttribute('href', 'https://www.tradingview.com/');
  await expect(chartLibraryCredit).toHaveAttribute('href', /tradingview\.com/i);
  await expect(license).toHaveAttribute('href', 'https://creativecommons.org/licenses/by/4.0/');
  await expect(issuer).toHaveAttribute('href', 'https://hydromancer.xyz/');
  await expect(reservoir).toHaveAttribute('href', 'https://reservoir.hydromancer.xyz/');
  await expect(mirror).toHaveAttribute('href', /huggingface\.co\/.*6b40203b4363771c26d4b1ecfda7dca92263e3d4/);
  await expect(root).toContainText(/Hyperliquid/i);
  await expect(root.getByRole('button', { name: 'Select BTC perpetual' })).toHaveAttribute('aria-pressed', 'true');
  await expect(root.getByRole('img', { name: /Historical BTC 1-minute UTC candlesticks and base volume/ })).toBeVisible();
  await expect(root.locator('[data-study-chart] canvas').first()).toBeVisible();
  await expect(root.getByRole('combobox', { name: 'Historical speed' })).toHaveValue('4');
  await expect(root.getByRole('button', { name: 'Play historical study' })).toBeVisible();

  const timeline = root.getByRole('slider', { name: 'Historical time' });
  await expect(timeline).toHaveAttribute('min', String(first));
  await expect(timeline).toHaveAttribute('max', String(last));
  await expect(timeline).toHaveValue(String(initial));
  await temporalEvidence(page, initial);
  const stored = await storage(page);
  expect(stored).toEqual({ local: [], session: [], databases: [], caches: [], workers: [] });
  await noRootOverflow(page);

  await root.getByRole('button', { name: 'Select HYPE perpetual' }).click();
  await expect(root.getByRole('button', { name: 'Select HYPE perpetual' })).toHaveAttribute('aria-pressed', 'true');
  await expect(root.locator('[data-study-chart]')).toHaveAttribute('aria-label', 'HYPE historical publisher candles');
  await expect(root.getByLabel('Selected market evidence')).toContainText('HYPE / USDC');
  await temporalEvidence(page, initial, 'HYPE');
  await root.getByRole('button', { name: 'Select BTC perpetual' }).click();
  await expect(root.getByRole('button', { name: 'Select BTC perpetual' })).toHaveAttribute('aria-pressed', 'true');
  await expect(root.locator('[data-study-chart]')).toHaveAttribute('aria-label', 'BTC historical publisher candles');
  await expect(root.getByLabel('Selected market evidence')).toContainText('BTC / USDT');
  await temporalEvidence(page, initial);

  await timeline.focus();
  await timeline.press('ArrowLeft');
  await expect(timeline).toHaveValue(String(initial - 1000));
  await temporalEvidence(page, initial - 1000);
  await timeline.press('ArrowRight');
  await expect(timeline).toHaveValue(String(initial));
  await temporalEvidence(page, initial);
  await timeline.press('Home');
  await expect(timeline).toHaveValue(String(first));
  await temporalEvidence(page, first);
  const countAtStart = Number(await root.locator('[data-study-chart]').getAttribute('data-candle-count'));
  await timeline.press('ArrowLeft');
  await expect(timeline).toHaveValue(String(first));
  await timeline.press('End');
  await expect(timeline).toHaveValue(String(last));
  await temporalEvidence(page, last);
  const countAtEnd = Number(await root.locator('[data-study-chart]').getAttribute('data-candle-count'));
  expect(countAtEnd).toBeGreaterThan(countAtStart);
  await timeline.press('ArrowRight');
  await expect(timeline).toHaveValue(String(last));
  await timeline.press('ArrowLeft');
  await expect(timeline).toHaveValue(String(last - 1000));
  await root.getByRole('button', { name: 'Play historical study' }).click();
  await expect(timeline).toHaveValue(String(last));
  await expect(root.getByRole('button', { name: 'Play historical study' })).toBeVisible();
  await expect(root.getByRole('button', { name: 'Pause historical study' })).toHaveCount(0);
  await temporalEvidence(page, last);
  await expect(root.getByText(/\bstale\b/i)).toHaveCount(0);
  await expect(root.locator('.hero-freshness, .source-banner, [data-testid="replay-step"]')).toHaveCount(0);

  for (const viewport of [{ width: 390, height: 844 }, { width: 834, height: 390 }, { width: 1440, height: 670 }]) {
    await page.setViewportSize(viewport);
    await expect(root).toBeVisible();
    await expect(root.locator('[data-study-chart]')).toBeVisible();
    if (viewport.height === 670) {
      const layout = await root.locator('.study-chart-cell, .study-depth-cell, .study-footer')
        .evaluateAll(elements => elements.map(element => {
          const rect = element.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, height: rect.height };
        }));
      expect(layout).toHaveLength(3);
      expect(layout[0]!.height, 'Upper price chart retains usable height').toBeGreaterThan(120);
      expect(layout[1]!.height, 'Sampled depth retains usable height').toBeGreaterThan(120);
      for (const rect of layout) {
        expect(rect.top).toBeGreaterThanOrEqual(0);
        expect(rect.bottom).toBeLessThanOrEqual(viewport.height + 1);
      }
      await expect(license).toBeVisible();
    }
    const flow = root.getByRole('region', { name: 'Crossed fill cumulative delta' });
    const plot = flow.getByRole('img');
    await plot.scrollIntoViewIfNeeded();
    const bar = plot.locator('rect.study-flow-bar').filter({
      has: page.locator('title', { hasText: /^04:08:40 UTC · Δ / }),
    });
    await expect(bar).toHaveCount(1);
    const title = await bar.locator('title').textContent();
    const valuesInBar = title?.match(/^04:08:40 UTC · Δ ([^ ]+) · max \|Δ\| [^ ]+ · Extract-wide observed signed total since 04:06:00 UTC: ([^ ]+)$/);
    expect(valuesInBar).toBeTruthy();
    await flow.locator('.study-analytic-inspection').scrollIntoViewIfNeeded();
    await expect(plot).toBeInViewport();
    const x = await bar.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return bounds.left + bounds.width / 2;
    });
    const plotBounds = await plot.boundingBox();
    expect(plotBounds).not.toBeNull();
    await page.mouse.move(x, plotBounds!.y + plotBounds!.height / 2);
    const inspection = flow.locator('.study-analytic-inspection');
    const values = inspection.locator('.study-flow-inspection-values > span');
    await expect(values.first()).toHaveText('04:08:40–04:08:45 UTC');
    await expect(values.nth(1)).toContainText('Δ');
    await expect(values.nth(1).locator('b')).toHaveAttribute('title', valuesInBar![1]!);
    await expect(values.nth(2)).toContainText('Observed Σ');
    await expect(values.nth(2).locator('b')).toHaveAttribute('title', valuesInBar![2]!);
    await expect(inspection.locator('.study-flow-extract-anchor')).toHaveText('Extract-wide observed signed total since 04:06:00 UTC');
    await expect.poll(() => inspection.evaluate(element => {
      const cell = element.closest('.study-flow-cell')!.getBoundingClientRect();
      const outer = element.getBoundingClientRect();
      const fields = [...element.querySelectorAll('.study-flow-inspection-values > span')].slice(0, 3);
      const anchor = element.querySelector('.study-flow-extract-anchor')!;
      if (fields.length !== 3) return false;
      const fits = (rect: DOMRect, bounds: DOMRect) =>
        rect.width > 0 && rect.height > 0
        && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1
        && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
      const textRects = (node: Element) => {
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        const rects: DOMRect[] = [];
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          if (!text.textContent?.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(text);
          rects.push(...range.getClientRects());
        }
        return rects;
      };
      const fieldRects = fields.map(field => field.getBoundingClientRect());
      const anchorRect = anchor.getBoundingClientRect();
      const visibleText = [...fields, anchor].every(node => {
        const rects = textRects(node);
        if (!rects.length) return false;
        return rects.every(rect => {
          if (!fits(rect, outer) || !fits(rect, cell)) return false;
          for (let ancestor: Element | null = node; ancestor; ancestor = ancestor.parentElement) {
            const style = getComputedStyle(ancestor);
            const bounds = ancestor.getBoundingClientRect();
            if (/(hidden|clip|auto|scroll)/.test(style.overflowX)
              && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1)) return false;
            if (/(hidden|clip|auto|scroll)/.test(style.overflowY)
              && (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1)) return false;
          }
          return rect.left >= -1 && rect.right <= innerWidth + 1
            && rect.top >= -1 && rect.bottom <= innerHeight + 1;
        });
      });
      return visibleText && fieldRects.every(rect => fits(rect, outer))
        && Math.max(...fieldRects.map(rect => rect.top)) - Math.min(...fieldRects.map(rect => rect.top)) <= 1
        && fits(anchorRect, outer) && fits(anchorRect, cell)
        && anchorRect.top >= Math.max(...fieldRects.map(rect => rect.bottom)) - 1;
    }), { message: 'Hovered values and the complete extract anchor remain unclipped in the flow cell' }).toBe(true);
    await noRootOverflow(page);
  }
  await page.setViewportSize({ width: 1440, height: 430 });
  const footer = root.locator('.study-footer');
  expect(await root.evaluate(element => element.scrollHeight > element.clientHeight),
    'Very short windows scroll the study rather than cropping chart or licensing').toBe(true);
  await footer.scrollIntoViewIfNeeded();
  await expect(license).toBeInViewport();
  await root.locator('.study-chart-cell').scrollIntoViewIfNeeded();
  await expect(root.locator('[data-study-chart]')).toBeInViewport();
  await noRootOverflow(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await noRootOverflow(page);
  expect(await storage(page)).toEqual(stored);
  await page.reload();
  await expect(root).toBeVisible();
  await expect(timeline).toHaveValue(String(initial));
  await expect(root.getByRole('button', { name: 'Select BTC perpetual' })).toHaveAttribute('aria-pressed', 'true');
  await expect(root.getByRole('button', { name: 'Play historical study' })).toBeVisible();
  expect(await storage(page)).toEqual(stored);
  expect(apiRequests).toEqual([]);
  expect(websockets).toEqual([]);
  expect(await sessions(api)).toEqual([]);
});

test('historical arrows retain seconds while execution steps preserve exact tied timestamps and pause', async ({ display }) => {
  const { page: terminal, api } = display;
  await terminal.close();
  await expect.poll(() => sessions(api)).toEqual([]);
  const page = await terminal.context().newPage();
  await page.setViewportSize({ width: 1920, height: 1080 });
  const apiRequests: string[] = [], websockets: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) apiRequests.push(`${request.method()} ${url.pathname}`);
  });
  page.on('websocket', socket => websockets.push(socket.url()));
  await page.goto('/?study=reservoir');

  const root = page.getByTestId('reservoir-study');
  const timeline = root.getByRole('slider', { name: 'Historical time' });
  const play = root.getByRole('button', { name: 'Play historical study', exact: true });
  const previous = root.getByRole('button', { name: 'Previous execution', exact: true });
  const next = root.getByRole('button', { name: 'Next execution', exact: true });
  await expect(root).toBeVisible();
  await expect(timeline).toHaveValue(String(initial));
  await expect(root.locator('[data-study-chart]')).toBeVisible();
  // Mount the lazy React workspace before controlling browser scheduling.
  // Execution controls, not clock manipulation, must stop playback.
  const now = new Date('2026-11-17T04:09:31Z');
  await page.clock.install({ time: now });
  await page.clock.pauseAt(new Date(now.getTime() + 1000));
  await root.locator('summary').filter({ hasText: /^Set time$/ }).click();
  const clock = root.getByLabel('Historical clock', { exact: true });
  const stored = await storage(page);
  const market = source.markets.find(item => item.symbol === 'BTC')!;
  const tiedMs = day(4, 8, 13) + 950;
  const times = [...new Set(market.trades.map(trade => trade[0]))];
  const index = times.indexOf(tiedMs);
  const before = times[index - 1]!;
  const after = times[index + 1]!;
  expect(before).toBeLessThan(tiedMs);
  expect(after).toBeGreaterThan(tiedMs);
  const tiedRows = root.getByRole('region', { name: 'Crossed executions' }).locator(`tr[data-trade-ms="${tiedMs}"]`);
  const tiedTrades = market.trades.filter(trade => trade[0] === tiedMs);
  expect(tiedTrades).toHaveLength(2);
  expect(tiedTrades).toEqual(expect.arrayContaining([
    [tiedMs, 'sell', '64930', '0.01232'],
    [tiedMs, 'buy', '64931', '0.02802'],
  ]));
  const execution = root.getByRole('group', { name: 'Latest crossed executions', exact: true });
  const neutral = await root.evaluate(element => getComputedStyle(element).color);
  const expectNeutralGroup = async () => {
    await expect(execution.getByText('Latest timestamp group', { exact: true })).toBeVisible();
    await expect(execution.locator('strong')).toHaveCSS('color', neutral);
    const amounts = execution.locator('.study-group-volumes > span');
    await expect(amounts).toHaveCount(2);
    for (const amount of await amounts.all()) {
      await expect(amount).toBeVisible();
      await expect(amount).toHaveCSS('color', neutral);
    }
  };
  const expectMixedHeader = async () => {
    await expectNeutralGroup();
    await expect(execution.getByText('≈ 64930.694 USDT VWAP', { exact: true })).toBeVisible();
    await expect(execution.getByText('Buy 0.02802 BTC', { exact: true })).toBeVisible();
    await expect(execution.getByText('Sell 0.01232 BTC', { exact: true })).toBeVisible();
    await expect(execution).toContainText('2 fills · 04:08:13.950 UTC');
    await expect(execution.locator('time')).toHaveAttribute('datetime', '2026-11-17T04:08:13.950Z');
  };
  const expectUnclippedHeader = async () => {
    await execution.scrollIntoViewIfNeeded();
    expect(await execution.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          if (rect.left < Math.max(0, bounds.left) - 1
            || rect.right > Math.min(innerWidth, bounds.right) + 1
            || rect.top < Math.max(0, bounds.top) - 1
            || rect.bottom > Math.min(innerHeight, bounds.bottom) + 1) return false;
        }
      }
      return element.scrollWidth <= element.clientWidth + 1;
    }), 'Every visible header number fits its cell and viewport without clipping').toBe(true);
  };

  const expectCursor = (ms: number) => temporalEvidence(page, ms);
  const setClock = async (ms: number) => {
    await clock.fill(new Date(ms).toISOString().slice(11, 23));
    await expectCursor(ms);
  };
  const geometry = () => root.locator('.study-readout, [data-study-chart]').evaluateAll(elements => elements.map(element => {
    const { y, height } = element.getBoundingClientRect();
    return { y, height };
  }));
  const expectSteadyGeometry = async () => {
    const current = await geometry();
    expect(current).toHaveLength(2);
    for (let index = 0; index < current.length; index++) {
      expect(Math.abs(current[index]!.y - uniqueGeometry[index]!.y), 'Execution ties do not move the readout or price chart').toBeLessThanOrEqual(0.5);
      expect(Math.abs(current[index]!.height - uniqueGeometry[index]!.height), 'Execution ties do not resize the readout or price chart').toBeLessThanOrEqual(0.5);
    }
  };
  const expectTies = async () => {
    await expectMixedHeader();
    await expectSteadyGeometry();
    await expect(tiedRows).toHaveCount(tiedTrades.length);
    expect(await tiedRows.evaluateAll(rows => rows.map(row => ({
      side: row.getAttribute('data-side'),
      price: row.querySelectorAll('td')[1]?.textContent,
      size: row.querySelectorAll('td')[2]?.textContent,
    })))).toEqual([...tiedTrades].reverse().map(trade => ({ side: trade[1], price: trade[2], size: trade[3] })));
  };

  await setClock(tiedMs - 1);
  await expect(execution.getByText('LAST CROSSED FILL', { exact: true })).toBeVisible();
  const uniqueGeometry: { y: number; height: number }[] = await geometry();
  expect(uniqueGeometry).toHaveLength(2);
  for (const bounds of uniqueGeometry) expect(bounds.height).toBeGreaterThan(0);
  await expect(tiedRows).toHaveCount(0);
  await expect(execution.locator('time')).not.toHaveAttribute('datetime', '2026-11-17T04:08:13.950Z');
  await play.click();
  await expect(root.getByRole('button', { name: 'Pause historical study', exact: true })).toBeVisible();
  await next.click();
  await page.clock.runFor(1000);
  await expectCursor(tiedMs);
  await expectTies();
  await next.click();
  await expectCursor(after);
  await expectSteadyGeometry();
  await previous.click();
  await expectCursor(tiedMs);
  await expectTies();
  await play.click();
  await previous.click();
  await page.clock.runFor(1000);
  await expectCursor(before);
  await expect(execution.getByText('LAST CROSSED FILL', { exact: true })).toBeVisible();
  await expectSteadyGeometry();
  await expect(tiedRows).toHaveCount(0);
  await expect(execution.locator('time')).toHaveAttribute('datetime', new Date(before).toISOString());
  await next.click();
  await expectCursor(tiedMs);
  await expectTies();

  // Repeated keydowns model a held key; each repeat keeps the fractional cursor
  // rather than rounding to a second or also applying the native 1ms step.
  await timeline.focus();
  try {
    for (let repeat = 1; repeat <= 3; repeat++) {
      await page.keyboard.down('ArrowLeft');
      await expectCursor(tiedMs - repeat * 1000);
    }
  } finally { await page.keyboard.up('ArrowLeft'); }
  try {
    for (let repeat = 1; repeat <= 3; repeat++) {
      await page.keyboard.down('ArrowRight');
      await expectCursor(tiedMs - (3 - repeat) * 1000);
    }
  } finally { await page.keyboard.up('ArrowRight'); }
  await timeline.press('ArrowDown');
  await expectCursor(tiedMs - 1000);
  await timeline.press('ArrowUp');
  await expectCursor(tiedMs);
  await expectTies();

  // Inspect real text bounds and computed colors, not just matching class names.
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 834, height: 390 }]) {
    await page.setViewportSize(viewport);
    await expectMixedHeader();
    await expectUnclippedHeader();
    await noRootOverflow(page);
    if (viewport.width === 390) {
      const cells = await root.locator('.study-readout > div').evaluateAll(elements => elements.map(element => {
        const { x, y, width } = element.getBoundingClientRect();
        return { x, y, width };
      }));
      expect(cells).toHaveLength(4);
      expect(Math.abs(cells[2]!.y - cells[3]!.y), 'Sampled touch and execution evidence share a compact row').toBeLessThanOrEqual(0.5);
      expect(cells[3]!.x).toBeGreaterThanOrEqual(cells[2]!.x + cells[2]!.width - 0.5);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await setClock(day(4, 8, 40) + 612);
  await expectNeutralGroup();
  await expect(execution.getByText('Buy 0 BTC', { exact: true })).toBeVisible();
  await expect(execution.getByText('Sell 6.16114 BTC', { exact: true })).toBeVisible();
  await expect(execution).toContainText('21 fills · 04:08:40.612 UTC');

  for (const side of ['buy', 'sell'] as const) {
    const unique = market.trades.find((trade, row, trades) => trade[0] > tiedMs && trade[1] === side
      && trades[row - 1]?.[0] !== trade[0] && trades[row + 1]?.[0] !== trade[0])!;
    expect(unique, `A unique ${side} execution is retained`).toBeDefined();
    await setClock(unique[0]);
    await expect(execution.getByText('LAST CROSSED FILL', { exact: true })).toBeVisible();
    await expect(execution.locator('strong')).toHaveText(`${unique[2]} USDT · ${unique[3]} BTC`);
    await expect(execution).toContainText(`${side.toUpperCase()} · ${new Date(unique[0]).toISOString().slice(11, 23)} UTC`);
    const sideColor = await root.locator(`.study-readout-item .study-${side}`).first()
      .evaluate(element => getComputedStyle(element).color);
    expect(sideColor).not.toBe(neutral);
    await expect(execution.locator('strong')).toHaveCSS('color', sideColor);
    await expect(execution.getByText('Latest timestamp group', { exact: true })).toHaveCount(0);
  }
  await setClock(tiedMs);
  await expectMixedHeader();

  // The first book sample need not exist one millisecond into the window.
  await clock.fill(new Date(first + 1).toISOString().slice(11, 23));
  await expect(timeline).toHaveValue(String(first + 1));
  await expect(clock).toHaveJSProperty('valueAsNumber', first + 1 - day(0, 0));
  await timeline.press('ArrowLeft');
  await expectCursor(first);
  await timeline.press('ArrowLeft');
  await expectCursor(first);
  await expect(previous).toBeDisabled();
  await expect(execution.getByText('No crossed fills in window', { exact: true })).toBeVisible();
  await expect(execution.locator('strong')).toHaveText('—');
  await expect(execution.locator('strong')).toHaveCSS('color', neutral);
  await expect(execution.locator('time')).toHaveCount(0);
  const lastExecution = times.at(-1)!;
  expect(lastExecution).toBeLessThan(last);
  await setClock(lastExecution);
  await expect(next).toBeEnabled();
  await play.click();
  await next.click();
  await page.clock.runFor(1000);
  await expectCursor(last);
  await expect(next).toBeDisabled();
  await setClock(last - 1);
  await timeline.press('ArrowRight');
  await expectCursor(last);
  await timeline.press('ArrowRight');
  await expectCursor(last);
  await expect(next).toBeDisabled();
  await timeline.press('Home');
  await expectCursor(first);
  await timeline.press('End');
  await expectCursor(last);

  expect(await storage(page)).toEqual(stored);
  expect(apiRequests).toEqual([]);
  expect(websockets).toEqual([]);
  expect(await sessions(api)).toEqual([]);
});
