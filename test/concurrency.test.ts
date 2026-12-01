// Two-writer tests: two SQLite connections to the same on-disk file, one of
// them in a worker thread, so the database really sees overlapping writers.
//
// Why these exist: inside one Node process, node:sqlite is synchronous, so two
// HTTP requests can never interleave inside a transaction. The "25 parallel
// requests" test in http.test.ts therefore exercises the HTTP path but cannot
// catch a check-then-act bug. These tests can: the worker holds the write
// lock with an uncommitted event row while the main thread runs its own
// check and insert, so a "SELECT, then plain INSERT" implementation sees no
// row, waits for the lock, then hits the PRIMARY KEY and throws.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Store } from '../src/store.ts';
import { Processor } from '../src/processor.ts';
import { makeEvent } from '../src/simulator.ts';
import type { SimProviderEvent } from '../src/schema.ts';
import { ORDER } from './helpers.ts';

const HOLD_MS = 400;

function tempDb(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'simprovider-concurrency-'));
  return { file: join(dir, 'webhooks.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Start the worker and block until it holds the write lock with its row written but uncommitted. */
function startSecondInstance(file: string, mode: 'store-insert' | 'processor', event: SimProviderEvent): Promise<Record<string, unknown>> {
  const signal = new SharedArrayBuffer(4);
  const flag = new Int32Array(signal);
  const worker = new Worker(new URL('./support/second-instance.worker.ts', import.meta.url), {
    workerData: { file, mode, event, holdMs: HOLD_MS, signal },
  });
  const done = new Promise<Record<string, unknown>>((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  const waited = Atomics.wait(flag, 0, 0, 10_000);
  assert.notEqual(waited, 'timed-out', 'worker never took the write lock');
  return done;
}

test('store: transaction() takes the write lock at BEGIN, before any statement runs', () => {
  const { file, cleanup } = tempDb();
  const a = new Store(file, { busyTimeoutMs: 0 });
  const b = new Store(file, { busyTimeoutMs: 0 });
  try {
    a.transaction(() => {
      // Nothing written yet in A's transaction, yet B must already be locked out.
      // A plain (deferred) BEGIN would let B in here.
      assert.throws(() => b.db.exec('BEGIN IMMEDIATE'), /locked|busy/i);
    });
    b.db.exec('BEGIN IMMEDIATE');
    b.db.exec('ROLLBACK');
  } finally {
    a.close();
    b.close();
    cleanup();
  }
});

test('store: insertEventIfNew returns false (no throw, no row) when another connection inserted the id concurrently', async () => {
  const { file, cleanup } = tempDb();
  const main = new Store(file, { busyTimeoutMs: 10_000 });
  main.createOrder(ORDER.id, ORDER.amount, ORDER.currency);
  const e = makeEvent('payment.succeeded', ORDER);
  try {
    const other = startSecondInstance(file, 'store-insert', e);
    // The other connection's row exists but is not committed: a "check" here
    // sees nothing. The insert must still come out as "already present".
    assert.equal(main.getEvent(e.id), undefined, 'precondition: row not yet visible');
    const inserted = main.insertEventIfNew({ id: e.id, type: e.type, order_id: ORDER.id, created: e.created, payload: '{}', received_at: 0 });
    assert.deepEqual(await other, { inserted: true });
    assert.equal(inserted, false);
    assert.equal(main.countEvents(), 1);
  } finally {
    main.close();
    cleanup();
  }
});

test('processor: two instances handle the same event at the same time; exactly one applies it', async () => {
  const { file, cleanup } = tempDb();
  const main = new Store(file, { busyTimeoutMs: 10_000 });
  main.createOrder(ORDER.id, ORDER.amount, ORDER.currency);
  const e = makeEvent('payment.succeeded', ORDER);
  try {
    const other = startSecondInstance(file, 'processor', e);
    // The worker is mid-transaction with the event row written. Our handling
    // waits for its lock, then must see the committed row and stop.
    const mine = new Processor(main).handleEvent(e);
    const theirs = (await other).outcome as { result: string };
    assert.equal(theirs.result, 'processed');
    assert.deepEqual(mine, { result: 'duplicate', previousStatus: 'processed', payloadMatches: true });
    assert.equal(main.countLedgerEntries(), 1);
    assert.equal(main.countEvents(), 1);
    assert.equal(main.getOrder(ORDER.id)?.paid_amount, 5000);
  } finally {
    main.close();
    cleanup();
  }
});
