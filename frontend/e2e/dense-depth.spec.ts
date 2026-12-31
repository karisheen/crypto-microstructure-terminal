import { expect, type Locator, type Page } from '@playwright/test';
import type { Catalog, Frame, VisualColumn, VisualGrid } from '../src/api';
import { compareDepth } from '../src/depth-ladder-model';
import { addExact } from '../src/history/flow-bins';
import { mergeVisualGrid } from '../src/workspace';
import { test as base } from './demo-fixture';
import { fixtureHttp, readFixtureCatalog } from './fixture-http';

interface DenseEvidence {
  ready?: DOMStringMap;
  click?: DOMStringMap;
  frozen?: DOMStringMap;
  receipts: Record<string, unknown>[];
  sampleCount?: number;
  samplesChecked?: number;
}

const test = base.extend<{ evidence: DenseEvidence }>({
  evidence: async ({ viewport }, use, info) => {
    const evidence: DenseEvidence = { receipts: [] };
    await use(evidence);
    await info.attach('dense-depth.json', { body: JSON.stringify({ viewport, ...evidence }), contentType: 'application/json' });
  },
});

test.use({
  viewport: { width: 1920, height: 1080 },
  // Repeated DOM snapshots serialize thousands of SVG cells per action. Keep failure
  // timings, images and sources, and attach compact grid evidence on every run.
  trace: { mode: 'retain-on-failure', snapshots: false, screenshots: true, sources: true, attachments: true },
});

async function axisAndWindow(plot: Locator, sampleIndex: number, prices: readonly string[]) {
  // Browser reads rendered cells and layout; real controls alone change navigation and scroll.
  await expect.poll(() => plot.evaluate((element, { sampleIndex, prices }) => {
    const axis = element.querySelector<SVGSVGElement>('.lab-depth__price-axis')!;
    const surface = element.querySelector<SVGSVGElement>('.lab-depth__surface > svg')!;
    const bounds = element.getBoundingClientRect(), fixed = axis.getBoundingClientRect();
    const labels = [...axis.querySelectorAll('text:not(.lab-depth__axis-title)')];
    const lines = [...surface.querySelectorAll('.lab-depth__grid')];
    const title = axis.querySelector<SVGTextElement>('.lab-depth__axis-title')!;
    const parts = title.querySelectorAll('tspan').length ? [...title.querySelectorAll('tspan')] : [title];
    const group = surface.querySelector(`[data-sample="${sampleIndex}"]`);
    const inView = (cell: Element) => {
      const rect = cell.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0
        && rect.left >= fixed.right - 1 && rect.right <= bounds.right + 1
        && rect.bottom > bounds.top && rect.top < bounds.bottom;
    };
    const cells = [...(group?.querySelectorAll('.lab-depth__cell') ?? [])];
    const visible = cells.filter(inView);
    const mounted = [...surface.querySelectorAll('[data-sample]')].map(node => Number(node.getAttribute('data-sample')));
    const column = Number(group?.querySelector('.lab-depth__sample')?.getAttribute('width')) + 6;
    const first = Math.floor(element.scrollLeft / column);
    const last = Math.ceil((element.scrollLeft + element.clientWidth - fixed.width) / column);
    const start = Math.max(0, first - 1), end = Math.min(48, last + 1);
    return {
      fixed: Math.abs(fixed.left - bounds.left - element.clientLeft) < 1,
      priceReserve: fixed.width >= Math.max(94, ...prices.map(price => price.length * 6.5 + 20)),
      titleFits: parts.every(part => {
        const rect = part.getBoundingClientRect();
        return rect.width > 0 && rect.left >= fixed.left && rect.right <= fixed.right;
      }),
      aligned: labels.length > 0 && labels.length === lines.length
        && labels.every((label, index) => Math.abs(label.getBoundingClientRect().bottom
          - lines[index]!.getBoundingClientRect().top) < 8),
      visibleAxis: labels.some(label => {
        const rect = label.getBoundingClientRect();
        return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
      }),
      bounded: mounted.length > 0 && mounted.length <= Math.ceil(element.clientWidth / 120) + 4,
      windowMatches: mounted.length === end - start
        && mounted.every((position, offset) => position === start + offset),
      dense: cells.length === 256,
      bid: visible.some(cell => cell.classList.contains('lab-depth__cell--bid')
        && Boolean(cell.querySelector('title')?.textContent?.trim())),
      ask: visible.some(cell => cell.classList.contains('lab-depth__cell--ask')
        && Boolean(cell.querySelector('title')?.textContent?.trim())),
    };
  }, { sampleIndex, prices })).toEqual({
    fixed: true, priceReserve: true, titleFits: true, aligned: true, visibleAxis: true,
    bounded: true, windowMatches: true, dense: true, bid: true, ask: true,
  });
}

async function exactSample(depth: Locator, sampleIndex: number, view: VisualGrid, expected: VisualColumn) {
  const samples = depth.getByRole('combobox', { name: 'Observed depth sample', exact: true });
  const price = depth.getByRole('combobox', { name: 'Depth evidence price', exact: true });
  const selected = depth.getByRole('region', { name: 'Selected depth evidence', exact: true });
  const plot = depth.locator('.lab-depth__plot');
  await expect(samples).toHaveValue(String(sampleIndex));
  const label = (await samples.locator('option:checked').innerText()).split(' · ')[1]!;
  await expect(selected.locator('.lab-depth__evidence > span').first().locator('b')).toHaveText(label);
  const technical = selected.locator('details.lab-depth__technical');
  if (await technical.getAttribute('open') === null) await technical.locator(':scope > summary').click();
  const references = await technical.locator('.lab-depth__reference').evaluateAll(nodes => nodes.map(node => ({
    label: node.querySelector('b')?.textContent,
    time: node.textContent?.match(/t=(-?\d+) ns · observed=(-?\d+) ns/)?.slice(1),
    fields: Object.fromEntries([...node.querySelectorAll('dt')].map(term =>
      [term.textContent?.trim(), term.nextElementSibling?.textContent?.trim()])),
  })));
  const current = references.filter(reference => reference.label === label);
  expect(current).toHaveLength(1);
  const reference = current[0]!;
  expect(reference.time).toEqual([expected.time_ns, expected.asof!.receive_mono_ns]);
  const fields = [
    ['Session', 'session_id'], ['Clock', 'clock_id'], ['Ingest ordinal', 'ingest_ordinal'],
    ['Event index', 'event_index'], ['Receive monotonic (ns)', 'receive_mono_ns'],
  ] as const;
  const matches = view.columns.filter(column => column.time_ns === reference.time![0] && column.asof
    && column.asof.receive_mono_ns === reference.time![1]
    && fields.every(([name, field]) => reference.fields[name] === column.asof![field]));
  expect(matches).toHaveLength(1);
  expect(matches[0]).toEqual(expected);
  expect(reference.fields.Clock).toBe(view.clock_id);
  expect(BigInt(expected.time_ns) >= BigInt(view.start_ns)
    && BigInt(expected.time_ns) < BigInt(view.end_ns)
    && BigInt(expected.asof!.receive_mono_ns) <= BigInt(expected.time_ns)).toBe(true);
  await technical.locator(':scope > summary').click();
  await plot.scrollIntoViewIfNeeded();

  const options = await price.locator('option').evaluateAll((nodes: HTMLOptionElement[]) => nodes.map(option => ({
    value: option.value, text: option.textContent!,
  })));
  const column = plot.locator(`[data-sample="${sampleIndex}"]`);
  const cells = await column.locator('.lab-depth__cell').evaluateAll(nodes => nodes.map(cell => ({
    row: cell.getAttribute('data-row'), title: cell.querySelector('title')?.textContent,
  })));
  expect(options.length).toBe(256);
  expect(cells.length).toBe(256);
  const byRow = new Map(cells.map(cell => [cell.row, cell.title]));
  expect(byRow.size).toBe(256);
  const prices = new Map(view.prices.map((value, index) => [value, index]));
  const sides = { bid: new Set<string>(), ask: new Set<string>() };
  const mismatches: string[] = [];
  for (const option of options) {
    const parsed = option.text.match(/^\[([^,]+), ([^)]+)\) (.+?) · (bid|ask)(?: · decrease\/rebound)?$/);
    if (!parsed) { mismatches.push(`${option.value}: malformed option ${option.text}`); continue; }
    const [, low, high, quote, side] = parsed;
    const row = prices.get(low!);
    if (row === undefined || high !== addExact(low!, view.price_step)) {
      mismatches.push(`${option.value}: wrong price bin ${low}, ${high}`); continue;
    }
    const sideName = side as 'bid' | 'ask';
    sides[sideName].add(low!);
    const size = expected.cells[row]![sideName === 'bid' ? 0 : 1];
    const title = byRow.get(option.value);
    if (typeof size !== 'string' || !title?.startsWith(`${side} · price bin [${low}, ${high}) ${quote} · size ${size} base units`)
      || !title.includes(` · ${label}`) || (size === '0' && !title.includes('(measured zero)'))) {
      mismatches.push(`${option.value}: wrong cell title ${title}`);
    }
  }
  expect(mismatches).toEqual([]);
  expect([...sides.bid].sort()).toEqual([...view.prices].sort());
  expect([...sides.ask].sort()).toEqual([...view.prices].sort());
  const chosen = await price.inputValue();
  await expect(column.locator(`.lab-depth__cell[data-row="${chosen}"]`)).toBeInViewport();
  await expect.poll(() => plot.evaluate((element, { sampleIndex, chosen }) => {
    const cell = element.querySelector(`[data-sample="${sampleIndex}"] .lab-depth__cell[data-row="${chosen}"]`);
    const overlay = element.querySelector('.lab-depth__row-selection');
    if (!cell || !overlay) return false;
    const actual = cell.getBoundingClientRect(), selected = overlay.getBoundingClientRect();
    return (['x', 'y', 'width', 'height'] as const).every(field => Math.abs(actual[field] - selected[field]) < 1);
  }, { sampleIndex, chosen })).toBe(true);
}

