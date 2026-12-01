// Synthetic orders used by the standalone server, the simulator CLI and the
// demo. Ids and amounts are made up; there is no real shop behind them.

import type { Store } from './store.ts';

export interface DemoOrder {
  id: string;
  amount: number;
  currency: string;
}

export const DEMO_ORDERS: readonly DemoOrder[] = [
  { id: 'ord_demo_happy', amount: 4200, currency: 'USD' },
  { id: 'ord_demo_dupe', amount: 1500, currency: 'USD' },
  { id: 'ord_demo_burst', amount: 9900, currency: 'USD' },
  { id: 'ord_demo_early_refund', amount: 5000, currency: 'EUR' },
  { id: 'ord_demo_mismatch', amount: 2500, currency: 'USD' },
  { id: 'ord_demo_dispute', amount: 7500, currency: 'GBP' },
  { id: 'ord_demo_crash', amount: 3000, currency: 'USD' },
  { id: 'ord_demo_rejects', amount: 1000, currency: 'USD' },
  { id: 'ord_demo_currency', amount: 2000, currency: 'USD' },
  { id: 'ord_demo_refund_dispute', amount: 6000, currency: 'USD' },
];

export function seedDemoOrders(store: Store): void {
  for (const o of DEMO_ORDERS) store.createOrder(o.id, o.amount, o.currency);
}
