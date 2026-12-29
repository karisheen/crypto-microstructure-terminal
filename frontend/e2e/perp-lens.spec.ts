import { expect, type Locator } from '@playwright/test';
import { test } from './display-fixture';

const perpetual = 'hyperliquid:info:perpetual:HYPE';

function fraction(value: string): [bigint, bigint] {
  if (value.includes('/')) {
    const [n, d] = value.split('/');
    return [BigInt(n!), BigInt(d!)];
  }
  const [whole, decimals = ''] = value.split('.');
  return [BigInt(`${whole}${decimals}`), 10n ** BigInt(decimals.length)];
}

function premiumEquals(displayed: string, mark: string, reference: string) {
  if (mark === '—' || reference === '—' || fraction(mark)[0] <= 0n || fraction(reference)[0] <= 0n) {
    expect(displayed).toBe('—');
    return;
  }
  const [m, md] = fraction(mark), [r, rd] = fraction(reference), [p, pd] = fraction(displayed);
  expect(p * md * r).toBe((m * rd - r * md) * 10000n * pd);
}

interface Observation {
  qualified: boolean;
  current: Record<string, string>;
  pinned: Record<string, string>;
  delta: Record<string, string>;
  mono: string;
  pinMono: string;
  scope: string | null | undefined;
  pinScope: string | null | undefined;
  clock: string | null | undefined;
  pinClock: string | null | undefined;
  elapsed: string | undefined;
}

async function readObservation(lens: Locator): Promise<Observation> {
  return lens.evaluate(node => {
    const text = (cell: Element | null | undefined) => (cell?.querySelector('[data-perp-exact]')?.textContent
      ?? cell?.querySelector('[data-perp-rounded]')?.textContent ?? cell?.textContent ?? '').trim();
    const fields = Array.from(node.querySelectorAll('[data-perp-field]'));
    const pin = node.querySelector('.perp-lens-pin-clocks');
    const clocks = node.querySelector('section[aria-label="Current context clocks"]');
    return {
      qualified: node.querySelector('[role="status"]')?.getAttribute('data-state') === 'current',
      current: Object.fromEntries(fields.map(cell => [cell.getAttribute('data-perp-field')!, text(cell)])),
      pinned: Object.fromEntries(fields.map(cell => [cell.getAttribute('data-perp-field')!, pin ? text(cell.nextElementSibling) : ''])),
      delta: Object.fromEntries(Array.from(node.querySelectorAll('[data-perp-delta]'), cell =>
        [cell.getAttribute('data-perp-delta')!, text(cell)])),
      mono: text(node.querySelector('[data-perp-current-mono]')),
      pinMono: text(node.querySelector('[data-perp-pin-mono]')),
      scope: clocks?.getAttribute('data-perp-scope'),
      pinScope: pin?.getAttribute('data-perp-scope'),
      clock: clocks?.getAttribute('data-perp-clock-id'),
      pinClock: pin?.getAttribute('data-perp-clock-id'),
      elapsed: node.querySelector('[data-perp-elapsed]')?.textContent?.split(' s ')[0],
    };
  });
}

async function observe(lens: Locator, ready: (sample: Observation) => boolean) {
  let matched: Observation | undefined;
  // Read-only polling catches the real half-second partial observation without
  // combining a readiness check with values read from a later render.
  await expect.poll(async () => {
    const sample = await readObservation(lens);
    if (!ready(sample)) return false;
    matched = sample;
    return true;
  }, { intervals: [50] }).toBe(true);
  return matched!;
}

function complete(values: Record<string, string>) {
  return ['mark', 'oracle', 'funding', 'open-interest'].every(field => !!values[field] && values[field] !== '—')
    && fraction(values.mark!)[0] > 0n && fraction(values.oracle!)[0] > 0n;
}

function current(sample: Observation) {
  return sample.qualified && !!sample.scope && !!sample.clock && /^\d+$/.test(sample.mono);
}

