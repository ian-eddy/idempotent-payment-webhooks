// Integration tests: a real node:http server on an ephemeral localhost port,
// real fetch() requests, in-memory SQLite.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliver, deliverEvent, makeEvent } from '../src/simulator.ts';
import { request } from 'node:http';
import { signatureHeaderValue } from '../src/signing.ts';
import { createWebhookServer, resolveSigningSecret } from '../src/server.ts';
import { ORDER, TEST_SECRET, startServer, storeWithOrder } from './helpers.ts';
import type { TestServer } from './helpers.ts';

async function withServer(fn: (srv: TestServer) => Promise<void>, opts: Parameters<typeof startServer>[0] = {}): Promise<void> {
  const srv = await startServer(opts);
  try {
    await fn(srv);
  } finally {
    await srv.close();
  }
}

test('GET /health returns 200', () =>
  withServer(async (srv) => {
    const res = await fetch(`${srv.baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  }));

test('unknown path is 404; wrong method is 405', () =>
  withServer(async (srv) => {
    const a = await fetch(`${srv.baseUrl}/nope`);
    assert.equal(a.status, 404);
    await a.text();
    const b = await fetch(srv.url);
    assert.equal(b.status, 405);
    assert.equal(b.headers.get('allow'), 'POST');
    await b.text();
  }));

test('happy path: 200 processed and order is paid', () =>
  withServer(async (srv) => {
    const r = await deliverEvent(srv.url, TEST_SECRET, makeEvent('payment.succeeded', ORDER));
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'processed');
    assert.equal(srv.store.getOrder(ORDER.id)?.status, 'paid');
  }));

test('exact duplicate delivered 5x: one side effect, all 200', () =>
  withServer(async (srv) => {
    const e = makeEvent('payment.succeeded', ORDER);
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await deliverEvent(srv.url, TEST_SECRET, e));
    assert.ok(results.every((r) => r.status === 200));
    assert.deepEqual(results.map((r) => r.body.result), ['processed', 'duplicate', 'duplicate', 'duplicate', 'duplicate']);
    assert.equal(srv.store.countLedgerEntries(), 1);
  }));

// Note: in one process these 25 requests are serialised by synchronous
// node:sqlite, so this exercises the HTTP path, not database contention.
// Real two-writer contention is tested in concurrency.test.ts.
test('parallel duplicate requests (25, one process): exactly one processed', () =>
  withServer(async (srv) => {
    const e = makeEvent('payment.succeeded', ORDER);
    const results = await Promise.all(Array.from({ length: 25 }, () => deliverEvent(srv.url, TEST_SECRET, e)));
    assert.ok(results.every((r) => r.status === 200));
    assert.equal(results.filter((r) => r.body.result === 'processed').length, 1);
    assert.equal(results.filter((r) => r.body.result === 'duplicate').length, 24);
    assert.equal(srv.store.countLedgerEntries(), 1);
    assert.equal(srv.store.countEvents(), 1);
  }));

test('concurrent distinct refunds cannot over-refund', () =>
  withServer(async (srv) => {
    await deliverEvent(srv.url, TEST_SECRET, makeEvent('payment.succeeded', ORDER));
    // Ten different refunds of 1000 against a 5000 payment, all at once.
    const refunds = Array.from({ length: 10 }, () => makeEvent('refund.succeeded', ORDER, { amount: 1000 }));
    const results = await Promise.all(refunds.map((e) => deliverEvent(srv.url, TEST_SECRET, e)));
    assert.equal(results.filter((r) => r.body.result === 'processed').length, 5);
    assert.equal(results.filter((r) => r.body.reason === 'refund_exceeds_payment').length, 5);
    const order = srv.store.getOrder(ORDER.id);
    assert.equal(order?.refunded_amount, 5000);
    assert.equal(order?.status, 'refunded');
  }));

test('refund before payment: 202 deferred, then applied by the payment', () =>
  withServer(async (srv) => {
    const refund = makeEvent('refund.succeeded', ORDER, { amount: 5000 });
    const r1 = await deliverEvent(srv.url, TEST_SECRET, refund);
    assert.equal(r1.status, 202);
    assert.equal(r1.body.result, 'deferred');
    const r2 = await deliverEvent(srv.url, TEST_SECRET, makeEvent('payment.succeeded', ORDER));
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.body.appliedDeferred, [refund.id]);
    assert.equal(r2.body.orderStatus, 'refunded');
  }));

test('tampered body: 400 invalid_signature, nothing recorded', () =>
  withServer(async (srv) => {
    const body = JSON.stringify(makeEvent('payment.succeeded', ORDER));
    const r = await deliver(srv.url, TEST_SECRET, body, { tamperedBody: body.replace('"amount":5000', '"amount":5') });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'invalid_signature');
    assert.equal(srv.store.countEvents(), 0);
    assert.ok(srv.logs.some((l) => l.reason === 'signature_mismatch'));
  }));

test('wrong secret: 400, and the response does not reveal why', () =>
  withServer(async (srv) => {
    const r = await deliverEvent(srv.url, TEST_SECRET, makeEvent('payment.succeeded', ORDER), { signWith: 'a-different-fake-secret' });
    assert.equal(r.status, 400);
    assert.deepEqual(r.body, { error: 'invalid_signature' });
  }));

test('stale timestamp (replay of a captured request): 400', () =>
  withServer(async (srv) => {
    const r = await deliverEvent(srv.url, TEST_SECRET, makeEvent('payment.succeeded', ORDER), {
      timestamp: Math.floor(Date.now() / 1000) - 301,
    });
    assert.equal(r.status, 400);
    assert.ok(srv.logs.some((l) => l.reason === 'timestamp_outside_window'));
    assert.equal(srv.store.countEvents(), 0);
  }));

test('missing signature headers: 400', () =>
  withServer(async (srv) => {
    const res = await fetch(srv.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'invalid_signature' });
  }));

test('validly signed but malformed payload: 400 invalid_payload', () =>
  withServer(async (srv) => {
    const r = await deliver(srv.url, TEST_SECRET, '{"id":"evt_short"}');
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'invalid_payload');
    const bad = await deliver(srv.url, TEST_SECRET, 'not json');
    assert.equal(bad.status, 400);
  }));

test('unknown API version: 400 and logged with the version', () =>
  withServer(async (srv) => {
    const e = makeEvent('payment.succeeded', ORDER, { api_version: '2027-01-01' });
    const r = await deliverEvent(srv.url, TEST_SECRET, e);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'unsupported_api_version');
    assert.ok(srv.logs.some((l) => l.api_version === '2027-01-01' && l.event_id === e.id));
    assert.equal(srv.store.countEvents(), 0);
  }));

test('amount mismatch: 200 flagged (no retry), order needs_review', () =>
  withServer(async (srv) => {
    const r = await deliverEvent(srv.url, TEST_SECRET, makeEvent('payment.succeeded', ORDER, { amount: 4000 }));
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'flagged');
    assert.equal(r.body.reason, 'amount_mismatch');
    assert.equal(srv.store.getOrder(ORDER.id)?.status, 'needs_review');
    assert.ok(srv.logs.some((l) => l.msg === 'event flagged for review'));
  }));

test('dispute after payment: order disputed, ledger holds the amount', () =>
  withServer(async (srv) => {
    await deliverEvent(srv.url, TEST_SECRET, makeEvent('payment.succeeded', ORDER));
    const r = await deliverEvent(srv.url, TEST_SECRET, makeEvent('dispute.opened', ORDER));
    assert.equal(r.status, 200);
    assert.equal(r.body.orderStatus, 'disputed');
    assert.equal(srv.store.ledgerFor(ORDER.id).reduce((s, e) => s + e.amount, 0), 0);
  }));

test('unhandled event type: 200 ignored', () =>
  withServer(async (srv) => {
    const r = await deliverEvent(srv.url, TEST_SECRET, makeEvent('customer.updated', ORDER));
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'ignored');
  }));

test('wrong content type: 415', () =>
  withServer(async (srv) => {
    const res = await fetch(srv.url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hi' });
    assert.equal(res.status, 415);
    await res.text();
  }));

test('oversized body: 413 before any signature or parsing work', () =>
  withServer(
    async (srv) => {
      const body = JSON.stringify({ padding: 'x'.repeat(2048) });
      const ts = String(Math.floor(Date.now() / 1000));
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-simprovider-timestamp': ts, 'x-simprovider-signature': signatureHeaderValue(TEST_SECRET, ts, body) },
        body,
      });
      assert.equal(res.status, 413);
      await res.text();
    },
    { maxBodyBytes: 1024 },
  ));

test('injected clock: request is judged against the server clock, not the sender', () =>
  withServer(
    async (srv) => {
      // The sender's clock is "now"; the server thinks it is an hour later.
      const r = await deliverEvent(srv.url, TEST_SECRET, makeEvent('payment.succeeded', ORDER));
      assert.equal(r.status, 400);
    },
    { nowSeconds: () => Math.floor(Date.now() / 1000) + 3600 },
  ));

test('streamed (chunked) body over the limit: 413 and the upload is cut off, not read to the end', () =>
  withServer(
    async (srv) => {
      const ts = String(Math.floor(Date.now() / 1000));
      const chunk = Buffer.alloc(16 * 1024, 0x61);
      const total = 4 * 1024 * 1024;
      const outcome = await new Promise<{ status?: number; written: number }>((resolve) => {
        let written = 0;
        let status: number | undefined;
        const req = request(srv.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-simprovider-timestamp': ts, 'x-simprovider-signature': 'sim1=' + 'A'.repeat(43) },
        });
        req.on('response', (res) => {
          status = res.statusCode;
          res.resume();
        });
        req.on('error', () => resolve({ status, written }));
        req.on('close', () => resolve({ status, written }));
        // Paced writes, like a slow uploader: the client keeps sending until
        // it sees a response or the server closes the connection.
        const pump = (): void => {
          if (status !== undefined || req.destroyed) return;
          if (written >= total) return void req.end();
          written += chunk.length;
          req.write(chunk);
          setTimeout(pump, 2);
        };
        pump();
      });
      assert.equal(outcome.status, 413);
      assert.ok(outcome.written < total, `upload was cut off (client wrote ${outcome.written} of ${total} bytes)`);
      assert.ok(srv.logs.every((l) => l.msg !== 'signature rejected'), 'no signature work on an oversized body');
      assert.equal(srv.store.countEvents(), 0);
    },
    { maxBodyBytes: 1024 },
  ));

test('repeated signature header is treated as missing, not joined into one value', () =>
  withServer(async (srv) => {
    const body = JSON.stringify(makeEvent('payment.succeeded', ORDER));
    const ts = String(Math.floor(Date.now() / 1000));
    const good = signatureHeaderValue(TEST_SECRET, ts, body);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(srv.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-simprovider-timestamp': ts, 'x-simprovider-signature': [good, good] },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(status, 400);
    assert.ok(srv.logs.some((l) => l.reason === 'missing_signature'));
    assert.equal(srv.store.countEvents(), 0);
  }));

test('createWebhookServer refuses an empty or short signing secret', () => {
  const store = storeWithOrder();
  for (const secret of ['', 'x', 'a'.repeat(31)]) {
    assert.throws(() => createWebhookServer({ store, secret }), /at least 32 bytes/);
  }
  assert.doesNotThrow(() => createWebhookServer({ store, secret: 'a'.repeat(32) }));
  store.close();
});

test('startup secret: unset -> random; set but empty or short -> refused; long enough -> used', () => {
  const generated = resolveSigningSecret(undefined);
  assert.ok(generated.ok && generated.source === 'generated' && generated.secret.length >= 32);
  for (const configured of ['', 'short-fake-value']) {
    const r = resolveSigningSecret(configured);
    assert.equal(r.ok, false);
    assert.ok(!r.ok && !r.error.includes(configured || '\u0000'), 'error never echoes the value');
  }
  const configured = 'c'.repeat(40);
  assert.deepEqual(resolveSigningSecret(configured), { ok: true, secret: configured, source: 'configured' });
});
