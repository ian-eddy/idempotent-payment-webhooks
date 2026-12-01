// Shared test helpers. Everything is offline: in-memory SQLite and a real
// HTTP server bound to 127.0.0.1 on an ephemeral port.

import type { AddressInfo } from 'node:net';
import { Store } from '../src/store.ts';
import { Processor } from '../src/processor.ts';
import { WEBHOOK_PATH, createWebhookServer } from '../src/server.ts';
import type { LogEntry } from '../src/server.ts';

/** Obviously fake, never a real provider key. Built at runtime and padded to the 32-byte minimum. */
export const TEST_SECRET = 'simprovider-test-secret-NOT-REAL-'.padEnd(40, '0');

export const ORDER = { id: 'ord_test_1', amount: 5000, currency: 'USD' };

export function storeWithOrder(order = ORDER): Store {
  const store = new Store(':memory:');
  store.createOrder(order.id, order.amount, order.currency);
  return store;
}

export interface TestServer {
  url: string;
  baseUrl: string;
  store: Store;
  logs: LogEntry[];
  close: () => Promise<void>;
}

export async function startServer(opts: { store?: Store; processor?: Processor; nowSeconds?: () => number; maxBodyBytes?: number } = {}): Promise<TestServer> {
  const store = opts.store ?? storeWithOrder();
  const logs: LogEntry[] = [];
  const server = createWebhookServer({
    store,
    secret: TEST_SECRET,
    processor: opts.processor,
    nowSeconds: opts.nowSeconds,
    maxBodyBytes: opts.maxBodyBytes,
    log: (e) => logs.push(e),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    url: `${baseUrl}${WEBHOOK_PATH}`,
    baseUrl,
    store,
    logs,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
