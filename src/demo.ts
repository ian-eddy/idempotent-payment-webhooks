// `npm run demo`: a narrated tour of every scenario, run against the real HTTP
// server on an ephemeral localhost port with an in-memory database. Each
// scenario checks its own expectations, and the process exits non-zero if any
// expectation fails, so the demo doubles as a smoke test.

import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Store } from './store.ts';
import { Processor } from './processor.ts';
import type { FaultPoint } from './processor.ts';
import { WEBHOOK_PATH, createWebhookServer } from './server.ts';
import { DEMO_ORDERS, seedDemoOrders } from './fixtures.ts';
import { deliver, deliverEvent, makeEvent } from './simulator.ts';
import type { DeliveryResult } from './simulator.ts';

interface Ctx {
  url: string;
  secret: string;
  store: Store;
  processor: Processor;
  armFault: (point: FaultPoint) => void;
  line: (text: string) => void;
}

interface Scenario {
  title: string;
  why: string;
  run: (ctx: Ctx) => Promise<Array<[string, boolean]>>;
}

function order(id: string) {
  const o = DEMO_ORDERS.find((d) => d.id === id);
  if (!o) throw new Error(`missing fixture ${id}`);
  return o;
}

function describe(r: DeliveryResult): string {
  const b = r.body;
  const detail = b.result ? `${String(b.result)}${b.reason ? ` (${String(b.reason)})` : ''}` : String(b.error);
  return `HTTP ${r.status} ${detail}`;
}

function money(minor: number, currency: string): string {
  return `${(minor / 100).toFixed(2)} ${currency}`;
}

function orderSummary(store: Store, id: string): string {
  const o = store.getOrder(id);
  if (!o) return 'missing';
  const ledger = store.ledgerFor(id);
  const entries = ledger.map((e) => `${e.kind} ${e.amount > 0 ? '+' : ''}${money(e.amount, e.currency)}`).join(', ');
  return `order ${o.status}; ledger [${entries || 'empty'}]`;
}