async function openDenseDepth(page: Page, createdDemo: () => Promise<Frame>, evidence: DenseEvidence) {
  const diagnostics: string[] = [], pageErrors: string[] = [];
  page.on('console', message => {
    if ((message.type() === 'warning' || message.type() === 'error') && /title/i.test(message.text())) diagnostics.push(message.text());
  });
  page.on('pageerror', error => pageErrors.push(error.message));
  const catalog = await readFixtureCatalog(page.request);
  const demo = catalog.sources.find(source => source.mode === 'demo' && source.status === 'ready' && source.synthetic);
  if (!demo) throw new Error('Dense depth requires the ready offline synthetic demo');
  await page.goto(`/?source=${encodeURIComponent(demo.id)}`);
  await expect(page.locator('.status')).toContainText('Connected');
  const initial = await createdDemo();
  expect(initial.source.id).toBe(demo.id);
  expect(initial.source.synthetic).toBe(true);
  expect(initial.status).toBe('paused');
  expect(initial.replay?.total_deliveries).toBe('6970');
  const response = await page.request.get(`/api/v1/instruments?source_id=${encodeURIComponent(demo.id)}&include_sources=false`, fixtureHttp);
  expect(response.ok()).toBe(true);
  const instruments = await response.json() as Catalog;
  await response.dispose();
  const primary = instruments.instruments.find(item => item.venue === 'binance-global'
    && item.base.ticker === 'BTC' && item.market_type === 'spot'
    && item.metadata_status === 'verified' && item.quantity_unit === 'base');
  if (!primary) throw new Error('Verified base-unit demo BTC spot instrument is required');
  let admitted = initial;
  if (initial.selection.instrument_id !== primary.instrument_id) {
    const watchlist = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: /^Watchlist$/ }) });
    if (await watchlist.getAttribute('open') === null) await watchlist.locator(':scope > summary').click();
    await page.getByLabel('Search instruments', { exact: true }).fill(primary.instrument_id);
    const selecting = page.waitForResponse(result => {
      if (new URL(result.url()).pathname !== '/api/v1/subscriptions' || result.request().method() !== 'POST') return false;
      const body = result.request().postDataJSON();
      return body.session_id === initial.session_id && body.generation === initial.generation
        && body.instrument_id === primary.instrument_id;
    });
    await page.getByTitle(primary.instrument_id, { exact: true }).click();
    const selected = await selecting;
    expect(selected.ok()).toBe(true);
    admitted = await selected.json() as Frame;
    expect(admitted.session_id).toBe(initial.session_id);
    expect(admitted.generation).not.toBe(initial.generation);
    expect(admitted.source.id).toBe(demo.id);
    expect(admitted.source.synthetic).toBe(true);
    expect(admitted.selection.instrument_id).toBe(primary.instrument_id);
    expect(admitted.error).toBeNull();
  }
  await expect(page.locator('header.market-context')).toHaveAttribute('data-primary-instrument', primary.instrument_id);
  await page.getByRole('navigation', { name: 'Task navigation', exact: true })
    .getByRole('button', { name: 'Capture & Replay', exact: true }).click();
  const seeking = page.waitForResponse(result => {
    if (new URL(result.url()).pathname !== '/api/v1/replay' || result.request().method() !== 'POST') return false;
    const body = result.request().postDataJSON();
    return body.session_id === admitted.session_id && body.generation === admitted.generation && body.action === 'seek';
  });
  await page.getByRole('textbox', { name: 'Seek delivery', exact: true }).fill('3485');
  await page.getByRole('button', { name: 'Seek', exact: true }).click();
  const sought = await seeking;
  expect(sought.ok()).toBe(true);
  const frame = await sought.json() as Frame;
  expect(frame.session_id).toBe(initial.session_id);
  expect(frame.generation).not.toBe(admitted.generation);
  expect(frame.source.id).toBe(demo.id);
  expect(frame.source.synthetic).toBe(true);
  expect(frame.error).toBeNull();
  expect(frame.selection.instrument_id).toBe(primary.instrument_id);
  expect(frame.replay?.cursor.delivery_index).toBe('3485');
  expect(frame.status).toBe('paused');
  expect(frame.book?.instrument_id).toBe(primary.instrument_id);
  expect(frame.book?.bids.length).toBeGreaterThan(0);
  expect(frame.book?.asks.length).toBeGreaterThan(0);
  await expect(page.locator('.replay-controls .cursor')).toContainText('3485 / 6970');
  const cursorAtAdmission = await page.locator('.replay-controls .cursor').innerText();
  const receipts = new Map<string, VisualGrid>();
  let previous: VisualGrid | null = null;
  const receiptErrors: unknown[] = [], receiptReads: Promise<void>[] = [];
  page.on('response', response => {
    if (new URL(response.url()).pathname !== '/api/v1/visualization' || response.request().method() !== 'POST') return;
    const body = response.request().postDataJSON();
    if (body.session_id !== frame.session_id || body.generation !== frame.generation) return;
    // Process in response order, not in the order Playwright finishes reading bodies.
    receiptReads.push((receiptReads.at(-1) ?? Promise.resolve()).then(async () => {
      expect(response.ok()).toBe(true);
      const next = await response.json() as VisualGrid;
      const summary: Record<string, unknown> = {
        viewId: next.view_id, gridId: next.grid_id, scopeId: next.time_axis.scope_id,
        generation: next.generation, replace: next.replace, afterColumn: body.after_column,
        nextAfter: next.next_after, receivedColumns: next.columns.length,
      };
      evidence.receipts.push(summary);
      expect(next.generation).toBe(frame.generation);
      expect(next.instrument_id).toBe(primary.instrument_id);
      expect(next.view_id).toBeTruthy();
      expect(receipts.has(next.view_id)).toBe(false);
      if (!next.replace) {
        if (!previous?.next_after) throw new Error('Incremental depth receipt without an observed base');
        expect(body.after_column).toBe(previous.next_after);
        for (const field of ['grid_id', 'clock_id', 'time_axis', 'start_ns', 'end_ns', 'now_ns',
          'bucket_ns', 'rows', 'price_min', 'price_step', 'prices', 'next_after'] as const) {
          expect(next[field]).toEqual(previous[field]);
        }
      }
      const view = mergeVisualGrid(previous, next);
      summary['mergedColumns'] = view.columns.length;
      if (!next.replace) expect(view.columns).toEqual(previous!.columns);
      receipts.set(view.view_id, view);
      previous = view;
    }).catch((error: unknown) => { receiptErrors.push(error); }));
  });
  await page.getByRole('navigation', { name: 'Task navigation', exact: true })
    .getByRole('button', { name: 'Market', exact: true }).click();
  await expect(page.getByRole('main', { name: 'Market', exact: true })).toBeVisible();
  await page.getByRole('tablist', { name: 'Chart workspace', exact: true })
    .getByRole('tab', { name: 'Resting', exact: true }).click();
  const pane = page.getByTestId('chart-pane-heatmap');
  const chart = pane.getByTestId('market-charts');
  await expect(chart).toHaveAttribute('data-presented-instrument', primary.instrument_id);
  await expect(chart).toHaveAttribute('data-presented-generation', frame.generation);
  const more = pane.locator('.chart-pane-actions').getByRole('button', { name: /settings$/ });
  await more.click();
  const settings = pane.locator('.chart-pane-settings');
  await expect(settings.getByRole('combobox', { name: 'Chart range', exact: true })).toHaveValue('auto');
  await settings.getByRole('button', { name: /^Close .* settings$/ }).click();
  await expect(settings).toHaveCount(0);
  await expect(pane.getByRole('button', { name: 'Flow Lab', exact: true })).toBeEnabled();
  const freeze = pane.getByTestId('view-freeze');
  await expect(freeze).toHaveAttribute('aria-pressed', 'false');
  // Pausing replay does not pause chart publications. Exercise a real cursor refresh,
  // then bind Freeze to the trusted click, not to a read before actionability checks.
  const witness = await pane.evaluateHandle(element => {
    const snapshot = () => {
      const { viewId, drawnViewId, paintedViewId, presentedInstrument, presentedGeneration,
        presentedSourceIdentity, startNs, endNs } = element.querySelector<HTMLElement>('[data-testid="market-charts"]')!.dataset;
      return { viewId, drawnViewId, paintedViewId, presentedInstrument, presentedGeneration,
        presentedSourceIdentity, startNs, endNs };
    };
    let input: DOMStringMap | undefined;
    element.querySelector('[data-testid="view-freeze"]')!.addEventListener('click', event => {
      if (event.isTrusted) input = snapshot();
    }, { capture: true, passive: true, once: true });
    return () => ({ input, current: snapshot() });
  });
  await expect.poll(async () => {
    expect(receiptErrors).toEqual([]);
    const { current } = await witness.evaluate(read => read());
    const receipt = receipts.get(current.paintedViewId ?? '');
    const ready = receipt?.replace === false && current.viewId === receipt.view_id && current.drawnViewId === receipt.view_id
      && current.startNs === receipt.start_ns && current.endNs === receipt.end_ns;
    if (ready) evidence.ready = current;
    return ready;
  }).toBe(true);
  await freeze.click();
  await expect(freeze).toHaveAttribute('aria-pressed', 'true');
  const { input, current } = await witness.evaluate(read => read());
  if (input) evidence.click = input;
  evidence.frozen = current;
  await witness.dispose();
  await Promise.all(receiptReads);
  expect(receiptErrors).toEqual([]);
  const view = receipts.get(input?.['paintedViewId'] ?? '');
  if (!view) throw new Error('No native receipt for the painted grid at the trusted Freeze click');
  expect(view.replace).toBe(false);
  expect(input).toEqual({
    viewId: view.view_id, drawnViewId: view.view_id, paintedViewId: view.view_id,
    presentedInstrument: primary.instrument_id, presentedGeneration: frame.generation,
    presentedSourceIdentity: view.time_axis.source_identity, startNs: view.start_ns, endNs: view.end_ns,
  });
  expect(current).toEqual(input);
  expect(view.rows).toBe(128);
  expect(view.prices).toHaveLength(128);
  expect(new Set(view.prices).size).toBe(128);
  expect(view.columns.length).toBeGreaterThanOrEqual(48);
  expect(view.clock_id).toBe(frame.book!.asof.clock_id);
  expect(view.time_axis.clock_id).toBe(view.clock_id);
  expect(view.time_axis.scope_id).toBeTruthy();
  expect(view.time_axis.source_identity).toBeTruthy();
  expect(BigInt(view.end_ns) - BigInt(view.start_ns) > 6_000_000_000n
    && BigInt(view.end_ns) <= BigInt(view.now_ns)).toBe(true);
  const retained = view.columns.slice(-48);
  for (const column of retained) {
    expect(column.eligible).toBe(true);
    expect(column.asof?.session_id).toBe(frame.book!.asof.session_id);
    expect(column.asof?.clock_id).toBe(view.clock_id);
    expect(typeof column.time_ns).toBe('string');
    expect(typeof column.asof?.ingest_ordinal).toBe('string');
    expect(typeof column.asof?.event_index).toBe('string');
    expect(typeof column.asof?.receive_mono_ns).toBe('string');
  }
  expect(new Set(retained.map(column => JSON.stringify(column.asof))).size).toBe(48);
  await Promise.all(receiptReads);
  expect(receiptErrors).toEqual([]);
  const mutations: string[] = [], sockets: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && /^\/api\/v1\/(?:sessions|subscriptions|comparisons|replay|display\/(?:watch|listings)|visualization)$/.test(path)) mutations.push(path);
  });
  page.on('websocket', socket => sockets.push(socket.url()));
  await pane.getByRole('button', { name: 'Flow Lab', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Flow Lab inspection', exact: true });
  await expect(dialog).toHaveAttribute('data-view-id', view.view_id);
  await expect(dialog).toHaveAttribute('data-generation', view.generation);
  await expect(dialog).toHaveAttribute('data-grid-id', view.grid_id);
  await expect(dialog).toHaveAttribute('data-clock-id', view.clock_id);
  await expect(dialog).toHaveAttribute('data-source-identity', view.time_axis.source_identity);
  const scope = await dialog.getAttribute('data-scope');
  expect(scope?.startsWith(`${frame.session_id}:${frame.generation}:${frame.source.mode}:${frame.source.id}:${primary.instrument_id}:`)).toBe(true);
  const lab = dialog.getByRole('region', { name: 'Flow Lab', exact: true });
  const interval = lab.getByRole('combobox', { name: 'Flow interval', exact: true });
  await expect(interval).toHaveValue('10');
  await interval.selectOption('5');
  await expect(interval).toHaveValue('5');
  await dialog.getByRole('button', { name: 'Depth map', exact: true }).click();
  const depth = dialog.getByRole('region', { name: 'Depth history', exact: true });
  const plot = depth.locator('.lab-depth__plot');
  const samples = depth.getByRole('combobox', { name: 'Observed depth sample', exact: true });
  await expect(samples).toHaveValue('-1');
  await expect(samples.locator('option:checked')).toHaveText('No retained prior sample');
  await expect(depth.getByRole('region', { name: 'Selected depth evidence', exact: true }))
    .toContainText('No retained prior depth sample for this interval.');
  await expect(depth.getByRole('region', { name: 'Selected depth evidence', exact: true }))
    .not.toContainText('Book receipt age');
  await expect(depth.locator('.lab-depth__reference')).toHaveCount(0);
  await expect(depth.getByRole('combobox', { name: 'Depth evidence price', exact: true })).toHaveCount(0);
  await expect(depth.locator('.lab-depth__row-selection')).toHaveCount(0);
  await expect(depth.locator('.lab-depth__selection')).toHaveCount(0);
  await expect(depth.locator('.lab-depth__coverage')).toContainText('48 observed samples');
  const price = depth.getByRole('combobox', { name: 'Depth evidence price', exact: true });
  const choices = await samples.locator('option').evaluateAll((options: HTMLOptionElement[]) => options.map(option => ({
    value: option.value, disabled: option.disabled, text: option.textContent!,
  })));
  evidence.sampleCount = choices.filter(option => option.value !== '-1').length;
  expect(choices).toHaveLength(49);
  expect(choices[0]).toEqual({ value: '-1', disabled: false, text: 'No retained prior sample' });
  expect(choices.slice(1).every((option, index) => option.value === String(index)
    && !option.disabled && !option.text.includes('outside timeline'))).toBe(true);
  return {
    page, frame, view, retained, dialog, lab, depth, plot, samples, price, choices, chart, pane,
    scope, cursorAtAdmission, receiptReads, receiptErrors, mutations, sockets, diagnostics, pageErrors, primary,
  };
}

interface DenseDepth {
  page: Page;
  frame: Frame;
  view: VisualGrid;
  retained: VisualColumn[];
  dialog: Locator;
  lab: Locator;
  depth: Locator;
  plot: Locator;
  samples: Locator;
  price: Locator;
  choices: { value: string; disabled: boolean; text: string }[];
  chart: Locator;
  pane: Locator;
  scope: string | null;
  cursorAtAdmission: string;
  receiptReads: Promise<void>[];
  receiptErrors: unknown[];
  mutations: string[];
  sockets: string[];
  diagnostics: string[];
  pageErrors: string[];
  primary: Catalog['instruments'][number];
}

async function assertNoReacquisition({
  page, frame, view, dialog, chart, pane, scope, cursorAtAdmission,
  receiptReads, receiptErrors, mutations, sockets, diagnostics, pageErrors, primary,
}: DenseDepth) {
  await expect(dialog).toHaveAttribute('data-view-id', view.view_id);
  await expect(dialog).toHaveAttribute('data-generation', frame.generation);
  await expect(dialog).toHaveAttribute('data-scope', scope!);
  await dialog.getByRole('button', { name: 'Close Flow Lab', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(chart).toHaveAttribute('data-painted-view-id', view.view_id);
  await expect(chart).toHaveAttribute('data-view-id', view.view_id);
  await expect(chart).toHaveAttribute('data-presented-instrument', primary.instrument_id);
  await expect(chart).toHaveAttribute('data-presented-generation', frame.generation);
  await expect(chart).toHaveAttribute('data-start-ns', view.start_ns);
  await expect(chart).toHaveAttribute('data-end-ns', view.end_ns);
  await expect(pane.getByTestId('view-freeze')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('header.market-context')).toHaveAttribute('data-primary-instrument', primary.instrument_id);
  await expect(page.locator('header.market-context')).toHaveAttribute('data-session-id', frame.session_id);
  await expect(page.locator('header.market-context')).toHaveAttribute('data-generation', frame.generation);
  await expect(page.locator('.replay-controls .cursor')).toHaveText(cursorAtAdmission);
  await expect(page.locator('.status')).toContainText('Connected');
  await Promise.all(receiptReads);
  expect(receiptErrors).toEqual([]);
  expect(mutations).toEqual([]);
  expect(sockets).toEqual([]);
  expect(diagnostics).toEqual([]);
  expect(pageErrors).toEqual([]);
}

test('dense native depth retains all 48 samples with 128 exact prices per side and mounted selections', async ({ page, createdDemo, evidence }) => {
  const state = await openDenseDepth(page, createdDemo, evidence);
  const { view, retained, depth, plot, samples, choices } = state;
  await plot.scrollIntoViewIfNeeded();
  await plot.press('Home');
  await expect(samples).toHaveValue('0');
  await expect(samples.locator('option')).toHaveCount(48);
  await exactSample(depth, 0, view, retained[0]!);
  const mismatches: string[] = [];
  const prices = new Map(view.prices.map((value, index) => [value, index]));
  evidence.samplesChecked = 0;
  for (const choice of choices.slice(1)) {
    if (choice.value !== '0') await samples.selectOption(choice.value);
    await expect(plot.locator(`[data-sample="${choice.value}"] .lab-depth__cell`)).toHaveCount(256);
    const observed = await depth.evaluate((section, sampleIndex) => {
      const plot = section.querySelector<HTMLElement>('.lab-depth__plot')!;
      const sample = section.querySelector<HTMLSelectElement>('select[aria-label="Observed depth sample"]')!;
      const price = section.querySelector<HTMLSelectElement>('select[aria-label="Depth evidence price"]')!;
      const group = plot.querySelector(`[data-sample="${sampleIndex}"]`);
      const active = plot.querySelector<SVGRectElement>('.lab-depth__row-selection');
      const selection = plot.querySelector<SVGRectElement>('.lab-depth__selection');
      const cell = group?.querySelector<SVGRectElement>(`.lab-depth__cell[data-row="${price.value}"]`);
      const bounds = plot.getBoundingClientRect();
      const axis = plot.querySelector('.lab-depth__price-axis')!.getBoundingClientRect();
      const unobscured = (node: Element | null, wholeRow: boolean) => {
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left >= axis.right - 1
          && rect.right <= bounds.right + 1 && (wholeRow
            ? rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1
            : rect.top < bounds.bottom && rect.bottom > bounds.top);
      };
      const sameBounds = (a: Element | null, b: Element | null) => {
        if (!a || !b) return false;
        const left = a.getBoundingClientRect(), right = b.getBoundingClientRect();
        return (['x', 'y', 'width', 'height'] as const).every(field => Math.abs(left[field] - right[field]) < 1);
      };
      return {
        value: sample.value, chosen: price.value, groupVisible: unobscured(group?.querySelector('.lab-depth__sample') ?? null, false),
        cellVisible: unobscured(cell ?? null, true), selected: sameBounds(selection, group?.querySelector('.lab-depth__sample') ?? null),
        active: sameBounds(active, cell ?? null),
        rows: [...price.options].map(option => ({ value: option.value, text: option.text, disabled: option.disabled })),
        cells: [...(group?.querySelectorAll('.lab-depth__cell') ?? [])].map(node => ({
          row: node.getAttribute('data-row'), title: node.querySelector('title')?.textContent,
        })),
      };
    }, choice.value);
    if (observed.value !== choice.value || !observed.groupVisible || !observed.cellVisible
      || !observed.selected || !observed.active) mismatches.push(`${choice.value}: selected plot is missing, clipped or misaligned`);
    if (observed.rows.length !== 256 || observed.cells.length !== 256
      || new Set(observed.rows.map(row => row.value)).size !== 256) {
      mismatches.push(`${choice.value}: expected 256 distinct menu options and mounted cells`);
      continue;
    }
    const cells = new Map(observed.cells.map(cell => [cell.row, cell.title]));
    if (cells.size !== 256) mismatches.push(`${choice.value}: duplicate plotted rows`);
    const label = choice.text.split(' · ')[1]!;
    const sides = { bid: new Set<string>(), ask: new Set<string>() };
    for (const option of observed.rows) {
      const parsed = /^\[([^,]+), ([^)]+)\) (.+?) · (bid|ask)(?: · decrease\/rebound)?$/.exec(option.text);
      if (!parsed || option.disabled) { mismatches.push(`${choice.value}/${option.value}: invalid option`); continue; }
      const [, low, high, quote, side] = parsed;
      const row = prices.get(low!);
      if (row === undefined || high !== addExact(low!, view.price_step)) {
        mismatches.push(`${choice.value}/${option.value}: invalid price bin`); continue;
      }
      const sideName = side as 'bid' | 'ask';
      sides[sideName].add(low!);
      const size = retained[Number(choice.value)]!.cells[row]![sideName === 'bid' ? 0 : 1];
      const title = cells.get(option.value);
      if (typeof size !== 'string' || !title?.startsWith(`${side} · price bin [${low}, ${high}) ${quote} · size ${size} base units`)
        || !title.includes(` · ${label}`) || (size === '0' && !title.includes('(measured zero)'))) {
        mismatches.push(`${choice.value}/${option.value}: incorrect plotted size/title ${title}`);
      }
    }
    for (const side of ['bid', 'ask'] as const) {
      if (sides[side].size !== 128 || view.prices.some(level => !sides[side].has(level))) {
        mismatches.push(`${choice.value}: missing ${side} prices`);
      }
    }
    if (choice.value === '24') {
      const cell = plot.locator(`[data-sample="24"] .lab-depth__cell[data-row="${observed.chosen}"]`);
      await cell.hover();
      const hit = await cell.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return {
          target: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === element,
          title: element.querySelector('title')?.textContent,
        };
      });
      if (!hit.target || !hit.title || hit.title !== cells.get(observed.chosen)) {
        mismatches.push('24: selected visible cell is not the pointer hit target with a matching title');
      }
    }
    evidence.samplesChecked++;
  }
  expect(mismatches).toEqual([]);
  await exactSample(depth, 47, view, retained[47]!);
  await assertNoReacquisition(state);
});

