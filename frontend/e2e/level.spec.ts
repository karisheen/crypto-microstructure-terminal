import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { test } from './display-fixture';
import { drainRoutes, routeGate, trackedRoute } from './route-lifecycle';

// The real packaged display, bundled Reservoir study and authored controls only.
// Browser evaluation below reads layout; it never changes application state or time.
const b = Date.UTC(2026, 10, 17, 4, 8, 40);
const tie = b + 612;
const endSample = Date.UTC(2026, 10, 17, 4, 9, 0, 5);
const initial = Date.UTC(2026, 10, 17, 4, 9, 31);
const event = (lab: Locator) => lab.getByRole('button', { name: 'Inspect interval 04:08:40–04:08:50', exact: true });
const selection = (lab: Locator) => lab.locator('.flow-lab-selection');
const level = (lab: Locator) => lab.getByRole('complementary', { name: 'Level investigation', exact: true });
const quantity = (section: Locator, term: string) =>
  section.locator('dt').filter({ hasText: new RegExp(`^${term}$`) }).locator('xpath=following-sibling::dd[1]');

async function owners(api: APIRequestContext) {
  const response = await api.get('/api/v1/sessions', { timeout: 2000, maxRedirects: 0 });
  try {
    expect(response.ok()).toBe(true);
    return (await response.json() as { sessions: { id: string }[] }).sessions;
  } finally { await response.dispose(); }
}

async function openStudy(terminal: Page, api: APIRequestContext) {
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
  const clock = root.getByRole('slider', { name: 'Historical time', exact: true });
  await expect(clock).toHaveValue(String(initial));
  const lab = root.getByRole('region', { name: 'Flow Lab', exact: true });
  const tape = lab.getByRole('region', { name: 'Execution tape', exact: true });
  const detail = tape.getByRole('region', { name: 'Timestamp evidence', exact: true });
  const finish = async () => {
    await page.close();
    expect(requests).toEqual([]);
    expect(sockets).toEqual([]);
    await expect.poll(() => owners(api)).toEqual([]);
  };
  return { page, root, lab, clock, tape, detail, finish };
}

async function historical(terminal: Page, api: APIRequestContext) {
  const study = await openStudy(terminal, api);
  await study.root.getByRole('button', { name: 'Flow Lab', exact: true }).click();
  await expect(study.lab.getByRole('combobox', { name: 'Flow interval', exact: true })).toHaveValue('10');
  return study;
}

async function setClock(root: Locator, ms: number) {
  const input = root.getByLabel('Historical clock', { exact: true });
  if (!await input.isVisible()) await root.locator('summary').filter({ hasText: /^Set time$/ }).click();
  await input.fill(new Date(ms).toISOString().slice(11, 23));
  await expect(root.getByRole('slider', { name: 'Historical time', exact: true })).toHaveValue(String(ms));
}

async function selectBPrice(lab: Locator, tape: Locator, detail: Locator) {
  await event(lab).click(); // Deliberate interval selection, not the automatic highlight.
  await lab.getByRole('button', { name: 'Tape', exact: true }).click();
  await expect(tape).toBeVisible();
  await tape.getByRole('button', { name: /^Inspect group 04:08:40\.612\b/ }).click();
  const pin = detail.getByRole('button', { name: /^Pin price 64922(?:\D|$)/ });
  await pin.click();
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  await expect(detail).toContainText('04:08:40.612');
}

async function pinB(lab: Locator, tape: Locator, detail: Locator) {
  await selectBPrice(lab, tape, detail);
  await lab.getByRole('button', { name: 'Trace level', exact: true }).click();
  await expect(level(lab)).toBeVisible();
  return level(lab);
}

async function noHorizontalOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() =>
    document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
  )).toBe(true);
}

async function firstFold(panel: Locator, page: Page) {
  const evidence = [
    panel.getByRole('region', { name: 'At timestamp · exact price', exact: true }),
    panel.getByRole('region', { name: 'Between samples · same exact price', exact: true }),
    panel.locator('.level-trace-observation').filter({ hasText: 'Earlier sample' }),
    panel.locator('.level-trace-observation').filter({ hasText: 'Later sample' }),
    panel.locator('.level-trace-math > div').filter({ hasText: 'Displayed bid change' }),
    panel.locator('.level-trace-math > div').filter({ hasText: 'Arithmetic residual' }),
    panel.locator('.level-trace-path'),
    panel.getByRole('button', { name: 'Explain this event', exact: true }),
  ];
  await expect(panel).toBeInViewport();
  for (const item of evidence) await expect(item).toBeVisible();
  const bounds = await page.evaluate(elements => {
    const rail = document.querySelector('.level-trace');
    const viewport = document.querySelector('.flow-lab-level');
    if (!rail || !viewport) return { scroll: -1, covered: [] as boolean[] };
    const frame = viewport.getBoundingClientRect();
    return {
      scroll: viewport.scrollTop,
      covered: elements.map(selector => {
        const node = rail.querySelector(selector);
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        return rect.top >= Math.max(0, frame.top) - 1
          && rect.bottom <= Math.min(window.innerHeight, frame.bottom) + 1;
      }),
    };
  }, [
    '[aria-label="At timestamp · exact price"]',
    '[aria-label="Between samples · same exact price"]',
    '.level-trace-observation:first-child',
    '.level-trace-observation:last-child',
    '.level-trace-math > div:first-child',
    '.level-trace-math > div:nth-child(2)',
    '.level-trace-path',
    '.level-trace-disclosure button[aria-label="Explain this event"]',
  ]);
  expect(bounds.scroll).toBe(0);
  expect(bounds.covered).toEqual(Array(8).fill(true));
}