const SCENARIOS: Scenario[] = [
  {
    title: 'Happy path',
    why: 'A correctly signed payment.succeeded moves the order to paid and writes one ledger entry.',
    async run({ url, secret, store, processor, line }) {
      const r = await deliverEvent(url, secret, makeEvent('payment.succeeded', order('ord_demo_happy')));
      line(`payment.succeeded -> ${describe(r)}`);
      line(orderSummary(store, 'ord_demo_happy'));
      return [
        ['responds 200 processed', r.status === 200 && r.body.result === 'processed'],
        ['order is paid', store.getOrder('ord_demo_happy')?.status === 'paid'],
        ['exactly one ledger entry', store.ledgerFor('ord_demo_happy').length === 1],
        ['fulfillment allowed', processor.canFulfil('ord_demo_happy').ok],
      ];
    },
  },
  {
    title: 'Exact duplicate delivered 5 times',
    why: 'Providers deliver at-least-once. The event id PRIMARY KEY turns deliveries 2..5 into no-ops.',
    async run({ url, secret, store, line }) {
      const e = makeEvent('payment.succeeded', order('ord_demo_dupe'));
      const results: DeliveryResult[] = [];
      for (let i = 0; i < 5; i++) results.push(await deliverEvent(url, secret, e));
      line(`deliveries -> ${results.map((r) => `${r.status} ${String(r.body.result)}`).join(' | ')}`);
      line(orderSummary(store, 'ord_demo_dupe'));
      return [
        ['all five get 200', results.every((r) => r.status === 200)],
        ['first processed, rest duplicate', results[0].body.result === 'processed' && results.slice(1).every((r) => r.body.result === 'duplicate')],
        ['one ledger entry', store.ledgerFor('ord_demo_dupe').length === 1],
      ];
    },
  },
  {
    title: 'Parallel duplicates (10 requests at once)',
    why: 'Same event fired in parallel. Only one request applies it. (In this single process the requests are serialised; see test/concurrency.test.ts for real two-writer contention.)',
    async run({ url, secret, store, line }) {
      const e = makeEvent('payment.succeeded', order('ord_demo_burst'));
      const results = await Promise.all(Array.from({ length: 10 }, () => deliverEvent(url, secret, e)));
      const processed = results.filter((r) => r.body.result === 'processed').length;
      const dupes = results.filter((r) => r.body.result === 'duplicate').length;
      line(`10 parallel deliveries -> ${processed} processed, ${dupes} duplicate`);
      line(orderSummary(store, 'ord_demo_burst'));
      return [
        ['exactly one processed', processed === 1],
        ['nine duplicates', dupes === 9],
        ['one ledger entry', store.ledgerFor('ord_demo_burst').length === 1],
      ];
    },
  },
  {
    title: 'Refund arrives before its payment',
    why: 'Delivery order is not guaranteed. An early refund is stored as deferred, then applied when the payment lands.',
    async run({ url, secret, store, line }) {
      const o = order('ord_demo_early_refund');
      const now = Math.floor(Date.now() / 1000);
      const payment = makeEvent('payment.succeeded', o, { created: now - 30 });
      const refund = makeEvent('refund.succeeded', o, { amount: 2000, created: now - 10 });
      const r1 = await deliverEvent(url, secret, refund);
      line(`refund.succeeded (first) -> ${describe(r1)}`);
      line(orderSummary(store, o.id));
      const r2 = await deliverEvent(url, secret, payment);
      line(`payment.succeeded (second) -> ${describe(r2)}; applied deferred: ${JSON.stringify(r2.body.appliedDeferred)}`);
      line(orderSummary(store, o.id));
      return [
        ['refund accepted as 202 deferred', r1.status === 202 && r1.body.result === 'deferred'],
        ['payment applies the parked refund', Array.isArray(r2.body.appliedDeferred) && r2.body.appliedDeferred.includes(refund.id)],
        ['order partially_refunded', store.getOrder(o.id)?.status === 'partially_refunded'],
        ['ledger nets 30.00', store.ledgerFor(o.id).reduce((s, e) => s + e.amount, 0) === 3000],
      ];
    },
  },
  {
    title: 'Tampered body',
    why: 'The amount is edited after signing. HMAC over the raw bytes no longer matches.',
    async run({ url, secret, store, line }) {
      const body = JSON.stringify(makeEvent('payment.succeeded', order('ord_demo_rejects')));
      const r = await deliver(url, secret, body, { tamperedBody: body.replace('"amount":1000', '"amount":1') });
      line(`tampered payment -> ${describe(r)}`);
      return [
        ['400 invalid_signature', r.status === 400 && r.body.error === 'invalid_signature'],
        ['order untouched', store.getOrder('ord_demo_rejects')?.status === 'awaiting_payment'],
      ];
    },
  },
  {
    title: 'Wrong secret',
    why: 'A forger without the shared secret cannot produce a valid signature.',
    async run({ url, secret, line }) {
      const e = makeEvent('payment.succeeded', order('ord_demo_rejects'));
      const r = await deliverEvent(url, secret, e, { signWith: 'forger-guess-not-the-secret' });
      line(`forged payment -> ${describe(r)}`);
      return [['400 invalid_signature', r.status === 400 && r.body.error === 'invalid_signature']];
    },
  },
  {
    title: 'Stale timestamp (replay)',
    why: 'A genuine request captured and resent 10 minutes later falls outside the 5-minute window.',
    async run({ url, secret, line }) {
      const e = makeEvent('payment.succeeded', order('ord_demo_rejects'));
      const r = await deliverEvent(url, secret, e, { timestamp: Math.floor(Date.now() / 1000) - 600 });
      line(`10-minute-old payment -> ${describe(r)}`);
      return [['400 invalid_signature', r.status === 400]];
    },
  },
  {
    title: 'Unknown API version',
    why: 'Shapes we have not reviewed are rejected (and logged) rather than guessed at.',
    async run({ url, secret, store, line }) {
      const e = makeEvent('payment.succeeded', order('ord_demo_rejects'), { api_version: '2099-01-01' });
      const r = await deliverEvent(url, secret, e);
      line(`api_version 2099-01-01 -> ${describe(r)}`);
      return [
        ['400 unsupported_api_version', r.status === 400 && r.body.error === 'unsupported_api_version'],
        ['nothing recorded', store.getEvent(e.id) === undefined],
      ];
    },
  },
  {
    title: 'Amount mismatch',
    why: 'Provider says 1.00 was paid for a 25.00 order. Never mark it paid; flag it for a human.',
    async run({ url, secret, store, processor, line }) {
      const e = makeEvent('payment.succeeded', order('ord_demo_mismatch'), { amount: 100 });
      const r = await deliverEvent(url, secret, e);
      line(`underpayment -> ${describe(r)}`);
      line(orderSummary(store, 'ord_demo_mismatch'));
      return [
        ['200 flagged amount_mismatch', r.status === 200 && r.body.reason === 'amount_mismatch'],
        ['order needs_review', store.getOrder('ord_demo_mismatch')?.status === 'needs_review'],
        ['no ledger credit', store.ledgerFor('ord_demo_mismatch').length === 0],
        ['fulfillment blocked', !processor.canFulfil('ord_demo_mismatch').ok],
      ];
    },
  },
  {
    title: 'Wrong-currency payment, then a correct one',
    why: 'Money may have moved in the wrong currency. The order goes to review, so a later payment cannot quietly make it shippable.',
    async run({ url, secret, store, processor, line }) {
      const o = order('ord_demo_currency');
      const r1 = await deliverEvent(url, secret, makeEvent('payment.succeeded', o, { currency: 'EUR' }));
      line(`payment in EUR for a USD order -> ${describe(r1)}`);
      const r2 = await deliverEvent(url, secret, makeEvent('payment.succeeded', o));
      line(`later USD payment -> ${describe(r2)}`);
      line(orderSummary(store, o.id));
      return [
        ['first payment flagged currency_mismatch', r1.status === 200 && r1.body.reason === 'currency_mismatch'],
        ['second payment flagged, not applied', r2.body.result === 'flagged' && store.ledgerFor(o.id).length === 0],
        ['order needs_review, fulfillment blocked', store.getOrder(o.id)?.status === 'needs_review' && !processor.canFulfil(o.id).ok],
      ];
    },
  },
  {
    title: 'Chargeback after a full refund',
    why: 'A customer is refunded, then also opens a dispute. Recording both would take the money out twice; flag it instead.',
    async run({ url, secret, store, line }) {
      const o = order('ord_demo_refund_dispute');
      await deliverEvent(url, secret, makeEvent('payment.succeeded', o));
      const r1 = await deliverEvent(url, secret, makeEvent('refund.succeeded', o));
      line(`full refund -> ${describe(r1)}`);
      const r2 = await deliverEvent(url, secret, makeEvent('dispute.opened', o));
      line(`dispute.opened for the full amount -> ${describe(r2)}`);
      line(orderSummary(store, o.id));
      const net = store.ledgerFor(o.id).reduce((sum, e) => sum + e.amount, 0);
      return [
        ['refund processed', r1.body.result === 'processed'],
        ['dispute flagged refunds_and_disputes_exceed_payment', r2.status === 200 && r2.body.reason === 'refunds_and_disputes_exceed_payment'],
        ['no second reversal: ledger nets 0.00, not -60.00', net === 0],
      ];
    },
  },
  {
    title: 'Dispute blocks fulfillment',
    why: 'After a chargeback opens, the order must not ship even though it was paid.',
    async run({ url, secret, store, processor, line }) {
      const o = order('ord_demo_dispute');
      await deliverEvent(url, secret, makeEvent('payment.succeeded', o));
      line(`after payment: canFulfil = ${processor.canFulfil(o.id).ok}`);
      const r = await deliverEvent(url, secret, makeEvent('dispute.opened', o));
      line(`dispute.opened -> ${describe(r)}`);
      const check = processor.canFulfil(o.id);
      line(`after dispute: canFulfil = ${check.ok}${check.ok ? '' : ` (${check.reason})`}`);
      line(orderSummary(store, o.id));
      return [
        ['order disputed', store.getOrder(o.id)?.status === 'disputed'],
        ['fulfillment blocked', !check.ok],
      ];
    },
  },
  {
    title: 'Crash mid-transaction, then retry',
    why: 'A fault after the order update but before the ledger write. Everything rolls back; the retry succeeds once.',
    async run({ url, secret, store, armFault, line }) {
      const o = order('ord_demo_crash');
      const e = makeEvent('payment.succeeded', o);
      armFault('after_order_update');
      const r1 = await deliverEvent(url, secret, e);
      line(`first delivery (crash injected) -> ${describe(r1)}`);
      const cleanAfterCrash =
        store.getOrder(o.id)?.status === 'awaiting_payment' && store.ledgerFor(o.id).length === 0 && store.getEvent(e.id) === undefined;
      line(`${orderSummary(store, o.id)}; event recorded: ${store.getEvent(e.id) !== undefined}`);
      const r2 = await deliverEvent(url, secret, e);
      line(`provider retry -> ${describe(r2)}`);
      const r3 = await deliverEvent(url, secret, e);
      line(`another retry -> ${describe(r3)}`);
      line(orderSummary(store, o.id));
      return [
        ['crash returns 500 so the provider retries', r1.status === 500],
        ['no partial state after crash', cleanAfterCrash],
        ['retry is processed normally', r2.status === 200 && r2.body.result === 'processed'],
        ['later retry is a duplicate', r3.body.result === 'duplicate'],
        ['exactly one ledger entry', store.ledgerFor(o.id).length === 1],
      ];
    },
  },
];

