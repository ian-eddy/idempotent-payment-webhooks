import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Processor } from '../src/processor.ts';
import { makeEvent } from '../src/simulator.ts';
import { ORDER, storeWithOrder } from './helpers.ts';

function setup() {
  const store = storeWithOrder();
  return { store, processor: new Processor(store) };
}

test('payment moves awaiting_payment -> paid with one ledger credit', () => {
  const { store, processor } = setup();
  const out = processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  assert.deepEqual(out, { result: 'processed', orderStatus: 'paid', appliedDeferred: [], flaggedDeferred: [] });
  assert.equal(store.getOrder(ORDER.id)?.paid_amount, 5000);
  assert.deepEqual(store.ledgerFor(ORDER.id).map((e) => [e.kind, e.amount]), [['payment', 5000]]);
});

test('same event processed twice: second is duplicate with no new side effects', () => {
  const { store, processor } = setup();
  const e = makeEvent('payment.succeeded', ORDER);
  processor.handleEvent(e);
  const second = processor.handleEvent(e);
  assert.deepEqual(second, { result: 'duplicate', previousStatus: 'processed', payloadMatches: true });
  assert.equal(store.countLedgerEntries(), 1);
  assert.equal(store.countEvents(), 1);
});

test('duplicate id with a different payload is still not re-applied, and is reported', () => {
  const { store, processor } = setup();
  const e = makeEvent('payment.succeeded', ORDER);
  processor.handleEvent(e);
  const altered = { ...e, data: { ...e.data, amount: 1 } };
  const out = processor.handleEvent(altered);
  assert.equal(out.result, 'duplicate');
  assert.ok(out.result === 'duplicate' && out.payloadMatches === false);
  assert.equal(store.getOrder(ORDER.id)?.paid_amount, 5000);
});

test('partial refund then remaining refund: partially_refunded -> refunded', () => {
  const { store, processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  assert.equal((processor.handleEvent(makeEvent('refund.succeeded', ORDER, { amount: 1500 })) as { orderStatus: string }).orderStatus, 'partially_refunded');
  assert.equal((processor.handleEvent(makeEvent('refund.succeeded', ORDER, { amount: 3500 })) as { orderStatus: string }).orderStatus, 'refunded');
  assert.equal(store.ledgerFor(ORDER.id).reduce((s, e) => s + e.amount, 0), 0);
});

test('refund exceeding what was paid is flagged and not applied', () => {
  const { store, processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  const out = processor.handleEvent(makeEvent('refund.succeeded', ORDER, { amount: 5001 }));
  assert.deepEqual(out, { result: 'flagged', reason: 'refund_exceeds_payment' });
  assert.equal(store.getOrder(ORDER.id)?.status, 'paid');
  assert.equal(store.countLedgerEntries(), 1);
});

test('payment amount mismatch flags the order for review, with no ledger credit', () => {
  const { store, processor } = setup();
  const out = processor.handleEvent(makeEvent('payment.succeeded', ORDER, { amount: 4999 }));
  assert.deepEqual(out, { result: 'flagged', reason: 'amount_mismatch' });
  assert.equal(store.getOrder(ORDER.id)?.status, 'needs_review');
  assert.equal(store.countLedgerEntries(), 0);
});

test('payment currency mismatch flags the order for review, with no ledger credit', () => {
  const { store, processor } = setup();
  const out = processor.handleEvent(makeEvent('payment.succeeded', ORDER, { currency: 'EUR' }));
  assert.deepEqual(out, { result: 'flagged', reason: 'currency_mismatch' });
  assert.equal(store.getOrder(ORDER.id)?.status, 'needs_review');
  assert.equal(store.countLedgerEntries(), 0);
  assert.equal(processor.canFulfil(ORDER.id).ok, false);
});

test('after a wrong-currency payment, a later correct payment is flagged and the order stays unshippable', () => {
  const { store, processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER, { currency: 'EUR' }));
  const out = processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  assert.deepEqual(out, { result: 'flagged', reason: 'payment_for_needs_review_order' });
  assert.equal(store.getOrder(ORDER.id)?.status, 'needs_review');
  assert.equal(store.countLedgerEntries(), 0);
  assert.deepEqual(processor.canFulfil(ORDER.id), { ok: false, reason: 'order is needs_review' });
});

test('after a wrong-amount payment, a later correct payment is flagged and the order stays unshippable', () => {
  const { store, processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER, { amount: 100 }));
  const out = processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  assert.deepEqual(out, { result: 'flagged', reason: 'payment_for_needs_review_order' });
  assert.equal(processor.canFulfil(ORDER.id).ok, false);
  assert.equal(store.countLedgerEntries(), 0);
});

test('deferred refund stays deferred when the payment is flagged for wrong currency', () => {
  const { store, processor } = setup();
  const refund = makeEvent('refund.succeeded', ORDER, { amount: 1000 });
  processor.handleEvent(refund);
  processor.handleEvent(makeEvent('payment.succeeded', ORDER, { currency: 'EUR' }));
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  assert.equal(store.getEvent(refund.id)?.status, 'deferred');
  assert.equal(store.countLedgerEntries(), 0);
});

