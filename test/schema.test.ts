import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isHandledEventType, isSupportedApiVersion, parseEvent, validateEvent } from '../src/schema.ts';

function valid(): Record<string, unknown> {
  return {
    id: 'evt_test00000001',
    type: 'payment.succeeded',
    api_version: '2026-06-01',
    created: 1_800_000_000,
    data: { object_id: 'py_test1', order_id: 'ord_test_1', amount: 5000, currency: 'USD' },
  };
}

test('a well-formed event validates', () => {
  const r = validateEvent(valid());
  assert.equal(r.ok, true);
});

test('non-JSON body is rejected', () => {
  assert.deepEqual(parseEvent('{not json'), { ok: false, errors: ['body is not valid JSON'] });
});

test('top-level arrays and primitives are rejected', () => {
  assert.equal(validateEvent([]).ok, false);
  assert.equal(validateEvent('evt').ok, false);
  assert.equal(validateEvent(null).ok, false);
});

test('fractional, zero, negative and string amounts are rejected', () => {
  for (const amount of [10.5, 0, -100, '5000', 1e15]) {
    const e = valid();
    (e.data as Record<string, unknown>).amount = amount;
    assert.equal(validateEvent(e).ok, false, `amount ${String(amount)} should fail`);
  }
});

test('lower-case or wrong-length currency is rejected', () => {
  for (const currency of ['usd', 'US', 'USDT']) {
    const e = valid();
    (e.data as Record<string, unknown>).currency = currency;
    assert.equal(validateEvent(e).ok, false);
  }
});

test('malformed ids are rejected', () => {
  const e1 = valid();
  e1.id = 'evt_x';
  const e2 = valid();
  (e2.data as Record<string, unknown>).order_id = "ord_1'; DROP TABLE orders;--";
  assert.equal(validateEvent(e1).ok, false);
  assert.equal(validateEvent(e2).ok, false);
});

test('missing data object is rejected with a clear error', () => {
  const e = valid();
  delete e.data;
  const r = validateEvent(e);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.errors.includes('data must be an object'));
});

test('every problem is reported, not just the first', () => {
  const r = validateEvent({ id: 1, type: 2, api_version: 3, created: 'x', data: {} });
  assert.ok(!r.ok && r.errors.length >= 7);
});

test('unknown extra fields are dropped from the validated event', () => {
  const e = valid();
  e.extra = 'ignored';
  (e.data as Record<string, unknown>).__proto__injected = true;
  const r = validateEvent(e);
  assert.ok(r.ok);
  assert.equal('extra' in r.event, false);
  assert.deepEqual(Object.keys(r.event.data).sort(), ['amount', 'currency', 'object_id', 'order_id']);
});

test('API version allow-list is exact-match', () => {
  assert.equal(isSupportedApiVersion('2026-06-01'), true);
  assert.equal(isSupportedApiVersion('2026-06-02'), false);
  assert.equal(isSupportedApiVersion('2026-06-01 '), false);
});

test('handled event types', () => {
  assert.equal(isHandledEventType('refund.succeeded'), true);
  assert.equal(isHandledEventType('payout.created'), false);
});
