import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { changedQuoteContext, freshLane, matchesQuoteContext, observeQuoteContext, quoteContextFrame,
  sampleQuoteContext } from './measure_display.mjs';

// Use the frontend's installed runtime and Chromium; no backend or endpoints.
const requireFrontend = createRequire(new URL('../frontend/package.json', import.meta.url));
const scope = { id: 'synthetic:perpetual:TEST', session: 'a11ce', generation: '7', metadataVersion: '1' };
const explanation = '<small>Native base quantity; not quote notional</small>';
const first = { id: scope.id, session: scope.session, generation: scope.generation, epoch: '3', received: '1000',
  values: { mark: '20.4', oracle: '20.3', open_interest: '123.45' } };

function frame({ session = scope.session, generation = scope.generation, id = scope.id, metadataVersion = '1',
  epoch = 3, state = 'current', age = '0', stale = '5000000000', received = '1000', openInterest = '123.45' } = {}) {
  return { session_id: session, generation, monitor: { stale_ns: stale, rows: [{
    instrument_id: id, metadata_version: metadataVersion, epoch, state,
    context: { channel: 'activeAssetCtx', age_ns: age, received_wall_ns: received,
      mark: '20.4', oracle: '20.3', open_interest: openInterest },
  }] } };
}

function markup({ session = scope.session, generation = scope.generation, epoch = '3', state = 'current',
  id = scope.id, mid = '20.5', mark = '20.4', oracle = '20.3', openInterest = `123.45${explanation}`,
  received = '1000', directoryStyle = '', rowStyle = '', inspectionStyle = '' } = {}) {
  return `<!doctype html><html><head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    </head><body><section class="live-directory" data-session-id="${session}" data-generation="${generation}" style="${directoryStyle}">
    <table><tbody><tr data-market-row="${id}" data-quote-state="${state}" data-quote-epoch="${epoch}" style="${rowStyle}">
    <td data-field="mid"><strong>${mid}</strong></td></tr></tbody></table>
    <section data-market-inspection="${id}" style="${inspectionStyle}"><dl>
    <dt>Mark</dt><dd data-field="mark">${mark}</dd>
    <dt>Oracle</dt><dd data-field="oracle">${oracle}</dd>
    <dt>Open interest</dt><dd data-field="open_interest">${openInterest}</dd>
    <dt>Reference received UTC</dt><dd>Authored receipt<small>${received} ns</small></dd>
    </dl></section></section></body></html>`;
}

