// Fault injection: simulate a crash at each point inside the transaction and
// check that (a) nothing partial is left behind and (b) the retry applies the
// event exactly once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Processor } from '../src/processor.ts';
import type { FaultPoint } from '../src/processor.ts';
import { Store } from '../src/store.ts';
import { makeEvent, deliverEvent } from '../src/simulator.ts';
import { signatureHeaderValue } from '../src/signing.ts';
import { ORDER, TEST_SECRET, startServer, storeWithOrder } from './helpers.ts';

function crashingOnce(store: Store, point: FaultPoint) {
  let armed = true;
  return new Processor(store, {
    faultInjector: (p) => {
      if (armed && p === point) {
        armed = false;
        throw new Error(`injected crash at ${p}`);
      }
    },
  });
}

for (const point of ['after_event_insert', 'after_order_update', 'after_ledger_insert', 'before_commit'] as FaultPoint[]) {
  test(`crash at ${point}: full rollback, then retry applies exactly once`, () => {
    const store = storeWithOrder();
    const processor = crashingOnce(store, point);
    const e = makeEvent('payment.succeeded', ORDER);

    assert.throws(() => processor.handleEvent(e), /injected crash/);
    assert.equal(store.getEvent(e.id), undefined, 'event id must not be recorded');
    assert.equal(store.getOrder(ORDER.id)?.status, 'awaiting_payment');
    assert.equal(store.countLedgerEntries(), 0);
    assert.equal(store.db.isTransaction, false);

    assert.equal(processor.handleEvent(e).result, 'processed');
    assert.equal(processor.handleEvent(e).result, 'duplicate');
    assert.equal(store.countLedgerEntries(), 1);
  });
}

test('crash while replaying deferred events rolls back the payment too', () => {
  const store = storeWithOrder();
  let calls = 0;
  const processor = new Processor(store, {
    // The payment's own ledger insert is the 1st after_ledger_insert; the
    // deferred refund's is the 2nd. Crash on the 2nd, once.
    faultInjector: (p) => {
      if (p === 'after_ledger_insert' && ++calls === 2) throw new Error('injected crash during replay');
    },
  });
  const refund = makeEvent('refund.succeeded', ORDER, { amount: 500 });
  const payment = makeEvent('payment.succeeded', ORDER);
  processor.handleEvent(refund);
  assert.throws(() => processor.handleEvent(payment));
  assert.equal(store.getOrder(ORDER.id)?.status, 'awaiting_payment');
  assert.equal(store.getEvent(refund.id)?.status, 'deferred');
  assert.equal(store.getEvent(payment.id), undefined);
  assert.equal(store.countLedgerEntries(), 0);

  const out = processor.handleEvent(payment);
  assert.ok(out.result === 'processed' && out.appliedDeferred.includes(refund.id));
  assert.equal(store.countLedgerEntries(), 2);
});

test('HTTP: injected crash returns 500, retry returns 200, one ledger entry', async () => {
  const store = storeWithOrder();
  const srv = await startServer({ store, processor: crashingOnce(store, 'after_order_update') });
  try {
    const e = makeEvent('payment.succeeded', ORDER);
    const first = await deliverEvent(srv.url, TEST_SECRET, e);
    assert.equal(first.status, 500);
    assert.equal(first.body.error, 'processing_failed');
    assert.ok(srv.logs.some((l) => l.level === 'error' && l.msg.includes('rolled back')));
    const retry = await deliverEvent(srv.url, TEST_SECRET, e);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.result, 'processed');
    assert.equal(store.ledgerFor(ORDER.id).length, 1);
  } finally {
    await srv.close();
  }
});

test('HTTP: database locked by another connection returns 503 + Retry-After, retry succeeds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simprovider-demo-'));
  const file = join(dir, 'webhooks.sqlite');
  const blocker = new Store(file);
  blocker.createOrder(ORDER.id, ORDER.amount, ORDER.currency);
  const store = new Store(file, { busyTimeoutMs: 0 });
  const srv = await startServer({ store });
  try {
    const e = makeEvent('payment.succeeded', ORDER);
    blocker.db.exec('BEGIN IMMEDIATE'); // another writer holds the lock

    const ts = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify(e);
    const res = await fetch(srv.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-simprovider-timestamp': ts, 'x-simprovider-signature': signatureHeaderValue(TEST_SECRET, ts, body) },
      body,
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '1');
    await res.text();

    blocker.db.exec('ROLLBACK');
    const retry = await deliverEvent(srv.url, TEST_SECRET, e);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.result, 'processed');
    assert.equal(blocker.countLedgerEntries(), 1, 'committed row is visible to the other connection');
  } finally {
    await srv.close();
    store.close();
    blocker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
