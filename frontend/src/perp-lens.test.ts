import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Instrument, QuoteLane, QuoteMonitor, QuoteRow } from './api.ts';
import { quoteAt } from './quote-model.ts';
import { comparePerp, formatPerpBp, perpContextAt, perpValues } from './integration/PerpLens.tsx';

const scope = 'session:1:live:hyperliquid:info:perpetual:HYPE:v1:7';
const clockId = 'quote-monitor-1';
const lane = (values: Partial<QuoteLane> = {}): QuoteLane => ({
  channel: 'context', received_wall_ns: '1700000000000000001', received_mono_ns: '9007199254740992', exchange_ns: null, age_ns: '0',
  mark: '100.5', oracle: '100', funding: '0.0001', open_interest: '123.456', day_notional_volume: '500000', ...values,
});
const observation = (values: Partial<QuoteLane> = {}, owner = scope) => ({ scope: owner, clockId, lane: lane(values) });
const later = (values: Partial<QuoteLane> = {}, owner = scope) => observation({
  received_wall_ns: '1700000001000000002', received_mono_ns: '9007200254740993', ...values,
}, owner);

test('premium is exact and each reference qualifies independently; funding is raw fraction times 10000', () => {
  assert.deepEqual(perpValues(lane({ index: '125' })), { oraclePremium: '50', indexPremium: '-1960', fundingBp: '1' });
  assert.deepEqual(perpValues(lane({ oracle: undefined, index: '100', funding: '-0.000000000000000001' })), {
    oraclePremium: null, indexPremium: '50', fundingBp: '-0.00000000000001',
  });
  assert.deepEqual(perpValues(lane({ mark: '9007199254740993.00000002', oracle: '1', funding: '0' })), {
    oraclePremium: '90071992547409920000.0002', indexPremium: null, fundingBp: '0',
  });
  assert.equal(perpValues(lane({ mark: '4', oracle: '3' })).oraclePremium, '10000/3');
});

test('nonpositive prices are unavailable while zero funding remains observed', () => {
  assert.deepEqual(perpValues(null), { oraclePremium: null, indexPremium: null, fundingBp: null });
  assert.deepEqual(perpValues(lane({ mark: '0', oracle: '2', index: '0', funding: '-0.000' })), {
    oraclePremium: null, indexPremium: null, fundingBp: '0',
  });
  assert.deepEqual(perpValues(lane({ mark: undefined, oracle: '0', funding: undefined })), {
    oraclePremium: null, indexPremium: null, fundingBp: null,
  });
  assert.equal(perpValues(lane({ oracle: 'unknown' })).oraclePremium, null);
  assert.equal(perpValues(lane({ oracle: '-1' })).oraclePremium, null);
  for (const mark of ['0', '-0.000', '-1']) {
    assert.deepEqual(perpValues(lane({ mark, oracle: '2', index: '3', funding: '0' })), {
      oraclePremium: null, indexPremium: null, fundingBp: '0',
    });
  }
  assert.deepEqual(perpValues(lane({ oracle: '0', index: '-2' })), {
    oraclePremium: null, indexPremium: null, fundingBp: '1',
  });
});

test('bp presentation is signed, rounded with integer precision, and never hides tiny nonzero values', () => {
  assert.equal(formatPerpBp(null), '—');
  assert.equal(formatPerpBp('0'), '0.00 bp');
  assert.equal(formatPerpBp('50'), '+50.00 bp');
  assert.equal(formatPerpBp('-1960'), '-1960.00 bp');
  assert.equal(formatPerpBp('20000/95501'), '≈ +0.21 bp');
  assert.equal(formatPerpBp('-20000/95501'), '≈ -0.21 bp');
  assert.equal(formatPerpBp('1/3'), '≈ +0.33 bp');
  assert.equal(formatPerpBp('0.004999999999999999999'), '≈ +<0.01 bp');
  assert.equal(formatPerpBp('-0.00000000000001'), '≈ -<0.01 bp');
  assert.equal(formatPerpBp('0.005'), '≈ +0.01 bp');
  assert.equal(formatPerpBp('-0.005'), '≈ -0.01 bp');
  assert.equal(formatPerpBp('1/200'), '≈ +0.01 bp');
  assert.equal(formatPerpBp('0.010'), '+0.01 bp');
  assert.equal(formatPerpBp('90071992547409920000.0002'), '≈ +90071992547409920000.00 bp');
  assert.equal(formatPerpBp('90071992547409920000.995'), '≈ +90071992547409920001.00 bp');
});

