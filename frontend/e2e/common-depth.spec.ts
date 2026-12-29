import { expect, type Page } from '@playwright/test';
import type { Frame, NativeMarketData } from '../src/api';
import { test } from './demo-fixture';
import { readFixtureCatalog } from './fixture-http';

// Real paused offline demo, native receipts and real canvas only. The route guard
// denies outside traffic; it never substitutes market evidence or application state.

async function seek(page: Page, delivery: string) {
  await page.getByRole('navigation', { name: 'Task navigation', exact: true })
    .getByRole('button', { name: 'Capture & Replay', exact: true }).click();
  const committed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/replay'
    && response.request().method() === 'POST' && response.ok()).then(response => response.json() as Promise<Frame>);
  const drained = page.waitForResponse(async response => {
    if (new URL(response.url()).pathname !== '/api/v1/market-data' || response.request().method() !== 'POST' || !response.ok()) return false;
    const frame = await committed;
    const input = response.request().postDataJSON() as Pick<Frame, 'session_id' | 'generation'>;
    if (input.session_id !== frame.session_id || input.generation !== frame.generation) return false;
    const batch = await response.json() as NativeMarketData;
    return batch.session_id === frame.session_id && batch.generation === frame.generation && !batch.has_more;
  });
  // Join both observers immediately, including when a real control fails or
  // document teardown rejects the other still-pending response wait.
  const [frame, response] = await Promise.all([
    committed,
    drained,
    (async () => {
      await page.getByRole('textbox', { name: 'Seek delivery', exact: true }).fill(delivery);
      await page.getByRole('button', { name: 'Seek', exact: true }).click();
    })(),
  ]);
  expect(frame.status).toBe('paused');
  expect(frame.replay?.cursor.delivery_index).toBe(delivery);
  const batch = await response.json() as NativeMarketData;
  // The layout control belongs to Market, not the seek task.
  await page.getByRole('navigation', { name: 'Task navigation', exact: true })
    .getByRole('button', { name: 'Market', exact: true }).click();
  await expect(page.getByRole('main', { name: 'Market', exact: true })).toBeVisible();
  return { frame, batch };
}

function decimal(text: string) {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) throw new Error(`Invalid native decimal: ${text}`);
  return { coefficient: BigInt(`${match[1]}${match[2]}${match[3] ?? ''}`), scale: (match[3]?.length ?? 0) - Number(match[4] ?? 0) };
}

function units(text: string, scale: number) {
  const value = decimal(text);
  return value.coefficient * 10n ** BigInt(scale - value.scale);
}

