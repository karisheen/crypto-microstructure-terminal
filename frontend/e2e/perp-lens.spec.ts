import { expect } from '@playwright/test';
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
  await expect(lens.getByRole('button', { name: 'Close Perp lens', exact: true })).toBeFocused();
  await page.keyboard.press('/');
  await expect(directory).not.toBeVisible();
  await expect(lens.getByRole('button', { name: 'Close Perp lens', exact: true })).toBeFocused();
  const method = lens.locator('.perp-lens-method > summary');
  await method.click();
  await expect(lens.getByText('Rate interval is not supplied by this lane.', { exact: false })).toBeVisible();
  await method.click();
  await expect(lens.locator('[data-perp-field="funding"]')).not.toHaveText('—');
  await expect(lens.locator('[data-perp-pin-time]')).toHaveCount(0);
  const sample = await lens.evaluate(node => Object.fromEntries(Array.from(node.querySelectorAll('[data-perp-field]'), cell =>
    [cell.getAttribute('data-perp-field')!, (cell.querySelector('[data-perp-exact]')?.textContent
      ?? cell.querySelector('[data-perp-rounded]')?.textContent ?? cell.textContent)!.trim()])));
  premiumEquals(sample['oracle-premium']!, sample.mark!, sample.oracle!);
  if (sample.index !== undefined) premiumEquals(sample['index-premium']!, sample.mark!, sample.index);
  if (sample.funding === '—') expect(sample['funding-bp']).toBe('—');
  else {
    const [funding, fundingD] = fraction(sample.funding!), [bp, bpD] = fraction(sample['funding-bp']!);
    expect(bp * fundingD).toBe(funding * 10000n * bpD);
  }

  const premium = lens.locator('[data-perp-field="oracle-premium"]');
  await expect(premium.locator('[data-perp-rounded]')).toHaveText(/^(?:≈ )?[+-]?(?:<)?\d+\.\d{2} bp$/);
  await premium.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(premium.locator('[data-perp-exact]')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(premium.locator('[data-perp-exact]')).not.toBeVisible();

  await lens.getByRole('button', { name: 'Pin current observation', exact: true }).click();
  await expect(lens.locator('[data-perp-pin-time]')).toBeVisible();
  await expect(lens.locator('[data-perp-elapsed]')).toBeVisible();
  const comparison = await lens.evaluate(node => ({
    pin: node.querySelector('[data-perp-pin-time]')!.textContent!,
    current: node.querySelector('section[aria-label="Current context clocks"] dd')!.textContent!,
    elapsed: node.querySelector('[data-perp-elapsed]')!.textContent!.split(' s ')[0]!,
    oi: node.querySelector('[data-perp-field="open-interest"]')!.textContent!,
    oldOi: node.querySelector('[data-perp-field="open-interest"]')!.nextElementSibling!.textContent!,
    delta: node.querySelector('[data-perp-delta="open-interest"]')!.textContent!,
  }));
  expect(BigInt(comparison.current)).toBeGreaterThan(BigInt(comparison.pin));
  const [elapsed, elapsedD] = fraction(comparison.elapsed);
  expect(elapsed * 1000000000n).toBe((BigInt(comparison.current) - BigInt(comparison.pin)) * elapsedD);
  if (comparison.oi === '—' || comparison.oldOi === '—') expect(comparison.delta).toBe('—');
  else {
    const [oi, oiD] = fraction(comparison.oi), [old, oldD] = fraction(comparison.oldOi), [delta, deltaD] = fraction(comparison.delta);
    expect(delta * oiD * oldD).toBe((oi * oldD - old * oiD) * deltaD);
  }
  const bpChange = lens.locator('[data-perp-delta="oracle-premium"]');
  await expect(bpChange.locator('[data-perp-rounded]')).toHaveText(/^(?:≈ )?[+-]?(?:<)?\d+\.\d{2} bp$/);
  await bpChange.locator('summary').click();
  await expect(bpChange.locator('[data-perp-exact]')).toBeVisible();
  // Inline inspection stays selected across real observations and focus departure.
  const currentClock = lens.locator('section[aria-label="Current context clocks"] dd').first();
  const inspectedTime = await currentClock.textContent();
  await lens.getByRole('heading', { name: 'Observation change', exact: true }).click();
  await expect(currentClock).not.toHaveText(inspectedTime!);
  await expect(bpChange.locator('details')).toHaveAttribute('open', '');
  await expect(bpChange.locator('[data-perp-exact]')).toBeVisible();
  // Read a single rendered observation so advancing context cannot mix samples.
  const premiumChange = await lens.evaluate(node => {
    const row = node.querySelector('[data-perp-field="oracle-premium"]')!;
    return {
      current: row.querySelector('[data-perp-exact]')!.textContent!,
      pinned: row.nextElementSibling!.querySelector('[data-perp-exact]')!.textContent!,
      delta: node.querySelector('[data-perp-delta="oracle-premium"] [data-perp-exact]')!.textContent!,
    };
  });
  const [currentBp, currentD] = fraction(premiumChange.current);
  const [pinnedBp, pinnedD] = fraction(premiumChange.pinned);
  const [deltaBp, deltaD] = fraction(premiumChange.delta);
  expect(deltaBp * currentD * pinnedD).toBe((currentBp * pinnedD - pinnedBp * currentD) * deltaD);
  // Replacing the pin briefly removes comparison eligibility, not the selected disclosure.
  const oldPinTime = await lens.locator('[data-perp-pin-time]').textContent();
  await lens.getByRole('button', { name: 'Replace pin with current', exact: true }).click();
  await expect(lens.locator('[data-perp-pin-time]')).not.toHaveText(oldPinTime!);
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
  await lens.getByRole('button', { name: 'Pin current observation', exact: true }).click();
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