test('rounded premiums and changes retain inspectable exact reduced fractions', () => {
  const pin = observation({ mark: '95503', oracle: '95501' });
  const current = later({ mark: '95507', oracle: '95503' });
  const value = perpValues(pin.lane).oraclePremium;
  assert.equal(value, '20000/95501');
  assert.equal(formatPerpBp(value), '≈ +0.21 bp');
  const change = comparePerp(pin, current)?.oraclePremium;
  assert.equal(change, '1909980000/9120632003');
  assert.equal(formatPerpBp(change!), '≈ +0.21 bp');
  assert.equal(comparePerp(pin, later({ mark: '0' }))?.oraclePremium, null);
  assert.equal(comparePerp(observation({ mark: '0' }), current)?.oraclePremium, null);
});

test('repricing unchanged OI produces zero base change, not a notional positioning signal', () => {
  assert.deepEqual(comparePerp(observation(), later({ mark: '110.5', funding: '-0.0002' })), {
    seconds: '1.000000001', openInterest: '0', oraclePremium: '1000', indexPremium: null, fundingBp: '-3',
  });
  const pin = observation({ mark: '4', oracle: '3', open_interest: '9007199254740993.123456789000' });
  const current = later({ mark: '5', oracle: '3', open_interest: '9007199254740993.123456789001' });
  assert.equal(comparePerp(pin, current)?.openInterest, '0.000000000001');
  assert.equal(comparePerp(pin, current)?.oraclePremium, '10000/3');
});

test('comparison requires an explicit pin, qualified current context and the same monitor, configuration and channel', () => {
  assert.equal(comparePerp(null, later()), null);
  assert.equal(comparePerp(observation(), null), null);
  assert.equal(comparePerp(observation(), observation({ mark: '999' })), null);
  assert.equal(comparePerp(observation(), later({ received_mono_ns: '9007199254740991' })), null);
  assert.equal(comparePerp(observation(), later({ channel: 'other-context' })), null);
  for (const changed of ['session:2', 'generation:2', 'source:other', 'instrument:BTC', 'metadata:v2', 'epoch:8', 'stale:1000000000', 'limit:24']) {
    assert.equal(comparePerp(observation(), later({}, `${scope}:${changed}`)), null);
  }
  for (const missing of [undefined, '']) {
    assert.equal(comparePerp({ ...observation(), clockId: missing }, later()), null);
    assert.equal(comparePerp(observation(), { ...later(), clockId: missing }), null);
    assert.equal(comparePerp({ ...observation(), clockId: missing }, { ...later(), clockId: missing }), null);
  }
  assert.equal(comparePerp(observation(), { ...later(), clockId: 'quote-monitor-2' }), null);
  for (const missing of [undefined, '']) {
    assert.equal(comparePerp(observation({ received_mono_ns: missing }), later()), null);
    assert.equal(comparePerp(observation(), later({ received_mono_ns: missing })), null);
    assert.equal(comparePerp(observation({ received_mono_ns: missing }), later({ received_mono_ns: missing })), null);
  }
  assert.deepEqual(comparePerp(observation(), later({ oracle: undefined, funding: undefined, open_interest: undefined })), {
    seconds: '1.000000001', openInterest: null, oraclePremium: null, indexPremium: null, fundingBp: null,
  });
  assert.deepEqual(comparePerp(observation({ mark: undefined, funding: undefined, open_interest: undefined }), later()), {
    seconds: '1.000000001', openInterest: null, oraclePremium: null, indexPremium: null, fundingBp: null,
  });
  assert.equal(comparePerp(observation({ open_interest: '0' }), later({ open_interest: '0' }))?.openInterest, '0');
  assert.equal(comparePerp(observation({ funding: '0' }), later({ funding: '0' }))?.fundingBp, '0');
});

