import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { Study } from '../src/history/study-model';
import { test } from './display-fixture';

// Packaged Chromium and the existing loopback fixture only. Page evaluation is
// read-only: focus, rendered cell labels and layout; no injected state or clocks.
const study = JSON.parse(readFileSync(new URL('../src/history/reservoir.json', import.meta.url), 'utf8')) as Study;
const btc = study.markets.find(market => market.symbol === 'BTC')!;
const initial = Date.UTC(2026, 10, 17, 4, 9, 31);
const a = Date.UTC(2026, 10, 17, 4, 8, 10);
const b = Date.UTC(2026, 10, 17, 4, 8, 40);
const tie = b + 612;
const stamp = (ms: number) => new Date(ms).toISOString().slice(11, 23).replace(/0+$/, '').replace(/\.$/, '');
const interval = (start: number, seconds = 10) => `${stamp(start)}–${stamp(start + seconds * 1000)}`;
const event = (lab: Locator, start: number, seconds = 10) => lab.getByRole('button', {
  name: `Inspect interval ${interval(start, seconds)}`, exact: true,
});
const groupRows = (tape: Locator) => tape.getByRole('button', { name: /^Inspect group / });
const printRows = (tape: Locator) => tape.getByRole('button', { name: /^Inspect print / });
const price = (detail: Locator, value: string) => detail.getByRole('button', { name: new RegExp(`^Pin price ${value}(?:\\D|$)`) });
const constituent = (detail: Locator, ordinal: number) => detail.getByRole('button', {
  name: new RegExp(`^Select constituent ${ordinal}(?:\\D|$)`),
});

async function owners(api: APIRequestContext) {
  const response = await api.get('/api/v1/sessions', { timeout: 2000, maxRedirects: 0 });
  try {
    expect(response.ok()).toBe(true);
    return (await response.json() as { sessions: { id: string }[] }).sessions;
  } finally { await response.dispose(); }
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
  const clock = root.getByRole('slider', { name: 'Historical time', exact: true });
  await expect(clock).toHaveValue(String(initial));
  await root.getByRole('button', { name: 'Flow Lab', exact: true }).click();
  const lab = root.getByRole('region', { name: 'Flow Lab', exact: true });
  await expect(lab.getByRole('combobox', { name: 'Flow interval', exact: true })).toHaveValue('10');
  const tape = lab.getByRole('region', { name: 'Execution tape', exact: true });
  const detail = tape.getByRole('region', { name: 'Timestamp evidence', exact: true });
  const openTape = async () => {
    await lab.getByRole('button', { name: 'Tape', exact: true }).click();
    await expect(tape).toBeVisible();
  };
  const finish = async () => {
    expect(requests).toEqual([]);
    expect(sockets).toEqual([]);
    await expect.poll(() => owners(api)).toEqual([]);
    await page.close();
  };
  return { page, root, lab, clock, tape, detail, openTape, finish };
}

async function setClock(root: Locator, ms: number) {
  const input = root.getByLabel('Historical clock', { exact: true });
  if (!await input.isVisible()) await root.locator('summary').filter({ hasText: /^Set time$/ }).click();
  await input.fill(new Date(ms).toISOString().slice(11, 23));
  await expect(root.getByRole('slider', { name: 'Historical time', exact: true })).toHaveValue(String(ms));
  await expect(root.getByTestId('study-playhead')).toHaveAttribute('datetime', new Date(ms).toISOString());
}

async function expectTapeFocus(tape: Locator) {
  await expect.poll(() => tape.evaluate(element => element.contains(document.activeElement))).toBe(true);
}

async function tabTo(page: Page, target: Locator, held?: Locator) {
  // Bound ordinary forward navigation, including the footprint's profile rows.
  // Never focus the destination directly: that would skip the regression.
  for (let step = 0; step < 128; step++) {
    if (await target.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
    if (held) await expect(held).toBeVisible();
  }
  await expect(target).toBeFocused();
}

async function expectContained(page: Page, locator: Locator) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  await expect.poll(() => locator.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    let left = 0, right = window.innerWidth, top = 0, bottom = window.innerHeight;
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
    return bounds.width > 0 && bounds.height > 0 && bounds.left >= left - 1 && bounds.right <= right + 1
      && bounds.top >= top - 1 && bounds.bottom <= bottom + 1;
  })).toBe(true);
}

async function expectExposed(page: Page, target: Locator, below?: 'columns' | 'ticket') {
  // Never scroll or focus the target to make this assertion pass. The sticky
  // header can cover a row even when all its clipping ancestors contain it.
  await expectContained(page, target);
  await expect.poll(() => target.evaluate((element, below) => {
    const bounds = element.getBoundingClientRect();
    if (below) {
      const header = below === 'columns' ? element.closest('.tape-list-scroll')?.querySelector('.tape-columns')
        : element.closest('.tape-detail')?.querySelector('.tape-detail-header');
      if (!header || bounds.top < header.getBoundingClientRect().bottom - 1) return false;
    }
    const x = bounds.left + bounds.width / 2;
    return [bounds.top + 1, bounds.bottom - 1].every(y => element.contains(document.elementFromPoint(x, y)));
  }, below)).toBe(true);
}

const expectRevealed = (page: Page, row: Locator) => expectExposed(page, row, 'columns');

async function holdEnter(page: Page, pager: Locator) {
  await pager.focus();
  await page.keyboard.down('Enter');
  // Wait for the endpoint handoff, then repeat on the actual focus recipient.
  await expect(pager).toBeDisabled();
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
}