test('late lab and level code cannot resurrect a dismissed study or a rewound price pin', async ({ display }) => {
  const { page, root, lab, tape, detail, clock, finish } = await openStudy(display.page, display.api);
  // Delay only delivery of the real, on-demand code. A released request
  // continues through the display fixture's loopback policy, unmodified.
  const labGate = routeGate(page), traceGate = routeGate(page);
  const labChunk = /\/assets\/NativeLab-[\w-]+\.js$/;
  const traceChunk = /\/assets\/LevelTracePanel-[\w-]+\.js$/;
  await trackedRoute(page, labChunk, async route => { await labGate.promise; await route.fallback(); });
  await trackedRoute(page, traceChunk, async route => { await traceGate.promise; await route.fallback(); });
  const open = root.getByRole('button', { name: 'Flow Lab', exact: true });
  try {
    const [labRequest] = await Promise.all([page.waitForRequest(labChunk), open.click()]);
    const loading = root.getByRole('status').filter({ hasText: 'Loading Flow Lab' });
    await loading.getByRole('button', { name: 'Market overview' }).click();
    await expect(open).toBeFocused();
    await root.getByRole('button', { name: 'Select ETH perpetual' }).click();
    labGate.resolve();
    expect((await labRequest.response())?.ok()).toBe(true);
    await expect(open).toHaveAttribute('aria-pressed', 'false');
    await expect(lab).toHaveCount(0);
    await open.click();
    await expect(lab.locator('.flow-lab-identity')).toContainText('ETH');
    await root.getByRole('button', { name: 'Select BTC perpetual' }).click();
    await selectBPrice(lab, tape, detail);
    const trace = lab.getByRole('button', { name: 'Trace level', exact: true });
    const [traceRequest] = await Promise.all([page.waitForRequest(traceChunk), trace.click()]);
    await expect(lab.getByRole('status').filter({ hasText: 'Loading level investigation' })).toBeVisible();
    await setClock(root, tie - 1);
    await expect(trace).toBeDisabled();
    traceGate.resolve();
    expect((await traceRequest.response())?.ok()).toBe(true);
    await setClock(root, initial);
    await expect(trace).toBeDisabled();
    await expect(level(lab)).toHaveCount(0);
    await expect(detail.locator('.tape-detail-pin-status')).toHaveAttribute('data-pinned', 'false');
    await detail.getByRole('button', { name: /^Pin price 64922,/ }).click();
    await trace.click();
    await expect(level(lab)).toContainText('1.23817 BTC');
    await expect(clock).toHaveValue(String(initial));
  } finally {
    await drainRoutes(page);
  }
  await finish();
});