test('wall steps and equal wall receipts do not change exact same-clock monotonic elapsed time', () => {
  for (const wall of ['1700000061000000001', '1699999941000000001', '1700000000000000001']) {
    const pin = observation();
    const current = later({ received_wall_ns: wall, exchange_ns: '1' });
    assert.equal(comparePerp(pin, current)?.seconds, '1.000000001');
    assert.equal(comparePerp(pin, later({ received_wall_ns: wall, received_mono_ns: pin.lane.received_mono_ns })), null);
    assert.equal(comparePerp(pin, later({ received_wall_ns: wall, received_mono_ns: '9007199254740991' })), null);
  }
  assert.equal(comparePerp(observation(), later({ received_mono_ns: '9007199254740993' }))?.seconds, '0.000000001');
  assert.equal(comparePerp(observation({ received_mono_ns: '0' }), later({ received_mono_ns: '1' }))?.seconds, '0.000000001');
});

const instrument: Instrument = {
  instrument_id: 'hyperliquid:info:perpetual:HYPE', venue: 'hyperliquid', api_family: 'info', native_symbol: 'HYPE',
  base: { asset_id: 'HYPE', ticker: 'HYPE', native_token_id: null }, quote: { asset_id: 'USDC', ticker: 'USDC', native_token_id: null },
  settlement: null, market_type: 'perpetual', dex_namespace: 'default', tick_size: '0.01', lot_size: '0.01', quantity_unit: 'base',
  status: 'active', data_access: 'public', execution_access: 'none', metadata_version: 'v1', metadata_status: 'verified',
};
const row: QuoteRow = { instrument_id: instrument.instrument_id, metadata_version: 'v1', epoch: 7,
  state: 'current', reason: null, touch: lane({ age_ns: '4999999999' }), context: lane() };
const monitor: QuoteMonitor = { clock_id: clockId, rows: [row], limit: 48, stale_ns: '5000000000', connections: 1, subscriptions: 1,
  attempts: 1, messages: 1, payload_bytes: 1 };

test('pin and replace qualify original context and budget at action time, not the last render', () => {
  const receivedAt = 1000;
  const nearExpiry = { ...row, context: lane({ age_ns: '4950000000' }) };
  const currentMonitor = { ...monitor, rows: [nearExpiry] };
  const at = (now: number, seconds = 60, available = true) =>
    perpContextAt(nearExpiry, instrument, currentMonitor, available, receivedAt, seconds, now);
  assert.equal(at(receivedAt)?.age_ns, '4950000000');
  assert.equal(at(receivedAt + 25)?.age_ns, '4975000000');
  assert.equal(nearExpiry.context.age_ns, '4950000000');
  assert.equal(at(receivedAt + 50), null);
  assert.equal(at(receivedAt + 100), null);
  assert.equal(at(receivedAt + 25, 0.025), null);
  assert.equal(at(receivedAt + 25, 0.026)?.age_ns, '4975000000');
  assert.equal(at(receivedAt, 60, false), null);
  assert.equal(perpContextAt(nearExpiry, instrument, currentMonitor, true, null, 60, receivedAt), null);
  assert.equal(perpContextAt({ ...nearExpiry, epoch: 6 }, instrument, currentMonitor, true, receivedAt, 60, receivedAt), null);
});

test('lens consumes independently aged matched context, never stale touch or retained epoch evidence', () => {
  const aged = quoteAt(row, instrument, monitor, true, 0, 1);
  assert.equal(aged?.touch, null);
  assert.equal(perpValues(aged?.context ?? null).oraclePremium, '50');
  const expired = quoteAt(row, instrument, monitor, true, 0, 5000);
  assert.deepEqual(perpValues(expired?.context ?? null), { oraclePremium: null, indexPremium: null, fundingBp: null });
  assert.equal(comparePerp(observation(), expired?.context ? { scope, clockId, lane: expired.context } : null), null);
  const blocked = { ...row, state: 'blocked' as const };
  for (const context of [
    quoteAt(row, instrument, monitor, false, 0, 0)?.context,
    quoteAt(blocked, instrument, { ...monitor, rows: [blocked] }, true, 0, 0)?.context,
    quoteAt({ ...row, epoch: 6 }, instrument, monitor, true, 0, 0)?.context,
    quoteAt(row, { ...instrument, metadata_version: 'v2' }, monitor, true, 0, 0)?.context,
  ]) assert.equal(perpValues(context ?? null).oraclePremium, null);
});