export interface DemoResult {
  scenarios: number;
  checks: number;
  failures: string[];
}

export async function runDemo(write: (text: string) => void = (t) => console.log(t)): Promise<DemoResult> {
  const store = new Store(':memory:');
  seedDemoOrders(store);
  let armed: FaultPoint | null = null;
  const processor = new Processor(store, {
    faultInjector: (point) => {
      if (point === armed) {
        armed = null; // one-shot: only the first delivery crashes
        throw new Error(`injected fault at ${point}`);
      }
    },
  });
  // Random per run and never printed: the demo has no fixed secret to leak.
  const secret = randomBytes(32).toString('base64url');
  const server = createWebhookServer({ store, secret, processor });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}${WEBHOOK_PATH}`;

  const failures: string[] = [];
  let checks = 0;
  write(`SimProvider webhook receiver demo (fictional provider, synthetic data, educational simulation)`);
  write(`Server: ${url}  |  DB: in-memory SQLite  |  secret: random, not shown\n`);

  try {
    for (const [i, s] of SCENARIOS.entries()) {
      write(`[${i + 1}/${SCENARIOS.length}] ${s.title}`);
      write(`    ${s.why}`);
      const results = await s.run({
        url,
        secret,
        store,
        processor,
        armFault: (p) => {
          armed = p;
        },
        line: (t) => write(`    > ${t}`),
      });
      for (const [label, ok] of results) {
        checks++;
        write(`    ${ok ? 'PASS' : 'FAIL'} ${label}`);
        if (!ok) failures.push(`${s.title}: ${label}`);
      }
      write('');
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }

  write(
    failures.length === 0
      ? `All ${SCENARIOS.length} scenarios behaved as expected (${checks} checks).`
      : `${failures.length} of ${checks} checks FAILED:\n  ${failures.join('\n  ')}`,
  );
  return { scenarios: SCENARIOS.length, checks, failures };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runDemo().then((r) => {
    if (r.failures.length > 0) process.exitCode = 1;
  });
}