test('a symlinked CLI entry runs argument validation without starting services', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'display-entry-'));
  try {
    const entry = join(directory, 'measure.mjs');
    await symlink(fileURLToPath(new URL('./measure_display.mjs', import.meta.url)), entry);
    await assert.rejects(promisify(execFile)(process.execPath, [entry, '--invalid-option'], { timeout: 5000 }),
      error => error.code === 1 && error.stdout === ''
        && error.stderr.trim() === 'Only --output /absolute/new-private-dir and optional --baseline are accepted');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// quote_monitor.py serializes age_ns and stale_ns as decimal strings. Preserve
// those exactly, plus safe integer numbers and bigint inputs already supported.
test('fresh lanes preserve integer nanoseconds and reject the stale boundary', () => {
  for (const age of ['0', 0, 0n, '000']) {
    for (const stale of ['1', 1, 1n, '001']) assert.equal(freshLane({ age_ns: age }, stale), true);
  }
  for (const [age, stale] of [
    ['4999999999', '5000000000'],
    [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER],
    ['9007199254740992', '9007199254740993'],
    ['99999999999999999999999999999999999999999999999999',
      '100000000000000000000000000000000000000000000000000'],
    [9007199254740992n, '9007199254740993'],
    ['9007199254740992', 9007199254740993n],
  ]) {
    assert.equal(freshLane({ age_ns: age }, stale), true);
    assert.equal(freshLane({ age_ns: stale }, stale), false);
    assert.equal(freshLane({ age_ns: stale }, age), false);
  }
  for (const zero of ['0', 0, 0n]) assert.equal(freshLane({ age_ns: 0 }, zero), false);
});

test('invalid nanoseconds never coerce to fresh ages or thresholds', () => {
  const invalid = [undefined, null, '', ' ', '\t', '\n', '1\n', '\n1', ' 1', '1 ', true, false,
    -1, -0, -1n, '-1', '-0', '+1', 0.5, '0.5', '1.0', '1e3', '0x10', '0b10', '1_000',
    'NaN', 'Infinity', NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, '１２',
    {}, [], ['1'], { valueOf: () => 1 }, new Number(1), new String('1'), Symbol('1')];
  for (const value of invalid) {
    assert.equal(freshLane({ age_ns: value }, '999999999999999999999999999999999999'), false);
    assert.equal(freshLane({ age_ns: '0' }, value), false);
  }
  for (const lane of [undefined, null, {}]) assert.equal(freshLane(lane, '1'), false);
});

test('frame changes compare exact decimal values instead of spelling or binary64', () => {
  const original = quoteContextFrame(frame(), scope, 100);
  for (const openInterest of ['123.450', '000123.45000']) {
    const equivalent = quoteContextFrame(frame({ openInterest, received: '1001' }), scope, 101);
    assert.equal(changedQuoteContext(original, equivalent), false);
  }
  for (const [before, after] of [
    ['9007199254740992', '9007199254740993'],
    ['123.45000000000000000001', '123.45000000000000000002'],
  ]) {
    assert.equal(changedQuoteContext(
      quoteContextFrame(frame({ openInterest: before }), scope, 100),
      quoteContextFrame(frame({ openInterest: after, received: '1001' }), scope, 101)), true);
  }
});

test('fresh DOM correlation requires the exact owner, epoch, values and context receipt', () => {
  const dom = { ...first, observed: 101 };
  const current = quoteContextFrame(frame(), scope, 100);
  assert.equal(matchesQuoteContext(dom, current), true);
  assert.equal(matchesQuoteContext(dom, quoteContextFrame(frame({ openInterest: '000123.45000' }), scope, 100)), true);
  assert.equal(matchesQuoteContext(dom, quoteContextFrame(frame(), scope, 102)), true);
  for (const variant of [
    { session: 'b0b' }, { generation: '8' }, { id: 'synthetic:perpetual:OTHER' }, { metadataVersion: '2' },
    { state: 'stale' }, { state: 'recovering' }, { age: '5000000000' }, { age: '-1' }, { stale: '0' },
  ]) {
    assert.equal(quoteContextFrame(frame(variant), scope, 100), null);
  }
  for (const variant of [
    { epoch: 4 }, { received: '1001' }, { openInterest: '124' },
    { openInterest: '123.45000000000000000001' },
  ]) {
    assert.equal(matchesQuoteContext(dom, quoteContextFrame(frame(variant), scope, 102)), false);
  }
  for (const field of ['id', 'session', 'generation', 'epoch', 'received']) {
    assert.equal(matchesQuoteContext({ ...dom, [field]: 'wrong' }, current), false);
  }
  assert.equal(matchesQuoteContext(dom, null), false);
  assert.equal(matchesQuoteContext(dom, quoteContextFrame(frame({ age: '4999000000' }), scope, 100)), false);
  assert.equal(matchesQuoteContext(dom, quoteContextFrame(frame({ age: '4998999999' }), scope, 100)), true);
  const beyondF64 = quoteContextFrame(frame({ age: '9007199254740992', stale: '9007199254740993' }), scope, 101);
  assert.equal(matchesQuoteContext(dom, beyondF64), true);
  assert.equal(matchesQuoteContext({ ...dom, observed: 102 }, beyondF64), false);
  for (const field of ['mark', 'oracle', 'open_interest']) {
    assert.equal(matchesQuoteContext({ ...dom, values: { ...dom.values, [field]: '999' } }, current), false);
  }
  for (const field of ['id', 'session', 'generation', 'epoch']) {
    assert.equal(changedQuoteContext(current, { ...current, [field]: 'wrong', received: '1001',
      values: { ...current.values, open_interest: '124' } }), false);
  }
  assert.equal(changedQuoteContext(current, { ...current, values: { ...current.values, open_interest: '124' } }), false);
});

test('authored Chromium quote-context observations', async t => {
  const { chromium } = requireFrontend('@playwright/test');
  const browser = await chromium.launch({ headless: true, timeout: 5000,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const requests = [];
    await context.route('**/*', async route => {
      requests.push(route.request().resourceType());
      await route.abort();
    });
    await context.routeWebSocket('**/*', socket => {
      requests.push('websocket');
      socket.close();
    });
    const page = await context.newPage();
    const sample = (previous = null, selected = scope) => page.evaluate(sampleQuoteContext, { scope: selected, previous });
    const observe = (previous = null, current = () => quoteContextFrame(frame(), scope, performance.now())) =>
      observeQuoteContext(page, scope, previous, current);
    const withoutClock = ({ observed, ...receipt }) => receipt;

    await t.test('labeled open interest yields the numeric observation', async () => {
      await page.setContent(markup());
      assert.deepEqual(await sample(), first);
      const receipt = await observe();
      assert.equal(Number.isFinite(receipt.observed), true);
      assert.deepEqual(withoutClock(receipt), first);
    });

    await t.test('unchanged numbers and label-only changes are not updates', async () => {
      await page.setContent(markup());
      assert.equal(await sample(first), false);
      await page.setContent(markup({ openInterest: '123.45' }));
      assert.deepEqual(await sample(), first);
      assert.equal(await sample(first), false);
      await page.setContent(markup({ openInterest: `123.45${explanation}` }));
      assert.equal(await sample(first), false);
      await page.setContent(markup({ openInterest: '123.45<small>Different explanation</small>' }));
      assert.equal(await sample(first), false);
    });

    await t.test('ownership, current-state and same-epoch gates remain independent', async () => {
      for (const variant of [
        { session: 'b0b' }, { generation: '8' }, { id: 'synthetic:perpetual:OTHER' },
        { epoch: '' }, { state: 'stale' }, { state: 'connecting' },
      ]) {
        await page.setContent(markup({ ...variant, openInterest: `124${explanation}` }));
        assert.equal(await sample(), false);
        assert.equal(await sample(first), false);
      }
      await page.setContent(markup({ epoch: '4', openInterest: `124${explanation}`, received: '1001' }));
      assert.deepEqual(await sample(), { ...first, epoch: '4', received: '1001',
        values: { ...first.values, open_interest: '124' } });
      assert.equal(await sample(first), false);
      await page.setContent(markup({ generation: '8', openInterest: `124${explanation}`, received: '1001' }));
      assert.equal(await sample(first, { ...scope, generation: '8' }), false);
      await page.setContent(markup({ session: 'b0b', openInterest: `124${explanation}`, received: '1001' }));
      assert.equal(await sample(first, { ...scope, session: 'b0b' }), false);
    });

    await t.test('malformed, label-only and split numeric text never qualifies', async () => {
      for (const openInterest of ['', explanation, '<small>123.45</small>', '—', '-1', '+1', '1e3', '1,000',
        'NaN', 'Infinity', '123 45', `123.45${explanation}extra`, `123.45${explanation}${explanation}`,
        '123.45<small><span>Native base quantity; not quote notional</span></small>',
        '<span>123</span>.45', '123<span>.45</span>', '123<!-- split -->.45',
        '<span hidden>123.45</span><small>Native base quantity; not quote notional</small>']) {
        await page.setContent(markup({ openInterest }));
        assert.equal(await sample(), false, openInterest);
      }
      for (const field of ['mid', 'mark', 'oracle', 'open_interest']) {
        await page.setContent(markup());
        await page.evaluate(field => {
          const node = document.querySelector(field === 'mid' ? '[data-field="mid"] strong' : `[data-field="${field}"]`);
          node.firstChild.splitText(1);
        }, field);
        assert.equal(await sample(), false, `split ${field}`);
      }
      for (const field of ['mid', 'mark', 'oracle']) {
        for (const value of ['—', '<span>20.5</span>', `20.5${explanation}`]) {
          await page.setContent(markup({ [field]: value }));
          assert.equal(await sample(), false, `${field}: ${value}`);
        }
      }
    });

    await t.test('hidden or missing context and touch cannot qualify', async () => {
      for (const variant of [
        { directoryStyle: 'display:none' }, { rowStyle: 'visibility:hidden' },
        { inspectionStyle: 'display:none' }, { inspectionStyle: 'visibility:hidden' },
        { directoryStyle: 'opacity:0' }, { rowStyle: 'opacity:0' }, { inspectionStyle: 'opacity:0' },
      ]) {
        await page.setContent(markup(variant));
        assert.equal(await sample(), false);
      }
      for (const selector of ['.live-directory', '[data-market-row]', '[data-market-inspection]',
        '[data-field="mid"] strong', '[data-field="mark"]', '[data-field="oracle"]', '[data-field="open_interest"]']) {
        for (const action of ['hidden', 'remove']) {
          await page.setContent(markup());
          await page.evaluate(({ selector, action }) => {
            const node = document.querySelector(selector);
            if (action === 'remove') node.remove();
            else node.hidden = true;
          }, { selector, action });
          assert.equal(await sample(), false, `${action}: ${selector}`);
        }
      }
    });

    await t.test('decimal spelling is not a DOM change but beyond-binary64 differences are', async () => {
      for (const openInterest of ['123.450', '000123.45000']) {
        await page.setContent(markup({ openInterest, received: '1001' }));
        assert.equal(await sample(first), false);
      }
      for (const [before, after] of [
        ['9007199254740992', '9007199254740993'],
        ['123.45000000000000000001', '123.45000000000000000002'],
      ]) {
        await page.setContent(markup({ openInterest: before }));
        const previous = await sample();
        await page.setContent(markup({ openInterest: after, received: '1001' }));
        assert.equal((await sample(previous)).values.open_interest, after);
      }
    });

    await t.test('a current touch cannot corroborate stale or unrelated rendered context', async () => {
      await page.setContent(markup());
      const candidate = { ...await sample(), observed: 101 };
      for (const variant of [
        { age: '5000000000' }, { state: 'stale' }, { received: '1001', openInterest: '124' },
        { session: 'b0b' }, { generation: '8' }, { epoch: 4 },
      ]) {
        assert.equal(matchesQuoteContext(candidate, quoteContextFrame(frame(variant), scope, 102)), false);
      }
      await page.setContent(markup({ received: 'Unavailable' }));
      assert.equal(await sample(), false);
    });

    await t.test('context-only update qualifies without moving mid, mark or oracle', async () => {
      await page.setContent(markup());
      const previous = await observe();
      const nextFrame = quoteContextFrame(frame({ openInterest: '124.45', received: '1001' }), scope, performance.now());
      const pending = observe(previous, () => nextFrame);
      void pending.catch(() => {});
      await page.setContent(markup({ openInterest: `124.45${explanation}`, received: '1001' }));
      const changed = await pending;
      assert.deepEqual(withoutClock(changed),
        { ...first, received: '1001', values: { ...first.values, open_interest: '124.45' } });
      assert.equal(changed.observed >= previous.observed, true);
      assert.deepEqual(await page.locator('[data-field="mid"] strong, [data-field="mark"], [data-field="oracle"]').allTextContents(),
        ['20.5', '20.4', '20.3']);
      assert.equal(await sample(changed), false);
    });
    assert.deepEqual(requests, [], 'the inert harness must not request endpoints or resources');
  } finally {
    await browser.close();
  }
});