async function expectTicket(detail: Locator, time: string, ordinal: number) {
  await expect(detail.getByRole('heading', { level: 3 })).toHaveText(time);
  await expect(detail.getByText(`Pinned record #${ordinal}`, { exact: true })).toBeVisible();
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  async function filteredPrints(display: { page: Page; api: APIRequestContext }, start: number, side: 'buy' | 'sell') {
    const study = await historical(display.page, display.api);
    await study.page.setViewportSize(viewport);
    await event(study.lab, start).click();
    await study.openTape();
    await study.tape.getByRole('button', { name: 'Individual prints', exact: true }).click();
    await study.tape.getByRole('combobox', { name: 'Tape side', exact: true }).selectOption(side);
    return study;
  }

  test(`tape continuity: clear reveals the second identical B sell at ${viewport.width}`, async ({ display }) => {
    const { page, tape, detail, finish } = await filteredPrints(display, b, 'sell');
    const twins = tape.getByRole('button', { name: /^Inspect print 04:08:40\.612\b.*Sell.*\b64923\b.*\b0\.00018\b.*constituent (9|12)$/ });
    await expect(twins).toHaveCount(2);
    const row = twins.last();
    await expect(row).toHaveAccessibleName(/constituent 12$/);
    await row.click();
    await tape.getByRole('button', { name: 'Clear tape filters', exact: true }).click();
    await expect(tape).toContainText('1–25 / 29 prints');
    await expect(twins.first()).toHaveAttribute('aria-pressed', 'false');
    await expect(row).toHaveAttribute('aria-pressed', 'true');
    await expectTicket(detail, '04:08:40.612', 12);
    await expectRevealed(page, row);
    await expectExposed(page, tape.locator(':focus:enabled'));
    await finish();
  });

  test(`tape continuity: held Enter on Previous preserves the off-page A buy at ${viewport.width}`, async ({ display }) => {
    const { page, tape, detail, finish } = await filteredPrints(display, a, 'buy');
    const row = tape.getByRole('button', { name: /^Inspect print 04:08:10\.593\b.*Buy.*\b64931\b.*\b0\.01203\b.*constituent 1$/ });
    await row.click();
    await tape.getByRole('button', { name: 'Clear tape filters', exact: true }).click();
    await expect(tape).toContainText('26–32 / 32 prints');
    await expectRevealed(page, row);
    await holdEnter(page, tape.getByRole('button', { name: 'Previous tape page', exact: true }));
    await expect(tape).toContainText('1–25 / 32 prints');
    await expect(row).toHaveCount(0);
    await expectTicket(detail, '04:08:10.593', 1);
    await expectExposed(page, tape.locator(':focus:enabled'));

    // Compact paging can hand focus to the first row rather than Next.
    await tabTo(page, tape.getByRole('button', { name: 'Next tape page', exact: true }));
    await page.keyboard.press('Enter');
    await expect(tape).toContainText('26–32 / 32 prints');
    await expect(row).toHaveAttribute('aria-pressed', 'true');
    await expectRevealed(page, row);
    await finish();
  });

  test(`tape continuity: held Enter advances once and return reveals record #1 of 44 at ${viewport.width}`, async ({ display }) => {
    const { page, lab, tape, detail, openTape, finish } = await historical(display.page, display.api);
    await page.setViewportSize(viewport);
    await event(lab, Date.UTC(2026, 10, 17, 4, 6)).click();
    await openTape();
    await tape.getByRole('button', { name: /^Inspect group 04:06:04\.616\b.*44 prints/ }).click();
    await detail.getByRole('button', { name: 'All group prints', exact: true }).click();
    const first = constituent(detail, 1);
    await first.press('Enter');
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await holdEnter(page, detail.getByRole('button', { name: 'Next constituent page', exact: true }));
    await expect(detail).toContainText('26–44 / 44');
    await expectTicket(detail, '04:06:04.616', 1);
    await expectExposed(page, detail.locator(':focus:enabled'));

    await tabTo(page, detail.getByRole('button', { name: 'Previous constituent page', exact: true }));
    await page.keyboard.press('Enter');
    await expect(detail).toContainText('1–25 / 44');
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await expectTicket(detail, '04:06:04.616', 1);
    await expectExposed(page, first, 'ticket');
    await expectExposed(page, detail.locator(':focus:enabled'));
    await finish();
  });
}