test('refund or dispute in the wrong currency is flagged and not applied', () => {
  const { store, processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  assert.deepEqual(processor.handleEvent(makeEvent('refund.succeeded', ORDER, { amount: 100, currency: 'EUR' })), { result: 'flagged', reason: 'currency_mismatch' });
  assert.deepEqual(processor.handleEvent(makeEvent('dispute.opened', ORDER, { currency: 'EUR' })), { result: 'flagged', reason: 'currency_mismatch' });
  assert.equal(store.getOrder(ORDER.id)?.status, 'paid');
  assert.equal(store.countLedgerEntries(), 1);
});

test('a second, different payment for a paid order is flagged (possible double charge)', () => {
  const { store, processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  const out = processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  assert.deepEqual(out, { result: 'flagged', reason: 'payment_for_paid_order' });
  assert.equal(store.countLedgerEntries(), 1);
});

test('event for an unknown order is recorded and flagged', () => {
  const { store, processor } = setup();
  const e = makeEvent('payment.succeeded', { id: 'ord_nobody', amount: 100, currency: 'USD' });
  assert.deepEqual(processor.handleEvent(e), { result: 'flagged', reason: 'unknown_order' });
  assert.equal(store.getEvent(e.id)?.status, 'flagged');
});

test('unhandled event type is recorded as ignored', () => {
  const { store, processor } = setup();
  const e = makeEvent('payout.created', ORDER);
  assert.deepEqual(processor.handleEvent(e), { result: 'ignored', reason: 'unhandled_event_type' });
  assert.equal(store.getEvent(e.id)?.status, 'ignored');
  assert.equal(store.getOrder(ORDER.id)?.status, 'awaiting_payment');
});

test('refund before payment is deferred, then applied when the payment arrives', () => {
  const { store, processor } = setup();
  const refund = makeEvent('refund.succeeded', ORDER, { amount: 2000, created: 200 });
  assert.deepEqual(processor.handleEvent(refund), { result: 'deferred', reason: 'payment_not_yet_received' });
  assert.equal(store.getEvent(refund.id)?.status, 'deferred');
  assert.equal(store.countLedgerEntries(), 0);

  const out = processor.handleEvent(makeEvent('payment.succeeded', ORDER, { created: 100 }));
  assert.deepEqual(out, { result: 'processed', orderStatus: 'partially_refunded', appliedDeferred: [refund.id], flaggedDeferred: [] });
  assert.equal(store.getEvent(refund.id)?.status, 'processed');
  assert.deepEqual(store.ledgerFor(ORDER.id).map((e) => e.kind), ['payment', 'refund']);
});

test('duplicate of a deferred event stays a duplicate and is applied only once', () => {
  const { store, processor } = setup();
  const refund = makeEvent('refund.succeeded', ORDER, { amount: 1000 });
  processor.handleEvent(refund);
  assert.deepEqual(processor.handleEvent(refund), { result: 'duplicate', previousStatus: 'deferred', payloadMatches: true });
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  assert.equal(store.ledgerFor(ORDER.id).filter((e) => e.kind === 'refund').length, 1);
});

test('multiple deferred events replay in provider created order', () => {
  const { store, processor } = setup();
  const dispute = makeEvent('dispute.opened', ORDER, { amount: 3000, created: 300 });
  const refund = makeEvent('refund.succeeded', ORDER, { amount: 2000, created: 200 });
  processor.handleEvent(dispute); // arrives first but was created later
  processor.handleEvent(refund);
  const out = processor.handleEvent(makeEvent('payment.succeeded', ORDER, { created: 100 }));
  assert.ok(out.result === 'processed');
  assert.deepEqual(out.appliedDeferred, [refund.id, dispute.id]);
  assert.deepEqual(store.ledgerFor(ORDER.id).map((e) => e.kind), ['payment', 'refund', 'dispute_hold']);
  assert.equal(store.getOrder(ORDER.id)?.status, 'disputed');
});

test('deferred events stay deferred if the payment is flagged', () => {
  const { store, processor } = setup();
  const refund = makeEvent('refund.succeeded', ORDER, { amount: 1000 });
  processor.handleEvent(refund);
  processor.handleEvent(makeEvent('payment.succeeded', ORDER, { amount: 1 }));
  assert.equal(store.getEvent(refund.id)?.status, 'deferred');
  assert.equal(store.countLedgerEntries(), 0);
});

test('dispute blocks fulfillment; refund on a partly disputed order keeps it disputed', () => {
  const { store, processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  assert.deepEqual(processor.canFulfil(ORDER.id), { ok: true });
  processor.handleEvent(makeEvent('dispute.opened', ORDER, { amount: 3000 }));
  assert.deepEqual(processor.canFulfil(ORDER.id), { ok: false, reason: 'order is disputed' });
  const out = processor.handleEvent(makeEvent('refund.succeeded', ORDER, { amount: 100 }));
  assert.equal(out.result, 'processed');
  assert.equal(store.getOrder(ORDER.id)?.status, 'disputed');
});

function ledgerNet(store: ReturnType<typeof storeWithOrder>): number {
  return store.ledgerFor(ORDER.id).reduce((s, e) => s + e.amount, 0);
}

test('dispute on a fully refunded order is flagged and creates no second reversal', () => {
  const { store, processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  processor.handleEvent(makeEvent('refund.succeeded', ORDER, { amount: 5000 }));
  const dispute = makeEvent('dispute.opened', ORDER, { amount: 5000 });
  assert.deepEqual(processor.handleEvent(dispute), { result: 'flagged', reason: 'refunds_and_disputes_exceed_payment' });
  assert.equal(store.getEvent(dispute.id)?.status, 'flagged');
  assert.equal(store.getOrder(ORDER.id)?.status, 'refunded');
  assert.equal(store.getOrder(ORDER.id)?.disputed_amount, 0);
  assert.equal(ledgerNet(store), 0, 'ledger never goes below zero');
});

test('full refund after a full dispute is flagged and creates no second reversal', () => {
  const { store, processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  processor.handleEvent(makeEvent('dispute.opened', ORDER, { amount: 5000 }));
  const out = processor.handleEvent(makeEvent('refund.succeeded', ORDER, { amount: 5000 }));
  assert.deepEqual(out, { result: 'flagged', reason: 'refunds_and_disputes_exceed_payment' });
  assert.equal(store.getOrder(ORDER.id)?.status, 'disputed');
  assert.equal(store.getOrder(ORDER.id)?.refunded_amount, 0);
  assert.equal(ledgerNet(store), 0);
});

test('partial refund plus a dispute for the remainder is allowed; one cent more is flagged', () => {
  const { store, processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  processor.handleEvent(makeEvent('refund.succeeded', ORDER, { amount: 2000 }));
  assert.deepEqual(processor.handleEvent(makeEvent('dispute.opened', ORDER, { amount: 3001 })), {
    result: 'flagged',
    reason: 'refunds_and_disputes_exceed_payment',
  });
  assert.equal(processor.handleEvent(makeEvent('dispute.opened', ORDER, { amount: 3000 })).result, 'processed');
  assert.equal(ledgerNet(store), 0);
  assert.deepEqual(processor.handleEvent(makeEvent('refund.succeeded', ORDER, { amount: 1 })), {
    result: 'flagged',
    reason: 'refunds_and_disputes_exceed_payment',
  });
});

test('deferred refund and dispute that together exceed the payment: the later one is flagged on replay', () => {
  const { store, processor } = setup();
  const refund = makeEvent('refund.succeeded', ORDER, { amount: 5000, created: 200 });
  const dispute = makeEvent('dispute.opened', ORDER, { amount: 5000, created: 300 });
  processor.handleEvent(dispute);
  processor.handleEvent(refund);
  const out = processor.handleEvent(makeEvent('payment.succeeded', ORDER, { created: 100 }));
  assert.deepEqual(out, { result: 'processed', orderStatus: 'refunded', appliedDeferred: [refund.id], flaggedDeferred: [dispute.id] });
  assert.equal(store.getEvent(dispute.id)?.status, 'flagged');
  assert.equal(ledgerNet(store), 0);
});

test('appliedDeferred lists only applied events; over-refunds on replay go to flaggedDeferred', () => {
  const { store, processor } = setup();
  const refunds = [200, 300, 400].map((created) => makeEvent('refund.succeeded', ORDER, { amount: 3000, created }));
  for (const r of refunds) processor.handleEvent(r);
  const out = processor.handleEvent(makeEvent('payment.succeeded', ORDER, { created: 100 }));
  assert.ok(out.result === 'processed');
  assert.deepEqual(out.appliedDeferred, [refunds[0].id]);
  assert.deepEqual(out.flaggedDeferred, [refunds[1].id, refunds[2].id]);
  assert.equal(store.getOrder(ORDER.id)?.refunded_amount, 3000);
});

test('a second dispute on a disputed order is flagged', () => {
  const { processor } = setup();
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  processor.handleEvent(makeEvent('dispute.opened', ORDER));
  assert.deepEqual(processor.handleEvent(makeEvent('dispute.opened', ORDER)), { result: 'flagged', reason: 'order_already_disputed' });
});

test('refunds block fulfillment; unpaid and unknown orders cannot be fulfilled', () => {
  const { processor } = setup();
  assert.deepEqual(processor.canFulfil(ORDER.id), { ok: false, reason: 'order is awaiting_payment' });
  assert.deepEqual(processor.canFulfil('ord_missing'), { ok: false, reason: 'unknown_order' });
  processor.handleEvent(makeEvent('payment.succeeded', ORDER));
  processor.handleEvent(makeEvent('refund.succeeded', ORDER, { amount: 10 }));
  assert.equal(processor.canFulfil(ORDER.id).ok, false);
});

test('ledger UNIQUE(event_id) rejects a second entry for the same event at the database level', () => {
  const { store, processor } = setup();
  const e = makeEvent('payment.succeeded', ORDER);
  processor.handleEvent(e);
  assert.throws(() =>
    store.addLedgerEntry({ event_id: e.id, order_id: ORDER.id, kind: 'payment', amount: 5000, currency: 'USD' }),
  /UNIQUE/);
});