test('dense native depth keeps keyboard, wheel and resize navigation visible in narrow Split', async ({ page, createdDemo, evidence }) => {
  const state = await openDenseDepth(page, createdDemo, evidence);
  const { view, depth, plot, samples, price, dialog, lab } = state;
  await plot.scrollIntoViewIfNeeded();
  const extent = await plot.evaluate(element => element.scrollWidth);
  await plot.press('Home');
  await expect(samples).toHaveValue('0');
  await expect(plot.locator('[data-sample="47"]')).toHaveCount(0);
  await axisAndWindow(plot, 0, view.prices);
  const firstEvidence = await depth.locator('.lab-depth__evidence > span').first().innerText();
  const zero = plot.locator('[data-sample="0"] .lab-depth__cell--zero').first();
  await zero.click();
  await expect(depth.locator('.lab-depth__evidence')).toContainText('(measured zero)');
  await expect(plot.locator('.lab-depth__row-selection')).toBeInViewport();
  await plot.press('ArrowRight');
  await expect(samples).toHaveValue('1');
  await plot.press('ArrowLeft');
  await expect(samples).toHaveValue('0');
  await plot.press('End');
  await expect(samples).toHaveValue('47');
  await expect(plot.locator('[data-sample="0"]')).toHaveCount(0);
  await axisAndWindow(plot, 47, view.prices);
  await expect(depth.locator('.lab-depth__evidence > span').first()).not.toHaveText(firstEvidence);
  expect(await plot.evaluate(element => element.scrollWidth)).toBe(extent);
  await expect(plot.locator('.lab-depth__row-selection')).toBeInViewport();
  const selected = await samples.inputValue();
  await plot.hover({ position: { x: 150, y: 80 } });
  await page.mouse.wheel(-10000, 0);
  await expect.poll(() => plot.evaluate(element => element.scrollLeft)).toBe(0);
  await expect(samples).toHaveValue(selected);
  await expect(plot.locator('.lab-depth__row-selection')).toHaveCount(0);
  await expect(plot.locator('.lab-depth__selection')).toHaveCount(0);
  await axisAndWindow(plot, 0, view.prices);

  for (const width of [1100, 810]) {
    // The preceding pass ends at Home: reselect latest, then deliberately pan away.
    await plot.press('End');
    await expect(samples).toHaveValue(selected);
    await axisAndWindow(plot, 47, view.prices);
    await plot.hover({ position: { x: 150, y: 80 } });
    await page.mouse.wheel(-10000, 0);
    await expect.poll(() => plot.evaluate(element => element.scrollLeft)).toBe(0);
    await expect(samples).toHaveValue(selected);
    await axisAndWindow(plot, 0, view.prices);
    await page.setViewportSize({ width, height: 700 });
    await expect(lab).toHaveAttribute('data-layout', 'split');
    await expect.poll(() => plot.evaluate(element => element.clientWidth)).toBeGreaterThan(0);
    // Resize itself must expose the first mounted sample before End can mask errors.
    await expect(samples).toHaveValue(selected);
    await expect(plot.locator('[data-sample="47"]')).toHaveCount(0);
    await expect(plot.locator('.lab-depth__row-selection')).toHaveCount(0);
    await axisAndWindow(plot, 0, view.prices);
    await plot.press('End');
    await expect(samples).toHaveValue('47');
    await axisAndWindow(plot, 47, view.prices);
    await plot.press('Home');
    await expect(samples).toHaveValue('0');
    await axisAndWindow(plot, 0, view.prices);
    await plot.hover({ position: { x: 150, y: 80 } });
    // Don't send an upward wheel into an already exhausted scrollport. Chromium
    // can latch that gesture to an ancestor and route the reversal there too.
    if (await plot.evaluate(element => element.scrollTop > 0)) await page.mouse.wheel(0, -10000);
    await expect.poll(() => plot.evaluate(element => element.scrollTop)).toBe(0);
    const vertical = await plot.evaluate(element => element.scrollHeight - element.clientHeight);
    await page.mouse.wheel(0, 1000);
    if (vertical > 0) {
      await expect.poll(() => plot.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    } else {
      await expect.poll(() => plot.evaluate(element => element.scrollTop)).toBe(0);
    }
    await axisAndWindow(plot, 0, view.prices);
  }
  await plot.press('Home');
  await price.selectOption('0');
  await expect(price).toHaveValue('0');
  await plot.hover({ position: { x: 150, y: 80 } });
  if (await plot.evaluate(element => element.scrollTop > 0)) await page.mouse.wheel(0, -10000);
  await expect.poll(() => plot.evaluate(element => element.scrollTop)).toBe(0);
  const narrowVertical = await plot.evaluate(element => element.scrollHeight - element.clientHeight);
  expect(narrowVertical).toBeGreaterThan(0);
  await page.mouse.wheel(0, 10000);
  await expect.poll(() => plot.evaluate(element => element.scrollTop)).toBe(narrowVertical);
  await expect(plot.locator('.lab-depth__row-selection')).not.toBeInViewport();
  const narrowWidth = await plot.evaluate(element => element.clientWidth);
  await page.setViewportSize({ width: 820, height: 700 });
  await expect(lab).toHaveAttribute('data-layout', 'split');
  await expect.poll(() => plot.evaluate(element => element.clientWidth)).toBeGreaterThan(narrowWidth);
  await expect(samples).toHaveValue('0');
  await expect(price).toHaveValue('0');
  await expect.poll(() => plot.evaluate((element, before) =>
    Math.abs(element.scrollTop - Math.min(before, element.scrollHeight - element.clientHeight)) <= 1, narrowVertical)).toBe(true);
  await expect(plot.locator('.lab-depth__row-selection')).not.toBeInViewport();
  await axisAndWindow(plot, 0, view.prices);

  // In narrow Split the timeline leaves both stacked panes at their minimum
  // height. Give the map room to grow before testing a height-only shrink.
  const timeline = lab.getByRole('button', { name: 'Timeline', exact: true });
  await timeline.click();
  await expect(timeline).toHaveAttribute('aria-pressed', 'false');
  await plot.scrollIntoViewIfNeeded();
  const shortPlot = await plot.evaluate(element => element.clientHeight);
  await page.setViewportSize({ width: 820, height: 950 });
  await expect.poll(() => plot.evaluate(element => element.clientHeight)).toBeGreaterThan(shortPlot);
  await axisAndWindow(plot, 0, view.prices);
  const bottomVisibleRow = await plot.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const cells = [...element.querySelectorAll<SVGRectElement>('[data-sample="0"] .lab-depth__cell')];
    return cells.filter(cell => {
      const rect = cell.getBoundingClientRect();
      return rect.top >= bounds.top && rect.bottom <= bounds.bottom && rect.left >= bounds.left + 94;
    }).sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0]?.getAttribute('data-row') ?? null;
  });
  expect(bottomVisibleRow).not.toBeNull();
  await price.selectOption(bottomVisibleRow!);
  await plot.scrollIntoViewIfNeeded();
  await expect(plot.locator('.lab-depth__row-selection')).toBeInViewport();
  const tallPlot = await plot.evaluate(element => element.clientHeight);
  await page.setViewportSize({ width: 820, height: 700 });
  await expect.poll(() => plot.evaluate(element => element.clientHeight)).toBeLessThan(tallPlot);
  await expect(samples).toHaveValue('0');
  await expect(price).toHaveValue(bottomVisibleRow!);
  await expect.poll(() => plot.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const row = element.querySelector('.lab-depth__row-selection')?.getBoundingClientRect();
    return !!row && row.top >= bounds.top - 1 && row.bottom <= bounds.bottom + 1;
  })).toBe(true);
  await axisAndWindow(plot, 0, view.prices);
  await dialog.getByRole('button', { name: 'Footprint', exact: true }).click();
  await dialog.getByRole('button', { name: 'Depth map', exact: true }).click();
  await plot.press('Home');
  await expect(samples).toHaveValue('0');
  await axisAndWindow(plot, 0, view.prices);
  await assertNoReacquisition(state);
});