test('tape continuity: T reveals A and an arrow alone pins the neighboring group at 390', async ({ display }) => {
  const { page, lab, tape, detail, clock, finish } = await historical(display.page, display.api);
  await page.setViewportSize({ width: 390, height: 844 });
  await event(lab, a).click();
  await lab.getByRole('slider', { name: 'Inspect flow interval', exact: true }).press('t');
  const largest = tape.getByRole('button', { name: /^Inspect group 04:08:13\.457\b/ });
  await expect(largest).toBeFocused();
  await expectRevealed(page, largest);
  await page.keyboard.press('ArrowUp');
  const neighbor = tape.getByRole('button', { name: /^Inspect group 04:08:13\.528\b/ });
  await expect(neighbor).toBeFocused();
  await expect(neighbor).toHaveAttribute('aria-pressed', 'true');
  await expectRevealed(page, neighbor);
  await expect(detail.getByRole('heading', { level: 3 })).toHaveText('04:08:13.528');
  await expect(clock).toHaveValue(String(initial));
  await finish();
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
  test(`BTC A/B distinguishes group size, print size and price concentration at ${viewport.width}`, async ({ display }) => {
    const { page, lab, clock, tape, detail, openTape, finish } = await historical(display.page, display.api);
    await page.setViewportSize(viewport);
    await event(lab, a).click();
    await openTape();
    await expect(detail).toContainText('04:08:13.457');
    await expect(detail).toContainText('5.87318');
    await expect(detail).toContainText('1.68746');
    await expect(detail.getByRole('button', { name: /^Pin price / })).toHaveCount(1);
    await expect(price(detail, '64930')).toHaveAccessibleName(/\b17\b/);
    await expect(price(detail, '64930')).toHaveAttribute('aria-pressed', 'false');
    const minimum = tape.getByRole('textbox', { name: 'Minimum tape size', exact: true });
    const statistics = tape.getByLabel('All interval statistics', { exact: true });
    const aStatistics = await statistics.innerText();
    const observations = tape.getByRole('region', { name: 'Tape observations', exact: true });
    // The all-interval evidence remains visible even when no display rows match.
    await minimum.fill('6');
    await expect(groupRows(tape)).toHaveCount(0);
    await expect(observations).toContainText(/0\s*\/\s*32 prints/);
    await expect(observations).toContainText(/0\s*\/\s*7\.08304 BTC/);
    await expect(statistics).toHaveText(aStatistics, { useInnerText: true });
    await tape.getByRole('button', { name: 'Individual prints', exact: true }).click();
    await expect(printRows(tape)).toHaveCount(0);
    await expect(statistics).toHaveText(aStatistics, { useInnerText: true });
    await event(lab, b).click();
    await expect(minimum).toHaveValue('6');
    await expect(printRows(tape)).toHaveCount(0);
    await expect(observations).toContainText(/0\s*\/\s*29 prints/);
    const bStatistics = await statistics.innerText();
    await tape.getByRole('button', { name: 'Timestamp groups', exact: true }).click();
    await expect(groupRows(tape)).toHaveCount(1);
    await expect(observations).toContainText(/21\s*\/\s*29 prints/);
    await expect(observations).toContainText(/6\.16114\s*\/\s*6\.22926 BTC/);
    await expect(statistics).toHaveText(bStatistics, { useInnerText: true });
    await expect(groupRows(tape)).toHaveAccessibleName(/^Inspect group 04:08:40\.612\b/);
    await expect(detail).toContainText('6.16114');
    await expect(detail).toContainText('1.15526');
    await expect(detail.getByRole('button', { name: /^Pin price / })).toHaveCount(6);
    for (const value of ['64918', '64919', '64920', '64921', '64922', '64923']) {
      await expect(price(detail, value)).toHaveCount(1);
    }
    // Maximum count and maximum size belong to different exact prices.
    await expect(price(detail, '64923')).toHaveAccessibleName(/\b12\b/);
    await expect(price(detail, '64923')).toHaveAccessibleName(/0\.87866/);
    await expect(price(detail, '64919')).toHaveAccessibleName(/\b2\b/);
    await expect(price(detail, '64919')).toHaveAccessibleName(/2\.1575(?:0)?\b/);
    await expect(price(detail, '64922')).toHaveAccessibleName(/\b3\b/);
    await expect(price(detail, '64922')).toHaveAccessibleName(/1\.23817/);
    await expectContained(page, minimum);
    await expectContained(page, detail.getByRole('button', { name: 'All group prints', exact: true }));
    await tape.getByRole('button', { name: 'Clear tape filters', exact: true }).click();
    await price(detail, '64922').click();
    await expect(price(detail, '64922')).toHaveAttribute('aria-pressed', 'true');
    await detail.getByRole('button', { name: 'All group prints', exact: true }).click();
    // Opening the unfiltered group must reveal the pinned price's largest
    // constituent without an extra scroll, while retaining every source record.
    await expect(constituent(detail, 13)).toContainText('1.00218');
    await expectContained(page, constituent(detail, 13));
    await expectContained(page, detail.getByRole('heading', { level: 3, name: '04:08:40.612', exact: true }));
    await expectContained(page, detail.getByText('21 prints', { exact: true }));
    const prints = btc.trades.filter(print => print[0] === tie);
    await expect(detail.getByRole('button', { name: /^Select constituent / })).toHaveCount(21);
    for (const [index, print] of prints.entries()) {
      const row = constituent(detail, index + 1);
      await expect(row).toContainText(print[2]);
      await expect(row).toContainText(print[3]);
    }
    // Deep constituent scrolling must not detach the records from their ticket.
    await constituent(detail, 21).scrollIntoViewIfNeeded();
    await expectContained(page, constituent(detail, 21));
    await expectContained(page, detail.getByRole('heading', { level: 3, name: '04:08:40.612', exact: true }));
    await expectContained(page, detail.getByText('21 prints', { exact: true }));
    // Two equal-looking source records remain separately selectable, not deduped.
    await expect(constituent(detail, 9)).toContainText('0.00018');
    await expect(constituent(detail, 12)).toContainText('0.00018');
    await constituent(detail, 12).click();
    await expect(constituent(detail, 12)).toHaveAttribute('aria-pressed', 'true');
    await expect(constituent(detail, 9)).toHaveAttribute('aria-pressed', 'false');
    await expectContained(page, constituent(detail, 12));
    await tape.getByRole('button', { name: 'Individual prints', exact: true }).click();
    const equalPrints = printRows(tape).filter({ hasText: '0.00018' });
    await expect(equalPrints).toHaveCount(2);
    await equalPrints.first().click();
    await expect(constituent(detail, 9)).toHaveAttribute('aria-pressed', 'true');
    await expect(constituent(detail, 12)).toHaveAttribute('aria-pressed', 'false');
    await minimum.fill('6');
    await expect(printRows(tape)).toHaveCount(0);
    await expect(constituent(detail, 9)).toHaveAttribute('aria-pressed', 'true');
    await expect(tape).toContainText(/outside.*filter/i);
    await expect(clock).toHaveValue(String(initial));
    await finish();
  });
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
  const keyboard = viewport.width === 1440;
  for (const pin of [
    { interval: a, filter: 'A Buy', matches: 10, total: 32, time: '04:08:10.593', ordinal: 1,
      name: /^Inspect print 04:08:10\.593\b.*Buy.*\b64931\b.*\b0\.01203\b.*constituent 1\b/,
      record: /\bbuy\b.*\b64931\b.*\b0\.01203\b/i },
    { interval: b, filter: 'B minimum 1', matches: 4, total: 29, time: '04:08:40.612', ordinal: 19,
      name: /^Inspect print 04:08:40\.612\b.*Sell.*\b64919\b.*\b1\.15526\b.*constituent 19\b/,
      record: /\bsell\b.*\b64919\b.*\b1\.15526\b/i },
  ]) {
    test(`pin recovery ${pin.filter} → all prints at ${viewport.width}`, async ({ display }) => {
      const { page, lab, clock, tape, detail, openTape, finish } = await historical(display.page, display.api);
      await page.setViewportSize(viewport);
      await event(lab, pin.interval).click();
      await openTape();
      await detail.getByRole('button', { name: 'All group prints', exact: true }).click();
      await tape.getByRole('button', { name: 'Individual prints', exact: true }).click();
      const side = tape.getByRole('combobox', { name: 'Tape side', exact: true });
      const minimum = tape.getByRole('textbox', { name: 'Minimum tape size', exact: true });
      if (pin.interval === a) await side.selectOption('buy');
      else await minimum.fill('1');
      const rows = printRows(tape);
      await expect(rows).toHaveCount(pin.matches);
      const row = tape.getByRole('button', { name: pin.name });
      if (keyboard) {
        await tabTo(page, rows.first());
        // A is the last buy; B is the third qualifying print, not the
        // adjacent 1.00224 sell at the very same timestamp and price.
        if (pin.interval === a) await page.keyboard.press('End');
        else {
          await page.keyboard.press('ArrowDown');
          await page.keyboard.press('ArrowDown');
        }
        await expect(row).toBeFocused();
        await page.keyboard.press('Enter');
      } else await row.click();

      const expectRecord = async () => {
        await expectTicket(detail, pin.time, pin.ordinal);
        const selected = constituent(detail, pin.ordinal);
        await expect(selected).toHaveAccessibleName(pin.record);
        await expect(selected).toHaveAttribute('aria-pressed', 'true');
        await expect(detail.getByRole('button', { name: /^Select constituent /, pressed: true })).toHaveCount(1);
      };
      await expect(row).toHaveAttribute('aria-pressed', 'true');
      await expectRecord();

      const observations = tape.getByRole('region', { name: 'Tape observations', exact: true });
      const previous = observations.getByRole('button', { name: 'Previous tape page', exact: true });
      const next = observations.getByRole('button', { name: 'Next tape page', exact: true });
      const expectRecovered = async () => {
        await expect(observations).toContainText(`26–${pin.total} / ${pin.total} prints`);
        await expect(rows).toHaveCount(pin.total - 25);
        await expect(previous).toBeEnabled();
        await expect(next).toBeDisabled();
        await expect(row).toHaveAttribute('aria-pressed', 'true');
        await expectRevealed(page, row);
        await expectRecord();
      };
      const activate = (control: Locator) => keyboard ? control.press('Enter') : control.click();
      await activate(tape.getByRole('button', { name: 'Clear tape filters', exact: true }));
      await expect(side).toHaveValue('all');
      await expect(minimum).toHaveValue('');
      await expectRecovered();
      await expect.poll(() => tape.evaluate(element => {
        const active = document.activeElement;
        return active !== null && element.contains(active) && !active.matches(':disabled');
      })).toBe(true);
      await page.keyboard.press('Tab');
      await expectTapeFocus(tape);

      // Browsing elsewhere is deliberate. Even inspecting the same ticket
      // in another detail view must not yank the list back to the pin.
      await activate(previous);
      await expect(rows).toHaveCount(25);
      await expectRecord();
      await activate(detail.getByRole('button', { name: 'Exact prices', exact: true }));
      await activate(detail.getByRole('button', { name: 'All group prints', exact: true }));
      const expectBrowsing = async () => {
        await expect(observations).toContainText(`1–25 / ${pin.total} prints`);
        await expect(previous).toBeDisabled();
        await expect(next).toBeEnabled();
        await expect(row).toHaveCount(0);
        await expectRecord();
      };
      await expectBrowsing();

      // Reopening Tape requests focus, not a new selection or a trip to the pin.
      await activate(lab.getByRole('button', { name: 'Footprint', exact: true }));
      await expect(tape).toBeHidden();
      if (keyboard) await page.keyboard.press('t');
      else await openTape();
      await expectExposed(page, tape.locator(':focus:enabled'));
      await expectBrowsing();
      await expect(clock).toHaveValue(String(initial));

      await activate(next);
      await expectRecovered();
      await expect(clock).toHaveValue(String(initial));
      await finish();
    });
  }

  test(`pin recovery mixed group retains the excluded sell under Buy at ${viewport.width}`, async ({ display }) => {
    const { page, lab, clock, tape, detail, openTape, finish } = await historical(display.page, display.api);
    await page.setViewportSize(viewport);
    await event(lab, a).click();
    await openTape();
    await tape.getByRole('button', { name: 'Individual prints', exact: true }).click();
    const sell = tape.getByRole('button', { name: /^Inspect print 04:08:13\.950?\b.*Sell.*\b64930\b.*0\.01232\b/ });
    await sell.click();
    await detail.getByRole('button', { name: 'All group prints', exact: true }).click();
    const excluded = constituent(detail, 1), matching = constituent(detail, 2);
    await expect(excluded).toHaveAttribute('aria-pressed', 'true');
    await tape.getByRole('combobox', { name: 'Tape side', exact: true }).selectOption('buy');
    await expect(sell).toHaveCount(0);
    const warning = /outside\s+filter/i;
    const outside = tape.getByText(warning);
    await expect(outside.first()).toBeVisible();
    await tape.getByRole('button', { name: 'Timestamp groups', exact: true }).press('Enter');
    const group = tape.getByRole('button', { name: /^Inspect group 04:08:13\.950?\b/ });
    await expect(group).toHaveAccessibleName(/Mixed.*\b2 prints\b.*64930.*64931.*\b0\.04034\b/);
    await expectRevealed(page, group);
    await expect(detail.getByRole('heading', { level: 3 })).toHaveText(/^04:08:13\.950?$/);
    await expect(detail.getByRole('button', { name: /^Select constituent / })).toHaveCount(2);
    await expect(excluded).toHaveAccessibleName(/\bsell\b.*64930.*0\.01232\b/i);
    await expect(matching).toHaveAccessibleName(/\bbuy\b.*64931.*0\.02802\b/i);
    await expect(excluded).toHaveAttribute('aria-pressed', 'true');
    await expect(matching).toHaveAttribute('aria-pressed', 'false');
    await expect(outside.first()).toBeVisible();
    await expectContained(page, outside.first());

    // The disclosure follows the selected record, not just the mixed group.
    await matching.press('Enter');
    await expect(matching).toHaveAttribute('aria-pressed', 'true');
    await expect(excluded).toHaveAttribute('aria-pressed', 'false');
    // A persistent per-row warning on the unselected sell is still truthful.
    const sellRecord = detail.getByRole('listitem').filter({ hasText: '0.01232' });
    await expect(outside).toHaveCount(await sellRecord.getByText(warning).count());
    await excluded.click();
    await expect(excluded).toHaveAttribute('aria-pressed', 'true');
    await expect(outside.first()).toBeVisible();
    await expect(clock).toHaveValue(String(initial));
    await finish();
  });
}

test('T focuses Tape, row keys rove, and interval arrows do not seek', async ({ display }) => {
  const { page, lab, clock, tape, openTape, finish } = await historical(display.page, display.api);
  await event(lab, b).click();
  const flow = lab.getByRole('slider', { name: 'Inspect flow interval', exact: true });
  await flow.focus();
  await flow.press('t');
  await expect(tape).toBeVisible();
  await expectTapeFocus(tape);
  const rows = groupRows(tape);
  await rows.first().focus();
  await rows.first().press('ArrowDown');
  await expect(rows.nth(1)).toBeFocused();
  await rows.nth(1).press('End');
  await expect(rows.last()).toBeFocused();
  await rows.last().press('ArrowUp');
  await expect(rows.nth((await rows.count()) - 2)).toBeFocused();
  await page.keyboard.press('Home');
  await expect(rows.first()).toBeFocused();
  await rows.first().press('ArrowLeft');
  await expect(event(lab, b - 10_000)).toHaveAttribute('aria-pressed', 'true');
  await expectTapeFocus(tape);
  await page.keyboard.press('ArrowRight');
  await expect(event(lab, b)).toHaveAttribute('aria-pressed', 'true');
  const minimum = tape.getByRole('textbox', { name: 'Minimum tape size', exact: true });
  await minimum.focus();
  await minimum.press('t');
  await expect(minimum).toBeFocused();
  await minimum.fill('');
  const side = tape.getByRole('combobox', { name: 'Tape side', exact: true });
  await side.focus();
  await side.press('t');
  await expect(side).toBeFocused();
  await lab.getByRole('button', { name: 'Footprint', exact: true }).click();
  await openTape();
  await expectTapeFocus(tape);
  await expect(clock).toHaveValue(String(initial));
  await finish();
});

test('a grouped footprint cell opens its tape; exact pins survive regrouping and exploratory hover', async ({ display }) => {
  const { page, lab, clock, tape, detail, openTape, finish } = await historical(display.page, display.api);
  await event(lab, b).click();
  const footprint = lab.getByRole('region', { name: 'Executed footprint', exact: true });
  await footprint.getByRole('combobox', { name: 'Footprint price grouping', exact: true }).selectOption('10');
  const cells = footprint.getByRole('button', { name: /^\[04:08:40, 04:08:50\).*; price / });
  // Read the authored grid's actual half-open band rather than assuming that
  // a visual grouping multiplier is an exchange tick or one exact price.
  const labels = await cells.evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')!));
  const label = labels.find(value => {
    const band = value.match(/price \[(\d+), (\d+)\)/);
    return band !== null && BigInt(band[1]!) <= 64922n && BigInt(band[2]!) > 64922n;
  });
  expect(label).toBeDefined();
  const cell = footprint.getByRole('button', { name: label!, exact: true });
  await cell.focus();
  await expect(footprint.getByRole('button', { name: 'Open cell tape', exact: true })).toBeVisible();
  await cell.press('t');
  await expect(tape).toBeVisible();
  await expectTapeFocus(tape);
  await expect(event(lab, b)).toHaveAttribute('aria-pressed', 'true');
  await expect(detail).toContainText('04:08:40.612');
  await expect(detail.getByRole('button', { name: /^Pin price / })).toHaveCount(6);
  await expect(tape.getByRole('button', { name: 'Clear tape price band', exact: true })).toBeVisible();
  const band = label!.match(/price (\[\d+, \d+\))/)![1]!;
  await expect(tape).toContainText(band);
  const bounds = label!.match(/price \[(\d+), (\d+)\)/)!;
  const low = BigInt(bounds[1]!), high = BigInt(bounds[2]!);
  const intervalPrints = btc.trades.filter(print => print[0] >= b && print[0] < b + 10_000);
  const inBand = intervalPrints.filter(print => BigInt(print[2]) >= low && BigInt(print[2]) < high);
  const matchingTimes = new Set(inBand.map(print => print[0]));
  const represented = intervalPrints.filter(print => matchingTimes.has(print[0]));
  // Compute an independent exact-decimal oracle from the bundled raw records,
  // not from the tape's own aggregation or the footprint's displayed totals.
  const total = (prints: typeof intervalPrints) => {
    const places = prints.reduce((maximum, print) => Math.max(maximum, print[3].split('.')[1]?.length ?? 0), 0);
    const units = prints.reduce((sum, print) => {
      const [whole, fraction = ''] = print[3].split('.');
      return sum + BigInt(`${whole!}${fraction.padEnd(places, '0')}`);
    }, 0n);
    const digits = units.toString().padStart(places + 1, '0');
    return places ? `${digits.slice(0, -places)}.${digits.slice(-places)}`.replace(/0+$/, '').replace(/\.$/, '') : digits;
  };
  expect([low, high]).toEqual([64920n, 64930n]);
  expect(inBand).toHaveLength(22);
  expect(total(inBand)).toBe('2.85284');
  expect(represented).toHaveLength(27);
  expect(total(represented)).toBe('6.17477');
  await expect(tape.getByRole('button', { name: 'Timestamp groups', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const cellTotals = tape.getByLabel('All prints in cell', { exact: true });
  await expect(cellTotals).toBeVisible();
  await expect(cellTotals).toContainText(new RegExp(`\\b${inBand.length}\\b`));
  await expect(cellTotals).toContainText(`${total(inBand)} BTC`);
  const unchangedCellTotals = await cellTotals.innerText();
  const observations = tape.getByRole('region', { name: 'Tape observations', exact: true });
  await expect(observations).toContainText(/27\s*\/\s*29 prints/);
  await expect(observations).toContainText(/6\.17477\s*\/\s*6\.22926 BTC/);
  const minimum = tape.getByRole('textbox', { name: 'Minimum tape size', exact: true });
  const side = tape.getByRole('combobox', { name: 'Tape side', exact: true });
  await minimum.fill('6');
  await expect(groupRows(tape)).toHaveCount(1);
  await expect(observations).toContainText(/21\s*\/\s*29 prints/);
  await expect(observations).toContainText(/6\.16114\s*\/\s*6\.22926 BTC/);
  await expect(cellTotals).toHaveText(unchangedCellTotals, { useInnerText: true });
  await side.selectOption('buy');
  await expect(groupRows(tape)).toHaveCount(0);
  await expect(observations).toContainText(/0\s*\/\s*29 prints/);
  await expect(observations).toContainText(/0\s*\/\s*6\.22926 BTC/);
  await expect(cellTotals).toHaveText(unchangedCellTotals, { useInnerText: true });
  await side.selectOption('all');
  await minimum.fill('');
  await expect(cellTotals).toHaveText(unchangedCellTotals, { useInnerText: true });
  await price(detail, '64922').click();
  const width = lab.getByRole('combobox', { name: 'Flow interval', exact: true });
  for (const seconds of [5, 15, 30, 10]) {
    await width.selectOption(String(seconds));
    const start = Math.floor(tie / (seconds * 1000)) * seconds * 1000;
    await expect(event(lab, start, seconds)).toHaveAttribute('aria-pressed', 'true');
    await expect(price(detail, '64922')).toHaveAttribute('aria-pressed', 'true');
    await expect(detail).toContainText('04:08:40.612');
  }
  await lab.getByRole('button', { name: 'Footprint', exact: true }).click();
  const pinnedCell = footprint.getByRole('button', { name: /64922.*04:08:40\.612/ });
  await expect(pinnedCell).toHaveCount(1);
  await expectContained(page, pinnedCell);
  await expect(footprint).toContainText('64922');
  await expect(footprint).toContainText('04:08:40.612');
  await footprint.getByRole('combobox', { name: 'Footprint price grouping', exact: true }).selectOption('1');
  const otherLabels = await cells.evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')!));
  const otherLabel = otherLabels.find(value => {
    const bounds = value.match(/price \[(\d+), (\d+)\)/);
    return bounds !== null && /; [1-9]\d* observed prints/.test(value)
      && (BigInt(bounds[1]!) > 64922n || BigInt(bounds[2]!) <= 64922n);
  });
  expect(otherLabel).toBeDefined();
  await footprint.getByRole('button', { name: otherLabel!, exact: true }).hover();
  await expect(pinnedCell).toHaveCount(1);
  await expect(footprint).toContainText('04:08:40.612');
  await openTape();
  await expect(price(detail, '64922')).toHaveAttribute('aria-pressed', 'true');
  await expect(price(detail, '64923')).toHaveAttribute('aria-pressed', 'false');
  await tape.getByRole('combobox', { name: 'Tape side', exact: true }).selectOption('sell');
  await tape.getByRole('button', { name: 'Clear tape filters', exact: true }).click();
  await expect(tape.getByRole('button', { name: 'Clear tape price band', exact: true })).toHaveCount(0);
  await expect(price(detail, '64922')).toHaveAttribute('aria-pressed', 'true');
  await expect(clock).toHaveValue(String(initial));
  await expectContained(page, tape.getByRole('textbox', { name: 'Minimum tape size', exact: true }));
  await finish();
});

test('Tab from a held cell opens its actual band in both profile scopes', async ({ display }) => {
  const { page, lab, clock, tape, detail, finish } = await historical(display.page, display.api);
  await event(lab, b).click();
  const footprint = lab.getByRole('region', { name: 'Executed footprint', exact: true });
  for (const scope of ['window', 'selected']) {
    await lab.getByRole('button', { name: 'Footprint', exact: true }).click();
    await footprint.getByRole('combobox', { name: 'Footprint price grouping', exact: true }).selectOption('10');
    await footprint.getByRole('combobox', { name: 'Footprint profile scope', exact: true }).selectOption(scope);
    const cells = footprint.getByRole('button', { name: /^\[04:08:40, 04:08:50\).*; price / });
    const labels = await cells.evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')!));
    const label = labels.find(value => {
      const bounds = value.match(/price \[(\d+), (\d+)\)/);
      return bounds !== null && BigInt(bounds[1]!) <= 64922n && BigInt(bounds[2]!) > 64922n
        && /; [1-9]\d* observed prints/.test(value);
    });
    expect(label).toBeDefined();
    const band = label!.match(/price (\[\d+, \d+\))/)![1]!;
    // A non-final row ensures Tab crosses other profile bands before the action.
    expect(labels.indexOf(label!)).toBeLessThan(labels.length - 1);
    const cell = footprint.getByRole('button', { name: label!, exact: true });
    await cell.focus();
    const held = footprint.getByText(`Held cell · 04:08:40 · ${band}`, { exact: true });
    await expect(held).toBeVisible();
    const openCell = footprint.getByRole('button', { name: 'Open cell tape', exact: true });
    await expect(openCell).toBeEnabled();
    await tabTo(page, openCell, held);
    await expect(openCell).toBeFocused();
    await expect(openCell).toBeEnabled();
    await page.keyboard.press('Enter');
    await expect(tape).toBeVisible();
    await expect(tape).toContainText(`Cell band ${band}`);
    await expect(event(lab, b)).toHaveAttribute('aria-pressed', 'true');
    await expect(detail.getByRole('heading', { level: 3 })).toHaveText('04:08:40.612');
    await expect(clock).toHaveValue(String(initial));
  }
  await finish();
});

test('a selected profile opens its own time cell, not the first trade in the band', async ({ display }) => {
  const { lab, clock, tape, finish } = await historical(display.page, display.api);
  await event(lab, b).click();
  const footprint = lab.getByRole('region', { name: 'Executed footprint', exact: true });
  await footprint.getByRole('combobox', { name: 'Footprint price grouping' }).selectOption('10');
  const scope = footprint.getByRole('combobox', { name: 'Footprint profile scope' });
  const profile = footprint.getByRole('button', { name: /profile; price \[64920, 64930\)/ });
  const open = footprint.getByRole('button', { name: 'Open cell tape' });
  // Earlier 04:07:50 trades in this band total 0.60776 BTC, not B's 2.85284.
  await scope.selectOption('window');
  await profile.click();
  await expect(footprint.getByText('Window profile · [64920, 64930)', { exact: true })).toBeVisible();
  await expect(open).toBeDisabled();
  await scope.selectOption('selected');
  await expect(open).toBeDisabled();
  await expect(profile).toHaveAccessibleName(/Selected interval profile;.*total 2\.85284;.*22 observed prints/);
  await profile.click();
  const values = footprint.locator('.fp-inspector-values');
  await expect(values).toContainText('Held cell · 04:08:40 · [64920, 64930)');
  await expect(values).toContainText('Σ 2.85284');
  await expect(values).toContainText('22 prints');
  await scope.selectOption('window');
  await expect(open).toBeDisabled();
  await scope.selectOption('selected');
  await profile.press('Enter');
  await open.click();
  await expect(event(lab, b)).toHaveAttribute('aria-pressed', 'true');
  await expect(tape).toContainText('All in cell: 22 prints · 2.85284 BTC');
  await expect(clock).toHaveValue(String(initial));
  await finish();
});

test('automatic interval selection after rewind matches opening directly at the admitted prefix', async ({ display }) => {
  const { root, lab, clock, finish } = await historical(display.page, display.api);
  const previous = Date.UTC(2026, 10, 17, 4, 7, 50);
  const cutoff = previous + 5;
  const fallback = Date.UTC(2026, 10, 17, 4, 6);
  const selection = lab.getByLabel('Selected interval; use Left and Right arrows, Home or End', { exact: true });
  const evidence = lab.getByRole('region', { name: 'Selected interval evidence', exact: true });
  const ranking = lab.getByRole('list', { name: 'Ranked intervals', exact: true });
  const highlighted = ranking.getByRole('button', { pressed: true });
  const timeline = lab.getByRole('region', { name: 'Flow timeline', exact: true });
  const readout = timeline.getByRole('group');
  const flow = timeline.getByRole('slider', { name: 'Inspect flow interval', exact: true });

  // Ordinary approved data, with no interval/cell/tape action establishing
  // manual intent. The initial automatic choice depends on later prints.
  await expect(clock).toHaveValue(String(initial));
  await expect(selection).toContainText(interval(previous));
  await expect(evidence.getByRole('heading', { level: 3 })).toHaveText(interval(previous));
  await expect(highlighted).toHaveAccessibleName(`Inspect interval ${interval(previous)}`);
  await expect(highlighted).toContainText('Burst');
  expect(btc.trades.some(print => print[0] >= previous && print[0] <= cutoff)).toBe(false);

  await setClock(root, cutoff);
  const expectPrefix = async () => {
    await expect(clock).toHaveValue(String(cutoff));
    await expect(selection).toContainText(interval(fallback));
    await expect(evidence.getByRole('heading', { level: 3 })).toHaveText(interval(fallback));
    await expect(highlighted).toHaveCount(1);
    await expect(highlighted).toHaveAccessibleName(`Inspect interval ${interval(fallback)}`);
    // The now-empty former winner cannot retain a ranked highlight or an
    // activity badge justified by the amount observed before the rewind.
    await expect(ranking.getByRole('button', { name: /^Inspect interval 04:07:50–/ })).toHaveCount(0);
    await expect(highlighted).not.toContainText(/Burst|Absorption proxy|Exhaustion proxy/);
    await expect(evidence).not.toContainText(/Burst|Absorption proxy|Exhaustion proxy/);
    await expect(readout).not.toContainText(/Burst/);
    await expect(flow).toHaveAttribute('aria-valuetext', new RegExp(interval(fallback)));
  };
  await expectPrefix();
  const rewound = {
    selection: await selection.innerText(),
    evidence: await evidence.innerText(),
    ranking: await ranking.innerText(),
    readout: await readout.innerText(),
    flow: await flow.getAttribute('aria-valuetext'),
  };

  // Unmount Flow Lab, set the same prefix from Market overview, then open
  // directly: compare visible quantities, badges and ranking, not DOM shape.
  await root.getByRole('button', { name: 'Market overview', exact: true }).click();
  await setClock(root, initial);
  await setClock(root, cutoff);
  await root.getByRole('button', { name: 'Flow Lab', exact: true }).click();
  await expectPrefix();
  await expect(selection).toHaveText(rewound.selection, { useInnerText: true });
  await expect(evidence).toHaveText(rewound.evidence, { useInnerText: true });
  await expect(ranking).toHaveText(rewound.ranking, { useInnerText: true });
  await expect(readout).toHaveText(rewound.readout, { useInnerText: true });
  expect(await flow.getAttribute('aria-valuetext')).toBe(rewound.flow);
  await finish();
});

test('a lost held cell cannot substitute a price or revive after a same-interval rewind', async ({ display }) => {
  const { root, lab, clock, finish } = await historical(display.page, display.api);
  // This is an actual new high in the bundled prefix, not an injected trace:
  // 64931 first appears at 04:07:55.888; earlier prints populate this same bin.
  const start = Date.UTC(2026, 10, 17, 4, 7, 50);
  const appeared = start + 5888;
  expect(btc.trades.some(print => print[0] === appeared && print[2] === '64931')).toBe(true);
  expect(btc.trades.some(print => print[0] < appeared && BigInt(print[2]) >= 64931n)).toBe(false);
  expect(btc.trades.some(print => print[0] >= start && print[0] < appeared)).toBe(true);
  const footprint = lab.getByRole('region', { name: 'Executed footprint', exact: true });
  const cellName = /^\[04:07:50, 04:08:00\).*; price \[64931, 64932\)/;
  const openCell = footprint.getByRole('button', { name: 'Open cell tape', exact: true });
  for (const hidden of [false, true]) {
    await setClock(root, appeared);
    await event(lab, start).click();
    await lab.getByRole('button', { name: 'Footprint', exact: true }).click();
    await footprint.getByRole('combobox', { name: 'Footprint price grouping', exact: true }).selectOption('1');
    const cell = footprint.getByRole('button', { name: cellName });
    await expect(cell).toHaveAccessibleName(/; 1 observed prints/);
    await cell.focus();
    await expect(footprint.getByText('Held cell · 04:07:50 · [64931, 64932)', { exact: true })).toBeVisible();
    await expect(openCell).toBeEnabled();
    if (hidden) await lab.getByRole('button', { name: 'Depth map', exact: true }).click();
    await setClock(root, appeared - 1);
    if (hidden) await lab.getByRole('button', { name: 'Footprint', exact: true }).click();
    await expect(event(lab, start)).toHaveAttribute('aria-pressed', 'true');
    await expect(cell).toHaveCount(0);
    await expect(footprint.getByText(/^Held cell ·/)).toHaveCount(0);
    await expect(openCell).toBeDisabled();
    await setClock(root, appeared);
    await expect(event(lab, start)).toHaveAttribute('aria-pressed', 'true');
    await expect(cell).toHaveAccessibleName(/; 1 observed prints/);
    await expect(footprint.getByText(/^Held cell ·/)).toHaveCount(0);
    await expect(openCell).toBeDisabled();
    await expect(clock).toHaveValue(String(appeared));
  }
  await finish();
});

test('a print pinned beyond the first tape page remains shown across grouping changes', async ({ display }) => {
  const { page, lab, clock, tape, detail, openTape, finish } = await historical(display.page, display.api);
  await event(lab, a).click();
  await openTape();
  await tape.getByRole('button', { name: 'Individual prints', exact: true }).click();
  await expect(printRows(tape)).toHaveCount(25);
  await tape.getByRole('button', { name: 'Next tape page', exact: true }).click();
  await expect(printRows(tape)).toHaveCount(7);
  const pinned = tape.getByRole('button', { name: /^Inspect print 04:08:10\.593\b/ });
  await pinned.click();
  await expect(pinned).toHaveAttribute('aria-pressed', 'true');
  await expect(detail.getByRole('heading', { level: 3 })).toHaveText('04:08:10.593');
  await tape.getByRole('button', { name: 'Timestamp groups', exact: true }).click();
  const group = tape.getByRole('button', { name: /^Inspect group 04:08:10\.593\b/ });
  await expect(group).toHaveAttribute('aria-pressed', 'true');
  await expect(detail.getByRole('heading', { level: 3 })).toHaveText('04:08:10.593');
  await tape.getByRole('button', { name: 'Individual prints', exact: true }).click();
  await expect(printRows(tape)).toHaveCount(7);
  await expect(pinned).toHaveAttribute('aria-pressed', 'true');
  await pinned.scrollIntoViewIfNeeded();
  await expectContained(page, pinned);
  await expect(clock).toHaveValue(String(initial));
  await finish();
});

test('a constituent beyond record 25 stays pinned when its exact-price view is reopened', async ({ display }) => {
  const { page, lab, clock, tape, detail, openTape, finish } = await historical(display.page, display.api);
  const start = Date.UTC(2026, 10, 17, 4, 6);
  const time = start + 4616;
  const prints = btc.trades.filter(print => print[0] === time);
  expect(prints).toHaveLength(44);
  await event(lab, start).click();
  await openTape();
  await tape.getByRole('button', { name: /^Inspect group 04:06:04\.616\b/ }).click();
  await detail.getByRole('button', { name: 'All group prints', exact: true }).click();
  await expect(detail.getByRole('button', { name: /^Select constituent / })).toHaveCount(25);
  await detail.getByRole('button', { name: 'Next constituent page', exact: true }).click();
  await expect(detail.getByRole('button', { name: /^Select constituent / })).toHaveCount(19);
  const last = constituent(detail, 44);
  await expect(last).toContainText(prints[43]![2]);
  await expect(last).toContainText(prints[43]![3]);
  await last.click();
  await expect(last).toHaveAttribute('aria-pressed', 'true');
  await detail.getByRole('button', { name: 'Exact prices', exact: true }).click();
  await expect(price(detail, prints[43]![2])).toHaveAttribute('aria-pressed', 'true');
  await detail.getByRole('button', { name: 'All group prints', exact: true }).click();
  await expect(last).toHaveAttribute('aria-pressed', 'true');
  await last.scrollIntoViewIfNeeded();
  await expectContained(page, last);
  await expectContained(page, detail.getByRole('heading', { level: 3, name: '04:06:04.616', exact: true }));
  await expect(clock).toHaveValue(String(initial));
  await finish();
});

test('Freeze retains Follow newest at 04:08:49.999 rather than the largest group', async ({ display }) => {
  const { root, lab, clock, tape, detail, openTape, finish } = await historical(display.page, display.api);
  const cutoff = b + 9999;
  await setClock(root, cutoff);
  await event(lab, b).click();
  await openTape();
  const heading = detail.getByRole('heading', { level: 3 });
  await expect(heading).toHaveText('04:08:40.612');
  const follow = tape.getByRole('button', { name: 'Follow tape', exact: true });
  await follow.click();
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  await expect(heading).toHaveText('04:08:48.052');
  const freeze = tape.getByRole('button', { name: 'Freeze replay', exact: true });
  await follow.press('Tab');
  await expect(freeze).toBeFocused();
  await freeze.press('Enter');
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await expect(heading).toHaveText('04:08:48.052');
  await expect(heading).not.toHaveText('04:08:40.612');
  await expect(clock).toHaveValue(String(cutoff));
  await expect(root.getByRole('button', { name: 'Play historical study', exact: true })).toBeVisible();
  await detail.getByRole('button', { name: 'All group prints', exact: true }).click();
  await expect(constituent(detail, 1)).toHaveAccessibleName(/price 64923.*size 0\.00025/);
  await finish();
});

test('keyboard entry into Follow evidence locks its timestamp before later playback', async ({ display }) => {
  const { page, root, lab, clock, tape, detail, openTape, finish } = await historical(display.page, display.api);
  await setClock(root, b + 9999);
  await event(lab, b).click();
  await openTape();
  // Choose the constituent view before Follow; then only Tab enters the detail.
  await detail.getByRole('button', { name: 'All group prints', exact: true }).click();
  const follow = tape.getByRole('button', { name: 'Follow tape', exact: true });
  await follow.click();
  const heading = detail.getByRole('heading', { level: 3 });
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  await expect(heading).toHaveText('04:08:48.052');
  const first = constituent(detail, 1);
  await tabTo(page, first);
  await expect(first).toBeFocused();
  await expect(first).toHaveAttribute('aria-pressed', 'false');
  await expect(first).toHaveAccessibleName(/price 64923.*size 0\.00025/);
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await expect(heading).toHaveText('04:08:48.052');

  // Locking is established while paused, so setup speed cannot select a later
  // ticket. Real playback then admits a distinct successor while #1 has focus.
  await root.getByRole('combobox', { name: 'Historical speed', exact: true }).selectOption('1');
  await root.getByRole('button', { name: 'Play historical study', exact: true }).click();
  await first.focus();
  const focusedAt = Number(await clock.inputValue());
  await expect.poll(async () => Number(await clock.inputValue())).toBeGreaterThan(Math.max(focusedAt, b + 10_059) + 1000);
  await expect(first).toBeFocused();
  await expect(heading).toHaveText('04:08:48.052');
  await expect(first).toHaveAccessibleName(/price 64923.*size 0\.00025/);
  await page.keyboard.press('Enter');
  await expect(first).toHaveAttribute('aria-pressed', 'true');
  await expect(heading).toHaveText('04:08:48.052');
  await expect(detail).toContainText('Pinned record #1');
  await root.getByRole('button', { name: 'Pause historical study', exact: true }).click();
  await finish();
});

test('rewind invalidates a tied pin even behind Footprint, and market changes cannot restore it', async ({ display }) => {
  const { root, lab, tape, detail, openTape, finish } = await historical(display.page, display.api);
  for (const hidden of [false, true]) {
    await setClock(root, initial);
    await event(lab, b).click();
    await openTape();
    await price(detail, '64922').click();
    await expect(price(detail, '64922')).toHaveAttribute('aria-pressed', 'true');
    if (hidden) await lab.getByRole('button', { name: 'Footprint', exact: true }).click();
    await setClock(root, tie - 1);
    const retained = lab.getByRole('region', { name: 'Execution tape', exact: true, includeHidden: true });
    await expect(retained.getByRole('button', { name: /^Inspect group 04:08:40\.612\b/, includeHidden: true })).toHaveCount(0);
    await expect(retained.getByRole('button', { name: /^(Pin price|Select constituent) /, pressed: true, includeHidden: true })).toHaveCount(0);
    await expect(retained.getByRole('region', { name: 'Timestamp evidence', exact: true, includeHidden: true })
      .filter({ hasText: '04:08:40.612' })).toHaveCount(0);
    if (hidden) await openTape();
    await setClock(root, initial);
    await event(lab, b).click();
    await expect(price(detail, '64922')).toHaveAttribute('aria-pressed', 'false');
  }
  await price(detail, '64922').click();
  await tape.getByRole('textbox', { name: 'Minimum tape size', exact: true }).fill('6');
  await tape.getByRole('combobox', { name: 'Tape side', exact: true }).selectOption('sell');
  for (const symbol of ['ETH', 'BTC']) {
    await root.getByRole('button', { name: `Select ${symbol} perpetual`, exact: true }).click();
    await openTape();
    await expect(tape.getByRole('textbox', { name: 'Minimum tape size', exact: true })).toHaveValue('');
    await expect(tape.getByRole('combobox', { name: 'Tape side', exact: true })).toHaveValue('all');
    await expect(detail.getByRole('button', { name: /^(Pin price|Select constituent) /, pressed: true })).toHaveCount(0);
    await expect(tape.getByRole('button', { name: 'Follow tape', exact: true })).toHaveAttribute('aria-pressed', 'false');
    if (symbol === 'ETH') await expect(price(detail, '64922')).toHaveCount(0);
  }
  await finish();
});

test('Jump seeks the exact group and Freeze stops real playback while following the admitted tape', async ({ display }) => {
  const { root, lab, clock, tape, detail, openTape, finish } = await historical(display.page, display.api);
  await event(lab, b).click();
  await openTape();
  await detail.getByRole('button', { name: 'Jump to group', exact: true }).click();
  await expect(clock).toHaveValue(String(tie));
  await expect(root.getByTestId('study-playhead')).toHaveAttribute('datetime', new Date(tie).toISOString());
  await expect(root.getByRole('button', { name: 'Play historical study', exact: true })).toBeVisible();
  await detail.getByRole('button', { name: 'All group prints', exact: true }).click();
  await expect(detail.getByRole('button', { name: /^Select constituent / })).toHaveCount(21);
  // Equal-time records are admitted together; no later group is available.
  await expect(groupRows(tape)).toHaveCount(1);
  await expect(groupRows(tape)).toHaveAccessibleName(/^Inspect group 04:08:40\.612\b/);
  await root.getByRole('button', { name: 'Play historical study', exact: true }).click();
  const follow = tape.getByRole('button', { name: 'Follow tape', exact: true });
  await follow.click();
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => Number(await clock.inputValue())).toBeGreaterThan(tie + 3500);
  const groupTime = detail.getByRole('heading', { level: 3 });
  await expect(groupTime).not.toHaveText('04:08:40.612');
  await expect.poll(async () => {
    const cursor = Number(await clock.inputValue());
    let index = btc.trades.length - 1;
    while (btc.trades[index]![0] > cursor) index--;
    return await groupTime.textContent() === stamp(btc.trades[index]![0]);
  }).toBe(true);
  await tape.getByRole('button', { name: 'Freeze replay', exact: true }).click();
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await expect(root.getByRole('button', { name: 'Play historical study', exact: true })).toBeVisible();
  await expect(root.getByRole('button', { name: 'Pause historical study', exact: true })).toHaveCount(0);
  const frozen = Number(await clock.inputValue());
  expect(frozen).toBeGreaterThan(tie);
  await expect(root.getByTestId('study-playhead')).toHaveAttribute('datetime', new Date(frozen).toISOString());
  let index = btc.trades.length - 1;
  while (btc.trades[index]![0] > frozen) index--;
  // Read the settled cutoff, not a pre-click heading that can race a replay
  // frame. The frozen detail must still be its newest admitted timestamp.
  await expect(groupTime).toHaveText(stamp(btc.trades[index]![0]));
  await expect(event(lab, Math.floor(btc.trades[index]![0] / 10_000) * 10_000)).toHaveAttribute('aria-pressed', 'true');
  await tape.getByRole('combobox', { name: 'Tape side', exact: true }).selectOption('sell');
  await tape.getByRole('button', { name: 'Clear tape filters', exact: true }).click();
  await expect(clock).toHaveValue(String(frozen));
  await root.getByRole('button', { name: 'Play historical study', exact: true }).click();
  await expect.poll(async () => Number(await clock.inputValue())).toBeGreaterThan(frozen);
  await root.getByRole('button', { name: 'Pause historical study', exact: true }).click();
  await finish();
});