test('an exact BTC price keeps the timestamp and sample-interval arithmetic separate at the exclusive boundary', async ({ display }) => {
  const { page, root, lab, tape, detail, finish } = await historical(display.page, display.api);
  await expect(lab.getByRole('button', { name: 'Trace level', exact: true })).toBeDisabled();
  await setClock(root, endSample - 1);
  const panel = await pinB(lab, tape, detail);
  await expect(lab.locator('.flow-lab-observed')).toContainText('04:09:00.005 · end exclusive');
  await expect(panel).toContainText('64922');
  await expect(panel).toContainText('USDT');
  await expect(panel).toContainText('BTC');
  await expect(panel).toContainText('04:08:40.612');
  await expect(panel.getByRole('combobox', { name: 'Resting side', exact: true })).toHaveValue('bid');
  await expect(panel.getByRole('button', { name: 'At timestamp', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const narrow = panel.getByRole('region', { name: 'At timestamp · exact price', exact: true });
  await expect(narrow).toContainText('3 observed prints');
  await expect(narrow.locator('dt').filter({ hasText: /^Sell$/ })).toBeVisible();
  await expect(quantity(narrow, 'Sell')).toHaveText('1.23817 BTC');
  await expect(panel).toContainText('04:08:00.021');
  await expect(panel).toContainText('40.591s');
  await expect(panel).toContainText('Source UTC');
  await expect(panel).not.toContainText('04:09:00.005');
  await expect(panel).not.toContainText('1.1048');
  await expect(panel).not.toContainText('0.34956');
  await panel.getByRole('button', { name: 'Between samples', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Between samples', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const wider = panel.getByRole('region', { name: 'No bracket · same exact price', exact: true });
  await expect(narrow).toContainText('3 observed prints');
  await expect(wider).toContainText('5 observed prints');
  await expect(wider).toContainText('includes timestamp total; do not add');
  await expect(quantity(wider, 'Sell')).toHaveText('1.24736 BTC');
  await expect(panel).toContainText('1.23817');
  await expect(panel).toContainText('No later sample');
  await expect(wider).toContainText('04:09:00.004');
  await expect(panel).not.toContainText('04:09:00.005');
  await expect(panel).not.toContainText('1.1048');
  await expect(panel).not.toContainText('0.34956');
  await expect(panel).not.toContainText('−0.8978');
  const beforeAdmission = await panel.innerText();
  const evidenceStyle = async () => panel.locator('.level-trace-book').evaluate(element =>
    [element, ...element.querySelectorAll('.level-trace-observation, .level-trace-path, .level-trace-math, .level-trace-reasons li')]
      .map(node => {
        const style = getComputedStyle(node);
        return { classes: node.className, color: style.color, background: style.backgroundColor, border: style.borderColor };
      })
  );
  const beforeStyle = await evidenceStyle();

  await setClock(root, endSample);
  await expect(panel).toContainText('04:09:00.005');
  await expect(wider).toHaveCount(0);
  await expect(panel.getByRole('region', { name: 'Between samples · same exact price', exact: true })).toContainText('5 observed prints');
  const book = panel.getByRole('region', { name: 'Dated book evidence', exact: true });
  await expect(book).toContainText('04:08:00.021');
  await expect(book).toContainText('04:09:00.005');
  await expect(book).toContainText('age at exclusive cutoff 0.001s');
  await expect(book).toContainText('19.393s after pin');
  await expect(book).toContainText('2.0026 BTC');
  await expect(book).toContainText('1.1048 BTC');
  await expect(book).toContainText('Displayed bid change (later − earlier)');
  await expect(book).toContainText('-0.8978 BTC');
  await expect(book).toContainText('Arithmetic residual (change + observed sells)');
  await expect(book).toContainText('+0.34956 BTC');
  await expect(book.locator('.level-trace-math')).toContainText('Assumes observed interval sells removed displayed bid size');
  await expect(book.locator('.level-trace-path')).toContainText('no proof of refill');
  await expect(panel).toContainText(/sample|snapshot|observed/i);
  await expect(panel).toContainText(/age/i);
  await expect(panel).toContainText(/sampled|path|intervening/i);
  await setClock(root, endSample - 1);
  await expect(panel).toHaveText(beforeAdmission, { useInnerText: true });
  expect(await evidenceStyle()).toEqual(beforeStyle);
  const ledger = panel.locator('details').filter({ has: page.locator('summary', { hasText: /^Unbracketed prints at level/ }) });
  await ledger.locator('summary').click();
  await expect(ledger).toContainText('04:08:59.167');
  await expect(ledger).toContainText('04:08:59.263');
  await expect(ledger).not.toContainText('04:09:00.005');
  await expect(selection(lab)).toContainText('04:08:40–04:08:50');
  await panel.getByRole('button', { name: 'Back to events', exact: true }).click();
  await expect(event(lab)).toHaveAttribute('aria-pressed', 'true');
  await finish();
});

test('keyboard return, grouping, and responsive rail preserve a deliberate exact-price pin', async ({ display }) => {
  const { page, lab, clock, tape, detail, finish } = await historical(display.page, display.api);
  await pinB(lab, tape, detail);
  const panel = level(lab);
  const width = lab.getByRole('combobox', { name: 'Flow interval', exact: true });
  for (const seconds of [5, 15, 30, 10]) {
    await width.selectOption(String(seconds));
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('64922');
    await expect(panel).toContainText('04:08:40.612');
  }
  for (const viewport of [
    { width: 1440, height: 900, layout: 'split' },
    { width: 1920, height: 1080, layout: 'split' },
    { width: 1440, height: 900, layout: 'stacked' },
    { width: 390, height: 844, layout: 'split' },
  ]) {
    await panel.getByRole('button', { name: 'Back to events', exact: true }).click();
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await lab.getByRole('combobox', { name: 'Flow layout', exact: true }).selectOption(viewport.layout);
    await lab.getByRole('button', { name: 'Trace level', exact: true }).click();
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Back to events', exact: true })).toBeInViewport();
    if (viewport.layout === 'split' && viewport.width > 390) {
      await panel.getByRole('button', { name: 'Between samples', exact: true }).click();
      const book = panel.getByRole('region', { name: 'Dated book evidence', exact: true });
      await expect(panel.getByRole('region', { name: 'At timestamp · exact price', exact: true })).toContainText('3 observed prints');
      await expect(panel.getByRole('region', { name: 'Between samples · same exact price', exact: true })).toContainText('5 observed prints');
      await expect(book).toContainText('04:08:00.021');
      await expect(book).toContainText('04:09:00.005');
      await expect(book).toContainText('2.0026 BTC');
      await expect(book).toContainText('1.1048 BTC');
      await expect(book).toContainText('Away from best');
      await expect(book).toContainText('Best');
      await expect(book).toContainText('age at selected event');
      await expect(book).toContainText('age at exclusive cutoff');
      await expect(book).toContainText('-0.8978 BTC');
      await expect(book).toContainText('+0.34956 BTC');
      await expect(book).toContainText('Path unknown');
      await firstFold(panel, page);
    } else {
      await expect(panel).toBeInViewport();
      await expect(panel.getByRole('button', { name: 'Between samples', exact: true })).toBeInViewport();
    }
    await noHorizontalOverflow(page);
    const dimensions = await panel.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width, height: rect.height };
    });
    expect(dimensions.width).toBeGreaterThan(viewport.width === 390 ? 270 : 340);
    expect(dimensions.height).toBeGreaterThan(180);
    expect(dimensions.left).toBeGreaterThanOrEqual(0);
    expect(dimensions.right).toBeLessThanOrEqual(viewport.width + 1);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const between = panel.getByRole('button', { name: 'Between samples', exact: true });
  await between.focus();
  await between.press('l');
  await expect(panel).toHaveCount(0);
  await expect(lab.getByRole('complementary', { name: 'Event investigation', exact: true })).toBeVisible();
  await lab.getByRole('slider', { name: 'Inspect flow interval', exact: true }).focus();
  await page.keyboard.press('l');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('64922');
  await expect(clock).toHaveValue(String(initial));
  await panel.getByRole('button', { name: 'Back to events', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(lab.getByRole('complementary', { name: 'Event investigation', exact: true })).toBeVisible();
  await finish();
});

test.describe('mobile exact-price lesson containment', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('B stays on the real UTC clock while both synthetic paths can be inspected without document drift', async ({ display }) => {
    const { page, root, lab, clock, tape, detail, finish } = await historical(display.page, display.api);
    const workspace = lab.locator('.flow-lab-workspace');
    expect(page.viewportSize()).toEqual({ width: 390, height: 844 });

    const stableDocument = async () => {
      await expect.poll(() => page.evaluate(() => ({
        vertical: document.documentElement.scrollHeight <= document.documentElement.clientHeight + 1,
        horizontal: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
        x: window.scrollX,
        y: window.scrollY,
      }))).toEqual({ vertical: true, horizontal: true, x: 0, y: 0 });
      for (const surface of [root, lab, workspace]) {
        expect(await surface.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      }
      await expect(clock).toHaveValue(String(initial));
      await expect(root.getByTestId('study-playhead')).toHaveText('04:09:31.000');
    };
    // Inspect the actual center, not merely DOM visibility or an intersection
    // with the viewport. Ancestor clipping and an obscuring sticky header count.
    const center = (target: Locator) => target.evaluate(element => {
      const rect = element.getBoundingClientRect();
      let left = 0, right = window.innerWidth, top = 0, bottom = window.innerHeight;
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
      const source = element.closest('.flow-lesson-body')?.querySelector('.flow-lesson-source');
      if (source && !source.contains(element)) top = Math.max(top, source.getBoundingClientRect().bottom);
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      return {
        x, y,
        visible: rect.width > 0 && rect.height > 0
          && rect.left >= left - 1 && rect.right <= right + 1
          && rect.top >= top - 1 && rect.bottom <= bottom + 1
          && element.contains(document.elementFromPoint(x, y)),
      };
    });
    const visibleCenter = async (target: Locator) => {
      await expect(target).toBeVisible();
      await expect.poll(async () => (await center(target)).visible, { message: `Visible, unobscured center: ${target}` }).toBe(true);
      return center(target);
    };
    const reveal = async (target: Locator) => {
      await expect(target).toBeVisible();
      for (let gesture = 0; gesture < 16; gesture++) {
        const point = await center(target);
        if (point.visible) return point;
        // Wheel on the visible ledger itself, not on the scrollbar or border.
        const surface = await workspace.evaluate(element => {
          const rect = element.getBoundingClientRect();
          const x = rect.left + rect.width / 2, y = (rect.top + rect.bottom) / 2;
          return { x, y, top: element.scrollTop, hit: !!document.elementFromPoint(x, y)?.closest('.level-trace') };
        });
        expect(surface.hit).toBe(true);
        await page.mouse.move(surface.x, surface.y);
        await page.mouse.wheel(0, Math.max(-320, Math.min(320, point.y - surface.y)));
        await expect.poll(() => workspace.evaluate(element => element.scrollTop)).not.toBe(surface.top);
        await stableDocument();
      }
      return visibleCenter(target);
    };
    const click = async (target: Locator) => {
      const point = await reveal(target);
      await page.mouse.click(point.x, point.y);
      await stableDocument();
    };

    await stableDocument(); // Includes the collapsed timeline help before drilling.
    await visibleCenter(lab.locator('.flow-lab-source'));
    await expect(lab.locator('.flow-lab-source')).toContainText('Reservoir extract · Hydromancer B.V.');
    await visibleCenter(lab.locator('.flow-lab-clock'));
    await expect(lab.locator('.flow-lab-clock')).toHaveText('Source UTC');
    const panel = await pinB(lab, tape, detail);
    await stableDocument();
    await visibleCenter(panel.locator('.level-trace-identity'));
    await expect(panel.locator('.level-trace-identity')).toContainText('64922 USDT');
    await expect(panel.locator('.level-trace-identity')).toContainText('2026-11-17 04:08:40.612 UTC');
    await expect(panel.locator('.level-trace-identity')).toContainText('Reservoir · Source UTC');
    await click(panel.getByRole('button', { name: 'Between samples', exact: true }));
    await expect(panel.getByRole('button', { name: 'Between samples', exact: true })).toHaveAttribute('aria-pressed', 'true');
    const narrow = panel.getByRole('region', { name: 'At timestamp · exact price', exact: true });
    const wider = panel.getByRole('region', { name: 'Between samples · same exact price', exact: true });
    await reveal(narrow);
    await expect(quantity(narrow, 'Sell')).toHaveText('1.23817 BTC');
    await reveal(wider);
    await expect(wider).toContainText('includes timestamp total; do not add');
    await expect(quantity(wider, 'Sell')).toHaveText('1.24736 BTC');
    for (const [label, time, amount] of [
      ['Earlier sample', '04:08:00.021', '2.0026 BTC'],
      ['Later sample', '04:09:00.005', '1.1048 BTC'],
    ] as const) {
      const observation = panel.locator('.level-trace-observation').filter({ hasText: label });
      await reveal(observation);
      await expect(observation).toContainText(time);
      await expect(observation).toContainText(amount);
    }

    const math = panel.locator('.level-trace-math');
    await reveal(math);
    await expect(math.locator('strong')).toHaveText(['-0.8978 BTC', '+0.34956 BTC']);
    await expect(math).toContainText('Assumes observed interval sells removed displayed bid size');
    const toggle = panel.getByRole('button', { name: 'Compare synthetic paths', exact: true });
    await click(toggle);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const lesson = panel.getByRole('region', { name: 'Synthetic order book paths', exact: true });
    const source = lesson.locator('.flow-lesson-source');
    await reveal(source);
    await expect(source).toContainText('Authored synthetic exercise');
    await expect(source).toContainText('arbitrary price units and lots · local +seconds');
    await expect(source).toContainText('Not market data or the current replay clock.');
    const first = lesson.getByRole('region', { name: 'Synthetic trace 1', exact: true });
    const second = lesson.getByRole('region', { name: 'Synthetic trace 2', exact: true });
    const firstRows = first.getByRole('list', { name: 'Dated observations', exact: true });
    const secondRows = second.getByRole('list', { name: 'Dated observations', exact: true });
    const samples = lesson.getByRole('button', { name: 'Samples only', exact: true });
    const dense = lesson.getByRole('button', { name: 'Dense observations', exact: true });
    const inspectRows = async (rows: readonly (readonly [string, string, string])[]) => {
      await expect(firstRows.getByRole('listitem')).toHaveCount(rows.length);
      await expect(secondRows.getByRole('listitem')).toHaveCount(rows.length);
      for (const [index, [time, firstBid, secondBid]] of rows.entries()) {
        const row1 = firstRows.getByRole('listitem').nth(index);
        const row2 = secondRows.getByRole('listitem').nth(index);
        await reveal(row1);
        await visibleCenter(row2);
        await visibleCenter(source);
        await visibleCenter(lab.locator('.flow-lab-trace-hint'));
        await expect(lab.locator('.flow-lab-trace-hint')).toContainText('Pin 64922 · 04:08:40.612');
        await visibleCenter(lesson.locator('[aria-label="Shared relative time"]').getByText(time, { exact: true }));
        await expect(row1).toContainText(time);
        await expect(row2).toContainText(time);
        await expect(row1).toContainText(firstBid);
        await expect(row2).toContainText(secondBid);
      }
      for (const trace of [first, second]) {
        await reveal(trace.locator('.flow-lesson-explanation'));
        await visibleCenter(source);
      }
      await stableDocument();
    };
    await expect(samples).toHaveAttribute('aria-pressed', 'true');
    await click(dense);
    await expect(dense).toHaveAttribute('aria-pressed', 'true');
    await inspectRows([
      ['+0.000s', 'bid 100 × 10', 'bid 100 × 10'],
      ['+1.999s', 'not observed', 'bid 100 × 18'],
      ['+2.000s', '—', '—'],
      ['+2.001s', 'bid 100 × 2', 'bid 100 × 10'],
      ['+3.000s', 'bid 100 × 10', 'not observed'],
      ['+4.000s', 'bid 100 × 10', 'bid 100 × 10'],
    ]);
    await expect(first.locator('.flow-lesson-explanation')).toContainText('100 × 2 after observed sale');
    await expect(second.locator('.flow-lesson-explanation')).toContainText('100 × 18 before observed sale');
    // Collapse after inspecting the bottom: this previously moved the outer
    // document by 573px, leaving the chart hidden above a blank footer tail.
    await click(samples);
    await expect(samples).toHaveAttribute('aria-pressed', 'true');
    await inspectRows([
      ['+0.000s', 'bid 100 × 10', 'bid 100 × 10'],
      ['+2.000s', '—', '—'],
      ['+4.000s', 'bid 100 × 10', 'bid 100 × 10'],
    ]);
    await expect(firstRows).toHaveText(await secondRows.innerText(), { useInnerText: true });
    await expect(first.locator('.flow-lesson-explanation')).toHaveText(await second.locator('.flow-lesson-explanation').innerText());

    const returnToBest = lesson.getByRole('button', { name: 'Return to best', exact: true });
    await click(returnToBest);
    await expect(returnToBest).toHaveAttribute('aria-pressed', 'true');
    await expect(samples).toHaveAttribute('aria-pressed', 'true');
    await click(dense);
    await inspectRows([
      ['+0.000s', 'bid 100 × 10', 'bid 100 × 10'],
      ['+1.000s', 'bid 100 × 10', 'bid 99 × 7'],
      ['+2.000s', 'bid 100 × 10', 'bid 101 × 4'],
      ['+3.000s', 'bid 100 × 10', 'bid 100 × 10'],
      ['+4.000s', 'bid 100 × 10', 'bid 100 × 10'],
    ]);
    for (const trace of [first, second]) await reveal(trace.locator('.flow-lesson-ofi'));
    await expect(first.locator('.flow-lesson-ofi')).not.toHaveText(await second.locator('.flow-lesson-ofi').innerText());
    await click(samples);
    await expect(first.locator('.flow-lesson-ofi')).toHaveCount(0);
    await expect(second.locator('.flow-lesson-ofi')).toHaveCount(0);
    await click(toggle);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(lesson).toHaveCount(0);
    await reveal(panel.locator('.level-trace-identity'));
    await expect(panel.locator('.level-trace-identity')).toContainText('64922 USDT');
    await expect(panel.locator('.level-trace-identity')).toContainText('2026-11-17 04:08:40.612 UTC');
    await click(panel.getByRole('button', { name: 'Back to events', exact: true }));
    await expect(panel).toHaveCount(0);
    const investigation = lab.getByRole('complementary', { name: 'Event investigation', exact: true });
    await expect(investigation).toBeVisible();
    await expect(selection(lab)).toContainText('04:08:40–04:08:50');
    await expect(event(lab)).toHaveAttribute('aria-pressed', 'true');
    await event(lab).scrollIntoViewIfNeeded();
    await visibleCenter(event(lab));
    await visibleCenter(lab.locator('.flow-lab-clock'));
    await expect(lab.locator('.flow-lab-clock')).toHaveText('Source UTC');
    await stableDocument();
    await finish();
  });
});

test('rewind and market change retire incompatible evidence; an actual depth-row control opens its own target', async ({ display }) => {
  const { root, lab, tape, detail, finish } = await historical(display.page, display.api);
  const panel = await pinB(lab, tape, detail);
  await setClock(root, tie - 1);
  await expect(panel).toHaveCount(0);
  await expect(lab.getByRole('button', { name: 'Trace level', exact: true })).toBeDisabled();
  await setClock(root, initial);
  await expect(panel).toHaveCount(0); // Re-admission does not silently restore an old pin.
  await pinB(lab, tape, detail);
  await root.getByRole('button', { name: 'Select HYPE perpetual', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await root.getByRole('button', { name: 'Select BTC perpetual', exact: true }).click();
  await expect(panel).toHaveCount(0);

  await event(lab).click();
  await lab.getByRole('button', { name: 'Depth map', exact: true }).click();
  const depth = lab.getByRole('region', { name: 'Depth history', exact: true });
  const sample = depth.getByRole('combobox', { name: 'Observed depth sample', exact: true });
  const sampleOption = sample.locator('option').filter({ hasText: '04:08:00.021' });
  await expect(sampleOption).toHaveCount(1);
  const sampleValue = (await sampleOption.getAttribute('value'))!;
  await expect(sample).toHaveValue(sampleValue); // Prior book already selected for B; only its price is browsed.
  const price = depth.getByRole('combobox', { name: 'Depth evidence price', exact: true });
  const row = price.locator('option').filter({ hasText: /^64922 USDT · bid/ });
  await expect(row).toHaveCount(1);
  await price.selectOption((await row.getAttribute('value'))!);
  await expect(depth.getByRole('region', { name: 'Selected depth evidence', exact: true })).toContainText('2.0026');
  await expect(selection(lab)).toContainText('04:08:40–04:08:50');
  await depth.getByRole('button', { name: 'Trace depth row', exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('64922');
  await expect(panel).toContainText('04:08:00.021');
  await expect(selection(lab)).toContainText('04:08:40–04:08:50');
  await panel.getByRole('button', { name: 'Back to events', exact: true }).click();
  await expect(selection(lab)).toContainText('04:08:40–04:08:50');
  await expect(event(lab)).toHaveAttribute('aria-pressed', 'true');
  await finish();
});

test('a hidden rewind retires a browsed depth row instead of restoring it on re-admission', async ({ display }) => {
  const { root, lab, finish } = await historical(display.page, display.api);
  await lab.getByRole('button', { name: 'Depth map', exact: true }).click();
  const depth = lab.getByRole('region', { name: 'Depth history', exact: true });
  const sample = depth.getByRole('combobox', { name: 'Observed depth sample', exact: true });
  const later = sample.locator('option').filter({ hasText: '04:09:00.005' });
  await expect(later).toHaveCount(1);
  const laterValue = (await later.getAttribute('value'))!;
  expect(laterValue).toBe('3');
  await sample.selectOption(laterValue);
  const price = depth.getByRole('combobox', { name: 'Depth evidence price', exact: true });
  const bid = price.locator('option').filter({ hasText: /^64922 USDT · bid/ });
  await expect(bid).toHaveCount(1);
  const manualPriceValue = (await bid.getAttribute('value'))!;
  await price.selectOption(manualPriceValue);
  await expect(price).toHaveValue(manualPriceValue);
  const evidence = depth.getByRole('region', { name: 'Selected depth evidence', exact: true });
  await expect(evidence).toContainText('04:09:00.005');
  await expect(evidence).toContainText('bid price 64922 USDT · resting size 1.1048 base units');
  await expect(selection(lab)).toContainText('04:09:00–04:09:10');

  await lab.getByRole('button', { name: 'Tape', exact: true }).click();
  await setClock(root, endSample - 1);
  await lab.getByRole('button', { name: 'Depth map', exact: true }).click();
  await expect(sample).not.toHaveValue(laterValue);
  await expect(depth.getByRole('region', { name: 'Selected depth evidence', exact: true })).toContainText('04:08:00.021');
  await lab.getByRole('button', { name: 'Tape', exact: true }).click();
  await setClock(root, initial);
  await lab.getByRole('button', { name: 'Depth map', exact: true }).click();
  // The selected 04:09:00 bin naturally regains its latest eligible sample,
  // but the retired manual price must not return with it.
  await expect(selection(lab)).toContainText('04:09:00–04:09:10');
  await expect(sample).toHaveValue(laterValue);
  await expect(evidence).toContainText('04:09:00.005');
  await expect(price).not.toHaveValue(manualPriceValue);
  // Largest supplied resting row across both sides at this sample: ask 64936.
  const largest = price.locator('option').filter({ hasText: /^64936 USDT · ask/ });
  await expect(largest).toHaveCount(1);
  await expect(price).toHaveValue((await largest.getAttribute('value'))!);
  await expect(evidence).not.toContainText('bid price 64922 USDT');
  await expect(evidence).toContainText('ask price 64936 USDT · resting size 21.23521 base units');
  await depth.getByRole('button', { name: 'Trace depth row', exact: true }).click();
  const panel = level(lab);
  await expect(panel).toBeVisible();
  await expect(panel.locator('.level-trace-identity h2')).toHaveText('64936 USDT');
  await expect(panel.locator('.level-trace-identity')).toContainText('Selected sample · 2026-11-17 04:09:00.005 UTC');
  await expect(panel.getByRole('combobox', { name: 'Resting side', exact: true })).toHaveValue('ask');
  const laterSample = panel.locator('.level-trace-observation').filter({ hasText: 'Later sample' });
  await expect(laterSample).toContainText('04:09:00.005');
  await expect(laterSample.locator('.level-trace-observation-value b')).toHaveText('21.23521 BTC');
  await expect(selection(lab)).toContainText('04:09:00–04:09:10');
  await panel.getByRole('button', { name: 'Back to events', exact: true }).click();
  await expect(lab.getByRole('button', { name: 'Inspect interval 04:09:00–04:09:10', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await finish();
});

test('the real ETH book tied to pinned prints is visible but cannot establish event order or residual', async ({ display }) => {
  const { root, lab, tape, detail, finish } = await historical(display.page, display.api);
  await root.getByRole('button', { name: 'Select ETH perpetual', exact: true }).click();
  await setClock(root, Date.UTC(2026, 10, 17, 4, 8, 0, 22));
  await lab.getByRole('button', { name: 'Inspect interval 04:07:00–04:07:10', exact: true }).click();
  await lab.getByRole('button', { name: 'Tape', exact: true }).click();
  await tape.getByRole('button', { name: /^Inspect group 04:07:00\.054\b/ }).click();
  await detail.getByRole('button', { name: /^Pin price 1828\.4(?:\D|$)/ }).click();
  await lab.getByRole('button', { name: 'Trace level', exact: true }).click();
  const panel = level(lab);
  await expect(panel.getByRole('combobox', { name: 'Resting side', exact: true })).toHaveValue('ask');
  const narrow = panel.getByRole('region', { name: 'At timestamp · exact price', exact: true });
  await expect(narrow).toContainText('2 observed prints');
  await expect(quantity(narrow, 'Buy')).toHaveText('0.0096 ETH');
  const book = panel.getByRole('region', { name: 'Dated book evidence', exact: true });
  await expect(book).toContainText('04:07:00.054');
  await expect(book).toContainText('131.148 ETH');
  await expect(book).toContainText(/tie|simultaneous|same timestamp/i);
  const explain = panel.getByRole('button', { name: 'Explain this event', exact: true });
  const explanation = panel.locator('.level-trace-explanation');
  const checkTie = async () => {
    await explain.click();
    await expect(quantity(explanation, 'Observed')).toContainText('0.0096 ETH bought');
    await expect(quantity(explanation, 'Calculated')).toHaveCount(0);
    const unknown = quantity(explanation, 'Unknown');
    await expect(unknown).toContainText(/same|share|coincid|tied|simultaneous/i);
    await expect(unknown).toContainText(/order|sequence|which came first/i);
    await explain.click();
  };
  await checkTie();
  await panel.getByRole('button', { name: 'Between samples', exact: true }).click();
  await expect(book).toContainText('04:06:00.036');
  await expect(book).toContainText('04:08:00.021');
  await expect(book).toContainText('364.6315 ETH');
  await expect(book.locator('.level-trace-math > div > strong')).toHaveText(['Unavailable', 'Unavailable']);
  await checkTie();
  await expect(selection(lab)).toContainText('04:07:00–04:07:10');
  await finish();
});

test('explanation, fixed-snapshot sweep and authored projection distinguish facts from unknowable paths', async ({ display }) => {
  const { lab, tape, detail, finish } = await historical(display.page, display.api);
  const panel = await pinB(lab, tape, detail);
  const explain = panel.getByRole('button', { name: 'Explain this event', exact: true });
  const explanation = panel.locator('.level-trace-explanation');
  const observed = quantity(explanation, 'Observed');
  const calculated = quantity(explanation, 'Calculated');
  await explain.click();
  await expect(observed).toContainText('1.23817 BTC sold');
  await expect(explanation).not.toContainText(/1\.24736|1\.1048|0\.34956/);
  await expect(calculated).toHaveCount(0);
  await expect(panel).toContainText(/unresolved|cannot|unknown/i);
  await expect(panel).toContainText(/observ|needed|decide/i);
  await explain.click();
  await panel.getByRole('button', { name: 'Between samples', exact: true }).click();
  await explain.click();
  await expect(observed).toContainText('1.23817 BTC sold');
  await expect(observed).toContainText('1.24736 BTC sold');
  await expect(observed).not.toContainText(/residual|0\.34956|0\.8978/);
  await expect(calculated).toContainText('0.8978 BTC');
  await expect(calculated).toContainText('+0.34956 BTC');
  await expect(quantity(explanation, 'Unknown')).toContainText(/not prove|cannot|unknown/i);
  await explain.click();
  await panel.getByRole('button', { name: 'At timestamp', exact: true }).click();
  await panel.getByRole('button', { name: 'Snapshot sweep', exact: true }).click();
  await expect(panel).toContainText('04:08:00.021');
  await expect(panel).toContainText('6.16114'); // Whole sell group, not the 64922 subtotal.
  await expect(panel).toContainText(/snapshot|sample/i);
  await expect(panel).toContainText(/hypothetical|counterfactual|not.*fill|not.*execut/i);

  const toggle = panel.getByRole('button', { name: 'Compare synthetic paths', exact: true });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const lesson = panel.getByRole('region', { name: 'Synthetic order book paths', exact: true });
  await expect(lesson).toBeVisible();
  await expect(lesson).toContainText(/synthetic/i);
  const first = lesson.getByRole('region', { name: 'Synthetic trace 1' });
  const second = lesson.getByRole('region', { name: 'Synthetic trace 2' });
  const projection = lesson.getByRole('button', { name: 'Samples only', exact: true });
  const dense = lesson.getByRole('button', { name: 'Dense observations', exact: true });
  await expect(projection).toHaveAttribute('aria-pressed', 'true');
  const firstRows = first.getByRole('list', { name: 'Dated observations' });
  const secondRows = second.getByRole('list', { name: 'Dated observations' });
  await expect(firstRows).toHaveText(await secondRows.innerText(), { useInnerText: true });
  await expect(first.locator('.flow-lesson-explanation')).toHaveText(await second.locator('.flow-lesson-explanation').innerText());
  await dense.click();
  await expect(firstRows).toContainText('100 × 2');
  await expect(secondRows).toContainText('100 × 18');
  await expect(first.locator('.flow-lesson-explanation')).not.toHaveText(await second.locator('.flow-lesson-explanation').innerText());
  await projection.click();
  await expect(firstRows).toHaveText(await secondRows.innerText(), { useInnerText: true });
  await expect(first.locator('.flow-lesson-explanation')).toHaveText(await second.locator('.flow-lesson-explanation').innerText());
  await lesson.getByRole('button', { name: 'Return to best', exact: true }).click();
  await expect(projection).toHaveAttribute('aria-pressed', 'true');
  await dense.click();
  await expect(first.locator('.flow-lesson-ofi')).not.toHaveText(await second.locator('.flow-lesson-ofi').innerText());
  await projection.click();
  await expect(first.locator('.flow-lesson-ofi')).toHaveCount(0);
  await expect(second.locator('.flow-lesson-ofi')).toHaveCount(0);
  await finish();
});