for (const width of [810, 1100]) {
  test(`dense native depth reverses immediately and escapes both wheel edges in ${width}×700 Split`, async ({ page, createdDemo, evidence }) => {
    const state = await openDenseDepth(page, createdDemo, evidence);
    const { lab, plot, samples, price } = state;
    await page.setViewportSize({ width, height: 700 });
    await expect(lab).toHaveAttribute('data-layout', 'split');
    await plot.press('Home');
    await price.selectOption('0');
    await expect(samples).toHaveValue('0');
    await expect(price).toHaveValue('0');
    await plot.hover({ position: { x: 150, y: 80 } });
    const extent = await plot.evaluate(element => element.scrollHeight - element.clientHeight);
    expect(extent).toBeGreaterThan(0);

    // Observe at dispatch, before each wheel takes effect. No reads, waits or
    // pointer moves between the outward input and its single reversal.
    const observe = () => plot.evaluateHandle((element, selector) => {
      const plot = element as HTMLElement;
      const parent = plot.closest(selector)!;
      const start = plot.getBoundingClientRect().top;
      const position = (x: number, y: number) => ({
        x, y, hit: plot.contains(document.elementFromPoint(x, y)), top: plot.scrollTop,
        parent: parent.scrollTop, shift: start - plot.getBoundingClientRect().top,
      });
      const inputs: {
        x: number; y: number; hit: boolean; top: number; parent: number; shift: number;
        trusted: boolean; mode: number; delta: number;
      }[] = [];
      const capture = (event: WheelEvent) => {
        inputs.push({ ...position(event.clientX, event.clientY), trusted: event.isTrusted, mode: event.deltaMode, delta: event.deltaY });
      };
      plot.addEventListener('wheel', capture, { capture: true, passive: true });
      return () => {
        plot.removeEventListener('wheel', capture, true);
        return { inputs, after: position(inputs[0]!.x, inputs[0]!.y) };
      };
    }, width === 810 ? '.lab-depth' : '.flow-lab-charts');
    const witness = await observe();
    await page.mouse.wheel(0, -10000); // plot and parents already at the top
    await page.mouse.wheel(0, 1000);
    await page.mouse.wheel(0, 60); // escape down, keeping the plot under the pointer
    await page.mouse.wheel(0, -1000);
    await page.mouse.wheel(0, -10000); // escape back up
    await page.mouse.wheel(0, 1000);
    await expect.poll(() => plot.evaluate(element => element.scrollTop)).toBe(extent);
    const { inputs, after } = await witness.evaluate(read => read());
    await witness.dispose();
    const held = { x: inputs[0]!.x, y: inputs[0]!.y, hit: true, trusted: true, mode: 0 };
    expect(inputs).toEqual([
      { ...held, delta: -10000, top: 0, parent: 0, shift: 0 },
      { ...held, delta: 1000, top: 0, parent: 0, shift: 0 },
      { ...held, delta: 60, top: extent, parent: 0, shift: 0 },
      { ...held, delta: -1000, top: extent, parent: 60, shift: 60 },
      { ...held, delta: -10000, top: 0, parent: 60, shift: 60 },
      { ...held, delta: 1000, top: 0, parent: 0, shift: 0 },
    ]);
    expect(after).toEqual({ x: held.x, y: held.y, hit: true, top: extent, parent: 0, shift: 0 });
    await expect(samples).toHaveValue('0');
    await expect(price).toHaveValue('0');

    // Keep the pointer parked. The next dispatch witnesses each group's net
    // pixel before any further input can mask a lost fractional correction.
    const inset = Math.floor(extent / 2);
    expect(inset).toBeGreaterThan(1);
    const middle = extent - inset;
    const corrections = await observe();
    await page.mouse.wheel(0, -inset);
    for (const direction of [1, -1]) {
      for (const delta of [0.75, -0.25, 0.75, -0.25]) await page.mouse.wheel(0, direction * delta);
    }
    await page.mouse.wheel(0, 0.75);
    await page.mouse.wheel(0, -1); // a partial must not swallow a whole-pixel reversal
    await page.mouse.wheel(0, 1000); // restore the bottom for the native escape below
    await expect.poll(() => plot.evaluate(element => element.scrollTop)).toBe(extent);
    const steps = await corrections.evaluate(read => read());
    await corrections.dispose();
    const at = (delta: number, top: number) => ({ ...held, delta, top, parent: 0, shift: 0 });
    expect(steps.inputs).toEqual([
      at(-inset, extent),
      at(0.75, middle), at(-0.25, middle), at(0.75, middle), at(-0.25, middle + 1),
      at(-0.75, middle + 1), at(0.25, middle + 1), at(-0.75, middle + 1), at(0.25, middle),
      at(0.75, middle), at(-1, middle), at(1000, middle - 1),
    ]);
    expect(steps.after).toEqual(after);
    await expect(samples).toHaveValue('0');
    await expect(price).toHaveValue('0');

    if (width === 810) {
      // Exhaust stacked Depth with native input outside the plot. A locator
      // hover on the remaining strip would scroll it back into view.
      const { depth } = state;
      const charts = lab.locator('.flow-lab-charts');
      await depth.locator('.lab-depth__toolbar').hover({ position: { x: 4, y: 12 } });
      await page.mouse.wheel(0, 10000);
      await expect.poll(() => depth.evaluate(element =>
        Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop))).toBeLessThanOrEqual(1);
      const bottom = await depth.evaluate(element => element.scrollTop);
      expect(bottom).toBeGreaterThan(0);
      expect(await charts.evaluate(element => element.scrollTop)).toBe(0);
      const y = await plot.evaluate(element => Math.floor((element.getBoundingClientRect().bottom
        + element.closest('.lab-depth')!.getBoundingClientRect().top) / 2));
      await page.mouse.move(held.x, y);
      expect(await plot.evaluate((element, point) =>
        element.contains(document.elementFromPoint(point.x, point.y)), { x: held.x, y })).toBe(true);
      await page.mouse.wheel(0, 60);
      await expect.poll(() => charts.evaluate(element => element.scrollTop)).toBe(60);
      expect(await depth.evaluate(element => element.scrollTop)).toBe(bottom);
      expect(await plot.evaluate(element => element.scrollTop)).toBe(extent);
      await expect(samples).toHaveValue('0');
      await expect(price).toHaveValue('0');
    }
    await assertNoReacquisition(state);
  });
}