test('common depth reconciles native symmetric support, resets on rewind and stays accessible', async ({ page, createdDemo }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const catalog = await readFixtureCatalog(page.request);
  const source = catalog.sources.find(item => item.mode === 'demo' && item.status === 'ready');
  if (!source) throw new Error('A ready offline native demo is required');
  expect(source.synthetic).toBe(true);
  await page.goto(`/?source=${encodeURIComponent(source.id)}`);
  await expect(page.locator('.status')).toContainText('Connected');
  const initial = await createdDemo();
  expect(initial.source.id).toBe(source.id);
  expect(initial.status).toBe('paused');
  const primary = catalog.instruments.find(item => item.instrument_id === initial.selection.instrument_id);
  if (!primary || !initial.replay) throw new Error('The demo must expose its primary instrument and replay cursor');
  expect(primary.metadata_status).toBe('verified');
  expect(primary.quantity_unit).toBe('base');
  await page.getByRole('button', { name: /^Venue:/ }).click();
  await page.getByRole('listbox', { name: 'Venue', exact: true }).getByRole('option').filter({ hasText: primary.instrument_id }).click();
  const delivery = (BigInt(initial.replay.total_deliveries) / 2n).toString();
  const { frame, batch } = await seek(page, delivery);
  expect(frame.selection.instrument_id).toBe(primary.instrument_id);
  const books = batch.books.filter(book => book.instrument_id === primary.instrument_id);
  expect(books).toHaveLength(1);
  const book = books[0];
  expect(book.eligibility?.eligible).toBe(true);
  expect(book.bids.length).toBeGreaterThan(0);
  expect(book.asks.length).toBeGreaterThan(0);
  const levels = [...book.bids, ...book.asks];
  for (const level of levels) expect(level.base_quantity).not.toBeNull();
  // Independent integer arithmetic: midpoint and inclusive band membership never
  // pass through binary floats. Only the final percentage is a display number.
  const priceScale = Math.max(0, ...levels.map(level => decimal(level.price).scale)) + 1;
  const sizeScale = Math.max(0, ...levels.map(level => decimal(level.base_quantity!).scale));
  const bids = book.bids.map(level => ({ price: units(level.price, priceScale), size: units(level.base_quantity!, sizeScale) }));
  const asks = book.asks.map(level => ({ price: units(level.price, priceScale), size: units(level.base_quantity!, sizeScale) }));
  const bestBid = bids.reduce((best, level) => level.price > best ? level.price : best, bids[0].price);
  const bestAsk = asks.reduce((best, level) => level.price < best ? level.price : best, asks[0].price);
  expect(bestBid < bestAsk).toBe(true);
  const midpoint = (bestBid + bestAsk) / 2n;
  const low = bids.reduce((edge, level) => level.price < edge ? level.price : edge, bestBid);
  const high = asks.reduce((edge, level) => level.price > edge ? level.price : edge, bestAsk);
  const radius = midpoint - low < high - midpoint ? midpoint - low : high - midpoint;
  expect(bestBid >= midpoint - radius && bestAsk <= midpoint + radius).toBe(true);
  const bid = bids.reduce((sum, level) => sum + (level.price >= midpoint - radius && level.price <= midpoint + radius ? level.size : 0n), 0n);
  const ask = asks.reduce((sum, level) => sum + (level.price >= midpoint - radius && level.price <= midpoint + radius ? level.size : 0n), 0n);
  expect(bid + ask > 0n).toBe(true);
  const percent = Number(bid - ask) / Number(bid + ask) * 100;
  const expected = percent === 0 ? '0.0000%' : `${percent > 0 ? '+' : '-'}${Math.abs(percent) < 0.0001 ? '<0.0001' : Math.abs(percent).toFixed(4)}%`;

  await page.getByRole('combobox', { name: 'Layout preset', exact: true }).selectOption('execution');
  const panel = page.getByRole('region', { name: 'Book Imbalance', exact: true });
  const meter = panel.getByRole('meter', { name: 'Common depth imbalance', exact: true });
  await expect(meter).toHaveAttribute('aria-valuetext', expected);
  await expect(panel.locator('.panel-value')).toHaveText(expected);
  await expect(panel.locator('.obi-scope')).toContainText(`${primary.quote.ticker} · 1 eligible member`);
  const scope = await panel.locator('.obi-scope').innerText();
  const shownRadius = /Adaptive ±(\S+)/.exec(scope);
  expect(shownRadius).not.toBeNull();
  expect(units(shownRadius![1], priceScale)).toBe(radius);
  const bidText = await panel.locator('.obi-quantity').nth(0).innerText();
  const askText = await panel.locator('.obi-quantity').nth(1).innerText();
  expect(units(bidText, sizeScale)).toBe(bid);
  expect(units(askText, sizeScale)).toBe(ask);
  await expect(panel.locator('.obi-volumes')).toHaveText(`Bid ${bidText} / Ask ${askText} base units`);
  await expect(panel.locator('.obi-caption')).toContainText('Observed snapshots · variable radius · not event OFI or synchronized executable depth');
  const canvas = panel.locator('canvas');
  await canvas.scrollIntoViewIfNeeded();
  await expect(canvas).toBeVisible();
  await expect.poll(() => canvas.evaluate(node => {
    const canvas = node as HTMLCanvasElement;
    if (!canvas.width || !canvas.height) return false;
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 4; i < pixels.length; i += 4) {
      if (pixels[i] !== pixels[0] || pixels[i + 1] !== pixels[1] || pixels[i + 2] !== pixels[2]) return true;
    }
    return false;
  })).toBe(true);
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error('The real OBI canvas must have visible geometry');
  await page.mouse.move(bounds.x + bounds.width - 1, bounds.y + bounds.height / 2);
  const tooltip = page.getByRole('tooltip');
  const radiusRow = tooltip.locator('.tooltip-row').filter({ has: page.getByText('Adaptive radius', { exact: true }) });
  await expect(radiusRow.locator('span')).toHaveText('Adaptive radius');
  await expect(radiusRow.locator('strong')).toHaveText(`±${shownRadius![1]} ${primary.quote.ticker}`);
  const membersRow = tooltip.locator('.tooltip-row').filter({ has: page.getByText('Eligible members', { exact: true }) });
  await expect(membersRow.locator('span')).toHaveText('Eligible members');
  await expect(membersRow.locator('strong')).toHaveText('1');

  const summary = panel.locator('.legend-hint > summary');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await summary.focus();
    await page.keyboard.press('Enter');
    await expect(panel.locator('.legend-hint')).toHaveAttribute('open', '');
    await expect(panel.locator('.legend-hint')).toContainText('Both best quotes must lie inside; endpoints are included');
    expect(await panel.locator('.obi-gauge').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.keyboard.press('Enter');
    await expect(panel.locator('.legend-hint')).not.toHaveAttribute('open');
  }
  // Inspect the real paused history at a narrow cursor position where neither
  // side has room for the tooltip's preferred width.
  await page.setViewportSize({ width: 390, height: 844 });
  await canvas.scrollIntoViewIfNeeded();
  const narrowBounds = await canvas.boundingBox();
  if (!narrowBounds) throw new Error('The narrow OBI canvas must have visible geometry');
  expect(narrowBounds.x).toBeLessThan(120);
  expect(narrowBounds.x + narrowBounds.width).toBeGreaterThan(120);
  await page.mouse.move(120, narrowBounds.y + narrowBounds.height / 2);
  await expect(tooltip).toBeVisible();
  const bidRow = tooltip.locator('.tooltip-row').filter({ has: page.getByText('Bid depth', { exact: true }) });
  const askRow = tooltip.locator('.tooltip-row').filter({ has: page.getByText('Ask depth', { exact: true }) });
  await expect(bidRow.locator('strong')).toHaveText(`${bidText} base units`);
  await expect(askRow.locator('strong')).toHaveText(`${askText} base units`);
  await expect.poll(() => tooltip.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return rect.left >= 12 && rect.right <= window.innerWidth - 12
      && rect.top >= 12 && rect.bottom <= window.innerHeight - 12;
  })).toBe(true);
  for (const row of [bidRow, askRow]) {
    expect(await row.locator('strong').evaluate(node => {
      const tooltip = node.closest('[role="tooltip"]')!;
      const bounds = tooltip.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(node);
      return node.scrollWidth <= node.clientWidth && [...text.getClientRects()].every(rect =>
        rect.left >= bounds.left && rect.right <= bounds.right
        && rect.top >= bounds.top && rect.bottom <= bounds.bottom);
    })).toBe(true);
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  const { frame: rewound, batch: empty } = await seek(page, '0');
  expect(rewound.session_id).toBe(frame.session_id);
  expect(rewound.generation).not.toBe(frame.generation);
  expect(empty.highwater).toBe('0');
  expect(empty.cursor.delivery).toBe('0');
  expect(empty.trades).toHaveLength(0);
  expect(empty.books.filter(book => book.eligibility?.eligible)).toHaveLength(0);
  await expect(panel.locator('.panel-value')).toHaveText('Unavailable');
  await expect(meter).toHaveCount(0);
  await expect(panel.locator('.obi-volumes')).toHaveCount(0);
  await expect(panel.locator('.obi-scope')).toHaveCount(0);
  await expect(panel.locator('.obi-unavailable')).toHaveText(/^OBI unavailable: (?!no supported current snapshot).+/);
  const depth = page.getByRole('region', { name: 'Order book depth', exact: true });
  const missingDepth = depth.getByText('No eligible grouped depth. Unknown coverage is not zero.', { exact: true });
  await expect(depth).toBeVisible();
  await expect(missingDepth).toBeVisible();
  await expect(depth.getByTestId('grouped-ladder')).toHaveCount(0);
  await seek(page, delivery);
  await expect(depth.getByTestId('grouped-ladder')).toBeVisible();
  await expect(missingDepth).toHaveCount(0);
  await expect(meter).toHaveAttribute('aria-valuetext', expected);
  await expect(panel.locator('.obi-legend')).toContainText(`EMA ${expected}`);
});
