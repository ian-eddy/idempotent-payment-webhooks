// Plays the part of the SimProvider provider: builds events, signs them and POSTs
// them, including the misbehaviour real providers and attackers produce
// (duplicates, reordering, tampering, stale timestamps, concurrent bursts).
//
// Library use: the demo and tests import makeEvent / deliver.
// CLI use (against `npm start`, with SIMPROVIDER_WEBHOOK_SECRET set in both shells):
//   node src/simulator.ts <normal|duplicate|reordered|tampered|stale|burst|all> [--url URL]

import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, signatureHeaderValue } from './signing.ts';
import { SUPPORTED_API_VERSIONS } from './schema.ts';
import type { SimProviderEvent } from './schema.ts';
import { DEMO_ORDERS } from './fixtures.ts';
import type { DemoOrder } from './fixtures.ts';

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString('hex')}`;
}

export function makeEvent(
  type: string,
  order: { id: string; amount: number; currency: string },
  overrides: { amount?: number; currency?: string; created?: number; api_version?: string; id?: string } = {},
): SimProviderEvent {
  const objectPrefix = type.startsWith('refund') ? 're' : type.startsWith('dispute') ? 'dp' : 'py';
  return {
    id: overrides.id ?? newId('evt'),
    type,
    api_version: overrides.api_version ?? SUPPORTED_API_VERSIONS[0],
    created: overrides.created ?? Math.floor(Date.now() / 1000),
    data: {
      object_id: newId(objectPrefix),
      order_id: order.id,
      amount: overrides.amount ?? order.amount,
      currency: overrides.currency ?? order.currency,
    },
  };
}

export interface DeliverOptions {
  /** Unix seconds to sign with (default: now). */
  timestamp?: number;
  /** Sign with this secret instead (to simulate a forger who guessed wrong). */
  signWith?: string;
  /** Replace the body AFTER signing (to simulate in-flight tampering). */
  tamperedBody?: string;
}

export interface DeliveryResult {
  status: number;
  body: Record<string, unknown>;
}

/** Sign and POST one raw body. The body string is sent byte-for-byte as signed. */
export async function deliver(url: string, secret: string, body: string, options: DeliverOptions = {}): Promise<DeliveryResult> {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const signature = signatureHeaderValue(options.signWith ?? secret, timestamp, body);
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: signature },
    body: options.tamperedBody ?? body,
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

export function deliverEvent(url: string, secret: string, event: SimProviderEvent, options: DeliverOptions = {}): Promise<DeliveryResult> {
  return deliver(url, secret, JSON.stringify(event), options);
}

// ---- CLI ----

type Scenario = (url: string, secret: string) => Promise<void>;

function order(id: string): DemoOrder {
  const found = DEMO_ORDERS.find((o) => o.id === id);
  if (!found) throw new Error(`fixture ${id} missing`);
  return found;
}

function show(label: string, r: DeliveryResult): void {
  console.log(`  ${label.padEnd(28)} -> HTTP ${r.status} ${JSON.stringify(r.body)}`);
}

const SCENARIOS: Record<string, Scenario> = {
  async normal(url, secret) {
    show('payment.succeeded', await deliverEvent(url, secret, makeEvent('payment.succeeded', order('ord_demo_happy'))));
  },
  async duplicate(url, secret) {
    const e = makeEvent('payment.succeeded', order('ord_demo_dupe'));
    for (let i = 1; i <= 3; i++) show(`same event, delivery ${i}`, await deliverEvent(url, secret, e));
  },
  async reordered(url, secret) {
    const o = order('ord_demo_early_refund');
    const payment = makeEvent('payment.succeeded', o, { created: Math.floor(Date.now() / 1000) - 10 });
    const refund = makeEvent('refund.succeeded', o, { amount: 1000 });
    show('refund (arrives first)', await deliverEvent(url, secret, refund));
    show('payment (arrives second)', await deliverEvent(url, secret, payment));
  },
  async tampered(url, secret) {
    const body = JSON.stringify(makeEvent('payment.succeeded', order('ord_demo_rejects')));
    show('tampered amount', await deliver(url, secret, body, { tamperedBody: body.replace('"amount":1000', '"amount":1') }));
  },
  async stale(url, secret) {
    const e = makeEvent('payment.succeeded', order('ord_demo_rejects'));
    show('signed 10 minutes ago', await deliverEvent(url, secret, e, { timestamp: Math.floor(Date.now() / 1000) - 600 }));
  },
  async burst(url, secret) {
    const e = makeEvent('payment.succeeded', order('ord_demo_burst'));
    const results = await Promise.all(Array.from({ length: 10 }, () => deliverEvent(url, secret, e)));
    const tally: Record<string, number> = {};
    for (const r of results) {
      const key = `${r.status} ${String(r.body.result ?? r.body.error)}`;
      tally[key] = (tally[key] ?? 0) + 1;
    }
    console.log(`  10 concurrent copies -> ${JSON.stringify(tally)}`);
  },
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const name = args[0] ?? 'all';
  const urlFlag = args.indexOf('--url');
  const url = urlFlag >= 0 ? args[urlFlag + 1] : 'http://127.0.0.1:3000/webhooks/simprovider';
  const secret = process.env.SIMPROVIDER_WEBHOOK_SECRET;
  if (!secret) {
    console.error('Set SIMPROVIDER_WEBHOOK_SECRET (the same value the server was started with).');
    process.exit(2);
  }
  const names = name === 'all' ? Object.keys(SCENARIOS) : [name];
  for (const n of names) {
    const scenario = SCENARIOS[n];
    if (!scenario) {
      console.error(`Unknown scenario "${n}". Choose: ${Object.keys(SCENARIOS).join(', ')}, all`);
      process.exit(2);
    }
    console.log(`# ${n}`);
    await scenario(url, secret);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