test('dense native depth row opens a dated grouped level investigation without reacquisition', async ({ page, createdDemo, evidence }) => {
  const state = await openDenseDepth(page, createdDemo, evidence);
  const { view, retained, frame, dialog, lab, depth, samples, price, primary } = state;
  const rowIndex = 64;
  const low = view.prices[rowIndex]!, high = addExact(low, view.price_step);
  expect(retained).toHaveLength(48);
  for (const column of retained) expect(column.asof?.receive_mono_ns).toBe(column.time_ns);
  // Independently admit and deduplicate prints in the selected sample interval.
  const intervalPrints = (prior: VisualColumn, current: VisualColumn) => {
    const seen = new Set<string>();
    return view.trades.filter(trade => {
      const t = BigInt(trade.time_ns);
      if (t <= BigInt(prior.time_ns) || t >= BigInt(current.time_ns)
        || compareDepth(trade.price, low) < 0 || compareDepth(trade.price, high) >= 0
        || trade.is_subscription_history || trade.base_quantity === null || !trade.segment_id
        || !trade.asof.session_id || trade.asof.clock_id !== view.clock_id
        || BigInt(trade.asof.receive_mono_ns) > t) return false;
      const key = JSON.stringify([trade.id, trade.asof.session_id, trade.asof.clock_id,
        trade.asof.ingest_ordinal, trade.asof.event_index, trade.asof.receive_mono_ns]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  // This synthetic fixture has equal sampling and receipt clocks, measured zero
  // on both sides of this bin, and actual trades strictly between the books.
  const candidate = (index: number) => {
    const prior = retained[index - 1], current = retained[index];
    return !!prior?.asof && !!current?.asof
      && BigInt(prior.time_ns) < BigInt(current.time_ns)
      && BigInt(current.time_ns) < BigInt(view.end_ns)
      && prior.asof.receive_mono_ns === prior.time_ns
      && current.asof.receive_mono_ns === current.time_ns
      && prior.cells[rowIndex]?.[0] === '0' && prior.cells[rowIndex]?.[1] === '0'
      && current.cells[rowIndex]?.[0] === '0' && current.cells[rowIndex]?.[1] === '0'
      && intervalPrints(prior, current).some(trade => compareDepth(trade.base_quantity!, '0') > 0);
  };
  const index = [24, ...Array.from({ length: 47 }, (_, offset) => offset + 1)].find(candidate);
  if (index === undefined) throw new Error('Expected two distinct, equal-clock measured-zero books bracketing a positive observed print');
  const prior = retained[index - 1]!, current = retained[index]!;
  expect(BigInt(prior.time_ns)).toBeLessThan(BigInt(current.time_ns));
  expect(prior.asof!.receive_mono_ns).toBe(prior.time_ns);
  expect(current.asof!.receive_mono_ns).toBe(current.time_ns);
  expect(BigInt(current.time_ns)).toBeLessThan(BigInt(view.end_ns));
  const mono = (ns: bigint) => {
    const delta = ns - BigInt(view.start_ns), magnitude = delta < 0n ? -delta : delta;
    const fraction = (magnitude % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '') || '0';
    return `${delta < 0n ? '-' : '+'}${magnitude / 1_000_000_000n}.${fraction}s`;
  };
  const age = (ns: bigint) => `${ns / 1_000_000_000n}.${(ns % 1_000_000_000n / 1_000_000n).toString().padStart(3, '0')}s`;

  await samples.selectOption(String(index));
  const options = await price.locator('option').evaluateAll((nodes: HTMLOptionElement[]) => nodes.map(node => ({
    value: node.value, text: node.textContent ?? '',
  })));
  const matching = options.filter(option => option.text === `[${low}, ${high}) ${primary.quote.ticker} · bid`
    || option.text === `[${low}, ${high}) ${primary.quote.ticker} · bid · decrease/rebound`);
  expect(matching).toHaveLength(1);
  await price.selectOption(matching[0]!.value);
  await expect(depth.getByRole('region', { name: 'Selected depth evidence' }))
    .toContainText(`bid price bin [${low}, ${high}) ${primary.quote.ticker} · resting size ${current.cells[rowIndex]![0]} base units`);
  const technical = depth.locator('details.lab-depth__technical');
  await technical.locator(':scope > summary').click();
  await expect(technical).toContainText(`t=${current.time_ns} ns · observed=${current.asof!.receive_mono_ns} ns`);
  await expect(technical.locator('.lab-depth__reference dt', { hasText: /^Clock$/ }).first().locator('..').locator('dd')).toHaveText(view.clock_id);
  await technical.locator(':scope > summary').click();
  const interval = await lab.getByLabel('Selected interval; use Left and Right arrows, Home or End').innerText();

  const traceRow = depth.getByRole('button', { name: 'Trace depth row', exact: true });
  await expect(traceRow).toBeEnabled();
  await traceRow.click();
  const investigation = dialog.getByRole('complementary', { name: 'Level investigation', exact: true });
  await expect(investigation).toBeVisible();
  await expect(investigation.locator('.level-trace-identity h2')).toHaveText(`[${low}, ${high}) ${primary.quote.ticker}`);
  await expect(investigation.locator('.level-trace-identity')).toContainText(`Selected sample · ${mono(BigInt(current.time_ns))}`);
  await expect(investigation.locator('.level-trace-identity')).toContainText('Half-open [low, high) native price bin · not an exact-price queue');
  await expect(investigation.getByRole('combobox', { name: 'Resting side' })).toHaveValue('bid');
  await expect(investigation.getByRole('button', { name: 'At timestamp' })).toHaveCount(0);
  await expect(investigation.getByRole('region', { name: 'At timestamp · exact price', exact: true })).toHaveCount(0);
  await expect(investigation.getByRole('button', { name: 'Snapshot sweep' })).toHaveCount(0);
  const metadata = investigation.locator('details').filter({
    has: page.locator('summary').filter({ hasText: /^Evidence and arithmetic$/ }),
  });
  await metadata.locator(':scope > summary').click();
  await expect(metadata).toContainText('Half-open [low, high) native price bin');
  await expect(investigation.locator('.level-trace-cutoff'))
    .toContainText(`Exclusive arithmetic cutoff · ${view.end_ns} ns · monotonic; not a book observation`);
  await expect(metadata).toContainText(frame.source.label);
  await expect(metadata).toContainText(view.clock_id);
  for (const [position, column] of [prior, current].entries()) {
    const asof = column.asof!;
    const reference = JSON.stringify([asof.session_id, asof.clock_id,
      asof.ingest_ordinal, asof.event_index, asof.receive_mono_ns]);
    const quote = metadata.locator('.level-trace-quote').nth(position);
    await expect(quote).toContainText(`${position === 0 ? 'Earlier' : 'Later'} sample ${mono(BigInt(column.time_ns))}`);
    await expect(quote).toContainText(`source observation ${mono(BigInt(asof.receive_mono_ns))}`);
    await expect(quote).toContainText(`Sampling frontier t=${column.time_ns} ns`);
    await expect(quote).toContainText(`original receipt observed=${asof.receive_mono_ns} ns · monotonic.`);
    await expect(quote).toContainText(`Native reference [session, clock, ingest ordinal, event index, receipt ns] · ${reference}`);
  }
  await expect(metadata).toContainText('synthetic');
  await metadata.locator(':scope > summary').click();

  const book = investigation.getByRole('region', { name: 'Dated book evidence' });
  const earlier = book.locator('.level-trace-observation').first();
  const later = book.locator('.level-trace-observation').last();
  await expect(earlier).toContainText(`Earlier sample${mono(BigInt(prior.time_ns))}`);
  await expect(earlier.locator('.level-trace-observation-value b')).toHaveText(`0 ${primary.base.ticker}`);
  await expect(earlier.locator('.level-trace-observation-value')).toContainText('Observed price bin · bid');
  await expect(earlier.locator('.level-trace-age')).toHaveText(`Source observation ${mono(BigInt(prior.asof!.receive_mono_ns))} · age at selected event ${age(BigInt(current.time_ns) - BigInt(prior.asof!.receive_mono_ns))}`);
  await expect(later).toContainText(`Later sample${mono(BigInt(current.time_ns))}`);
  await expect(later.locator('.level-trace-observation-value b')).toHaveText(`0 ${primary.base.ticker}`);
  await expect(later.locator('.level-trace-observation-value')).toContainText('Observed price bin · bid');
  await expect(later.locator('.level-trace-age')).toHaveText(`Source observation ${mono(BigInt(current.asof!.receive_mono_ns))} · age at exclusive cutoff ${age(BigInt(view.end_ns) - BigInt(current.asof!.receive_mono_ns))}`);
  await expect(book.locator('.level-trace-path')).toContainText('Path unknown');
  const math = book.locator('.level-trace-math');
  await expect(math.locator('div').first()).toContainText('Displayed bid change (later − earlier)Unavailable');
  await expect(math.locator('div').nth(1)).toContainText('Arithmetic residual (change + observed sells)Unavailable');
  await expect(investigation.locator('.level-trace-reasons'))
    .toContainText('Native price bins aggregate [low, high); exact-price book change and residual are unavailable.');

  // Keep observed flow even when both dated resting sizes are measured zero.
  const trades = intervalPrints(prior, current);
  expect(trades.some(trade => compareDepth(trade.price, low) >= 0
    && compareDepth(trade.price, high) < 0 && compareDepth(trade.base_quantity!, '0') > 0)).toBe(true);
  let buy = '0', sell = '0', unknown = '0', total = '0', known = false;
  for (const trade of trades) {
    const size = trade.base_quantity!;
    total = addExact(total, size);
    if (trade.taker_side === 'buy') { buy = addExact(buy, size); known = true; }
    else if (trade.taker_side === 'sell') { sell = addExact(sell, size); known = true; }
    else unknown = addExact(unknown, size);
  }
  expect(compareDepth(total, '0')).toBeGreaterThan(0);
  const flow = investigation.getByRole('region', { name: 'Between book samples · native price bin' });
  await expect(flow.getByText(`${trades.length} observed ${trades.length === 1 ? 'print' : 'prints'}`, { exact: true })).toBeVisible();
  const amount = (label: string) => flow.getByText(label, { exact: true }).locator('..').locator('dd');
  await expect(amount('Sell')).toHaveText(known ? `${sell} ${primary.base.ticker}` : 'Unavailable');
  await expect(amount('Buy')).toHaveText(known ? `${buy} ${primary.base.ticker}` : 'Unavailable');
  await expect(amount('Unknown side')).toHaveText(trades.length ? `${unknown} ${primary.base.ticker}` : 'Unavailable');
  await expect(amount('All observed')).toHaveText(trades.length ? `${total} ${primary.base.ticker}` : 'Unavailable');

  await expect(depth.locator('.lab-depth__trace-context')).toContainText(`Committed bid bin: [${low}, ${high})`);
  await expect(depth.locator(`.lab-depth__committed[data-sample="${index}"][data-row="${matching[0]!.value}"]`)).toHaveCount(1);
  await investigation.getByRole('button', { name: 'Back to events' }).focus();
  await page.keyboard.press('l');
  await expect(investigation).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Trace level' })).toHaveAttribute('aria-pressed', 'false');
  await expect(traceRow).toBeFocused();
  await expect(samples).toHaveValue(String(index));
  await expect(price).toHaveValue(matching[0]!.value);
  await expect(lab.getByLabel('Selected interval; use Left and Right arrows, Home or End')).toHaveText(interval, { useInnerText: true });
  await traceRow.press('l');
  await expect(investigation).toBeVisible();
  await expect(investigation.locator('.level-trace-identity')).toContainText(`[${low}, ${high}) ${primary.quote.ticker}`);
  await investigation.getByRole('button', { name: 'Back to events' }).click();
  await expect(investigation).toHaveCount(0);
  await assertNoReacquisition(state);
});