function partial(sample: Observation) {
  return current(sample) && !!sample.current.mark && sample.current.mark !== '—'
    && fraction(sample.current.mark)[0] > 0n
    && ['oracle', 'funding', 'open-interest'].every(field => sample.current[field] === '—');
}

function advancing(sample: Observation) {
  return current(sample) && /^\d+$/.test(sample.pinMono) && BigInt(sample.mono) > BigInt(sample.pinMono);
}

test('same synthetic Hyperliquid primary opens a request-free native lens with explicit local comparison and keyboard close', async ({ display }) => {
  const { page } = display;
  await page.getByRole('button', { name: 'Open market monitor', exact: true }).focus();
  await page.keyboard.press('/');
  const directory = page.getByRole('dialog', { name: 'Market directory', exact: true });
  await directory.getByLabel('Search instruments', { exact: true }).fill(perpetual);
  await directory.locator(`tr[data-market-row="${perpetual}"]`).getByRole('button', { name: `Open ${perpetual}`, exact: true }).click();
  await expect(directory).not.toBeVisible();
  await expect(page.locator('header.market-context')).toHaveAttribute('data-primary-instrument', perpetual);
  const trigger = page.getByRole('button', { name: 'Perp lens', exact: true });
  await expect(trigger).toBeDisabled();
  // An explicit existing watch supplies context; the lens itself never creates a watch.
  await page.locator('.hero-primary-actions').getByRole('button', { name: 'Monitor', exact: true }).click();
  await expect(trigger).toBeEnabled();
  const acquired: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && /\/api\/v1\/(?:subscriptions|comparisons|display\/(?:watch|funding)|context|positioning)(?:\/|$)/.test(path)) acquired.push(path);
  });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const lens = page.getByRole('dialog', { name: 'Perp lens', exact: true });
  await expect(lens).toBeVisible();
  await expect(lens.getByText('Hyperliquid · default perpetual · synthetic display', { exact: true })).toBeVisible();
  await expect(lens.getByText('Quotes: USDC · Settlement: USDC · no currency conversion', { exact: true })).toBeVisible();
  await expect(lens.getByText('Funding: raw-rate interval unknown; payment every 1h (documented). No annualization or realized cashflow.', { exact: true })).toBeVisible();
  await expect(page.locator('.hero-context-price').filter({ hasText: 'Funding rate (native)' }).locator('small')).toHaveText('Raw fraction · interval unknown');
  await expect(page.locator('.hero-context-price').filter({ hasText: 'Day volume (native notional)' }).locator('small')).toHaveText('24h · USDC quote units');
  await expect(lens.getByRole('button', { name: 'Close Perp lens', exact: true })).toBeFocused();
  await page.keyboard.press('/');
  await expect(directory).not.toBeVisible();
  await expect(lens.getByRole('button', { name: 'Close Perp lens', exact: true })).toBeFocused();
  const method = lens.locator('.perp-lens-method > summary');
  await expect(lens.locator('[data-perp-monitor-id]')).not.toBeVisible();
  await method.click();
  await expect(lens.getByText('Rate interval is not supplied by this lane.', { exact: false })).toBeVisible();
  await expect(lens.locator('[data-perp-monitor-id]')).toBeVisible();
  await expect(lens.locator('[data-perp-monitor-id]')).not.toHaveText('Not supplied');
  await method.click();
  await expect(lens.locator('[data-perp-pin-time]')).toHaveCount(0);
  const missing = await observe(lens, partial);
  premiumEquals(missing.current['oracle-premium']!, missing.current.mark!, missing.current.oracle!);
  expect(missing.current['funding-bp']).toBe('—');
  const supplied = await observe(lens, sample => current(sample) && complete(sample.current)
    && BigInt(sample.mono) > BigInt(missing.mono));
  const sample = supplied.current;
  premiumEquals(sample['oracle-premium']!, sample.mark!, sample.oracle!);
  if (sample.index !== undefined) premiumEquals(sample['index-premium']!, sample.mark!, sample.index);
  const [funding, fundingD] = fraction(sample.funding!), [bp, bpD] = fraction(sample['funding-bp']!);
  expect(bp * fundingD).toBe(funding * 10000n * bpD);

  // Keep real actions scoped to supplied inputs as well: readiness from an
  // earlier render must not allow a partial observation to become the pin.
  const qualifiedLens = lens
    .filter({ has: page.locator('[role="status"][data-state="current"]') })
    .filter({ has: page.locator('[data-perp-field="mark"]').filter({ hasText: /^\d+(?:\.\d+)?$/ }) })
    .filter({ has: page.locator('[data-perp-field="oracle"]').filter({ hasText: /^\d+(?:\.\d+)?$/ }) })
    .filter({ has: page.locator('[data-perp-field="funding"]').filter({ hasText: /^[+-]?\d+(?:\.\d+)?$/ }) })
    .filter({ has: page.locator('[data-perp-field="open-interest"]').filter({ hasText: /^\d+(?:\.\d+)?$/ }) });
  const premium = lens.locator('[data-perp-field="oracle-premium"]');
  await expect(premium.locator('[data-perp-rounded]')).toHaveText(/^(?:≈ )?[+-]?(?:<)?\d+\.\d{2} bp$/);
  await qualifiedLens.locator('[data-perp-field="oracle-premium"] summary').focus();
  await page.keyboard.press('Enter');
  await expect(premium.locator('[data-perp-exact]')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(premium.locator('[data-perp-exact]')).not.toBeVisible();

  const beforePin = await observe(lens, partial);
  await qualifiedLens.getByRole('button', { name: 'Pin current observation', exact: true }).click();
  await expect(lens.locator('[data-perp-pin-time]')).toBeVisible();
  const pinned = await readObservation(lens);
  expect(complete(pinned.pinned)).toBe(true);
  expect(BigInt(pinned.pinMono)).toBeGreaterThan(BigInt(beforePin.mono));

  // The next real partial context must replace, not carry forward, these
  // fields even though the historical pin contains all three.
  const unavailable = await observe(lens, sample => partial(sample) && advancing(sample));
  expect(unavailable.pinMono).toBe(pinned.pinMono);
  expect(complete(unavailable.pinned)).toBe(true);
  expect(unavailable.current['oracle-premium']).toBe('—');
  expect(unavailable.current['funding-bp']).toBe('—');
  for (const field of ['open-interest', 'oracle-premium', 'funding-bp']) {
    expect(unavailable.delta[field]).toBe('—');
  }

  const comparison = await observe(lens, sample => advancing(sample) && complete(sample.current) && complete(sample.pinned)
    && BigInt(sample.mono) > BigInt(unavailable.mono));
  await expect(lens.locator('[data-perp-elapsed]')).toBeVisible();
  expect(comparison.scope).toBeTruthy();
  expect(comparison.pinScope).toBe(comparison.scope);
  expect(comparison.clock).toBeTruthy();
  expect(comparison.pinClock).toBe(comparison.clock);
  expect(BigInt(comparison.mono)).toBeGreaterThan(BigInt(comparison.pinMono));
  expect(comparison.elapsed).toBeTruthy();
  const [elapsed, elapsedD] = fraction(comparison.elapsed!);
  expect(elapsed * 1000000000n).toBe((BigInt(comparison.mono) - BigInt(comparison.pinMono)) * elapsedD);
  const [currentOi, currentOiD] = fraction(comparison.current['open-interest']!);
  const [pinnedOi, pinnedOiD] = fraction(comparison.pinned['open-interest']!);
  const [deltaOi, deltaOiD] = fraction(comparison.delta['open-interest']!);
  expect(deltaOi * currentOiD * pinnedOiD).toBe((currentOi * pinnedOiD - pinnedOi * currentOiD) * deltaOiD);
  const bpChange = lens.locator('[data-perp-delta="oracle-premium"]');
  await expect(bpChange.locator('[data-perp-rounded]')).toHaveText(/^(?:≈ )?[+-]?(?:<)?\d+\.\d{2} bp$/);
  await bpChange.locator('summary').click();
  await expect(bpChange.locator('[data-perp-exact]')).toBeVisible();
  // Inline inspection stays selected across real observations and focus departure.
  const inspectedTime = await lens.locator('[data-perp-current-mono]').textContent();
  await lens.getByRole('heading', { name: 'Observation change', exact: true }).click();
  const premiumChange = await observe(lens, sample => advancing(sample) && complete(sample.current) && complete(sample.pinned)
    && BigInt(sample.mono) > BigInt(inspectedTime!));
  await expect(bpChange.locator('details')).toHaveAttribute('open', '');
  await expect(bpChange.locator('[data-perp-exact]')).toBeVisible();
  const [currentBp, currentBpD] = fraction(premiumChange.current['oracle-premium']!);
  const [pinnedBp, pinnedBpD] = fraction(premiumChange.pinned['oracle-premium']!);
  const [deltaBp, deltaBpD] = fraction(premiumChange.delta['oracle-premium']!);
  expect(deltaBp * currentBpD * pinnedBpD).toBe((currentBp * pinnedBpD - pinnedBp * currentBpD) * deltaBpD);
  // Replacing the pin briefly removes comparison eligibility, not the selected disclosure.
  const beforeReplace = await observe(lens, partial);
  await qualifiedLens.getByRole('button', { name: 'Replace pin with current', exact: true }).click();
  await expect(lens.locator('[data-perp-pin-mono]')).not.toHaveText(beforeReplace.pinMono);
  const replacement = await readObservation(lens);
  expect(complete(replacement.pinned)).toBe(true);
  expect(BigInt(replacement.pinMono)).toBeGreaterThan(BigInt(beforeReplace.mono));
  await observe(lens, sample => advancing(sample) && complete(sample.current) && complete(sample.pinned));
  await expect(lens.locator('[data-perp-elapsed]')).toBeVisible();
  await expect(bpChange.locator('details')).toHaveAttribute('open', '');
  await expect(bpChange.locator('[data-perp-exact]')).toBeVisible();
  for (const viewport of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport);
    const layout = await lens.evaluate(node => ({
      width: node.scrollWidth, clientWidth: node.clientWidth,
      height: node.scrollHeight, clientHeight: node.clientHeight,
      documentWidth: document.documentElement.scrollWidth,
    }));
    expect(layout.width).toBeLessThanOrEqual(layout.clientWidth);
    expect(layout.height).toBeLessThanOrEqual(layout.clientHeight);
    expect(layout.documentWidth).toBeLessThanOrEqual(viewport.width);
    await expect(lens.getByRole('button', { name: 'Close Perp lens', exact: true })).toBeVisible();
  }
  await lens.getByRole('button', { name: 'Reset pin', exact: true }).click();
  await expect(lens.locator('[data-perp-pin-time]')).toHaveCount(0);
  const beforeClose = await observe(lens, partial);
  await qualifiedLens.getByRole('button', { name: 'Pin current observation', exact: true }).click();
  await expect(lens.locator('[data-perp-pin-time]')).toBeVisible();
  const closingPin = await readObservation(lens);
  expect(complete(closingPin.pinned)).toBe(true);
  expect(BigInt(closingPin.pinMono)).toBeGreaterThan(BigInt(beforeClose.mono));
  await page.keyboard.press('Escape');
  await expect(lens).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(lens).toBeVisible();
  await expect(lens.locator('[data-perp-pin-time]')).toHaveCount(0);
  await lens.getByRole('button', { name: 'Close Perp lens', exact: true }).click();
  await expect(lens).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await expect(directory).not.toBeVisible();
  await page.keyboard.press('Enter');
  await expect(lens).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const bounds = await lens.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await expect(lens.getByRole('button', { name: 'Close Perp lens', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  expect(acquired).toEqual([]);
  await expect(page.locator('header.market-context')).toHaveAttribute('data-primary-instrument', perpetual);
});
