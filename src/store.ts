// Persistence on node:sqlite (synchronous, built into Node 24).
//
// The important design points live in the schema, not in application code:
// - events.id is the PRIMARY KEY. The database, not an "if seen before" check
//   in memory, is what enforces that an event id is processed at most once
//   (together with BEGIN IMMEDIATE; see test/concurrency.test.ts).
// - ledger.event_id is UNIQUE, a second line of defence: even a logic bug
//   cannot write two ledger entries for one event.
// - Money is INTEGER minor units, with CHECK constraints on states and signs.
//
// A production system would use Postgres with the same unique-constraint
// pattern (INSERT ... ON CONFLICT DO NOTHING inside a transaction).

import { DatabaseSync } from 'node:sqlite';

export type OrderStatus = 'awaiting_payment' | 'paid' | 'partially_refunded' | 'refunded' | 'disputed' | 'needs_review';

export interface Order {
  id: string;
  amount: number;
  currency: string;
  status: OrderStatus;
  paid_amount: number;
  refunded_amount: number;
  disputed_amount: number;
}

/** 'received' only exists inside an open transaction; committed rows always have a final status. */
export type EventStatus = 'received' | 'processed' | 'deferred' | 'ignored' | 'flagged';

export interface EventRecord {
  id: string;
  type: string;
  order_id: string;
  created: number;
  status: EventStatus;
  detail: string | null;
  payload: string;
  received_at: number;
}

export type LedgerKind = 'payment' | 'refund' | 'dispute_hold';

export interface LedgerEntry {
  id: number;
  event_id: string;
  order_id: string;
  kind: LedgerKind;
  /** Signed: money in is positive, money out or held is negative. */
  amount: number;
  currency: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
  id               TEXT PRIMARY KEY,
  amount           INTEGER NOT NULL CHECK (amount > 0),
  currency         TEXT    NOT NULL,
  status           TEXT    NOT NULL CHECK (status IN
                     ('awaiting_payment','paid','partially_refunded','refunded','disputed','needs_review')),
  paid_amount      INTEGER NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  refunded_amount  INTEGER NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  disputed_amount  INTEGER NOT NULL DEFAULT 0 CHECK (disputed_amount >= 0)
);

CREATE TABLE IF NOT EXISTS events (
  id           TEXT PRIMARY KEY,
  type         TEXT    NOT NULL,
  order_id     TEXT    NOT NULL,
  created      INTEGER NOT NULL,
  status       TEXT    NOT NULL CHECK (status IN ('received','processed','deferred','ignored','flagged')),
  detail       TEXT,
  payload      TEXT    NOT NULL,
  received_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_deferred_by_order ON events (order_id, status, created);

CREATE TABLE IF NOT EXISTS ledger (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id  TEXT    NOT NULL UNIQUE REFERENCES events (id),
  order_id  TEXT    NOT NULL REFERENCES orders (id),
  kind      TEXT    NOT NULL CHECK (kind IN ('payment','refund','dispute_hold')),
  amount    INTEGER NOT NULL CHECK (amount <> 0),
  currency  TEXT    NOT NULL
);
`;

export interface StoreOptions {
  /** How long to wait for another connection's write lock before failing (ms). */
  busyTimeoutMs?: number;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string = ':memory:', options: StoreOptions = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.busyTimeoutMs ?? 2000))};`);
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
  }

  /**
   * Run fn inside one write transaction. BEGIN IMMEDIATE takes the write lock
   * up front, so two connections cannot both read "not seen yet" and then both
   * write. Any throw rolls back every statement made inside fn.
   */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---- orders ----

  createOrder(id: string, amount: number, currency: string): void {
    this.db
      .prepare(`INSERT INTO orders (id, amount, currency, status) VALUES (?, ?, ?, 'awaiting_payment')`)
      .run(id, amount, currency);
  }

  getOrder(id: string): Order | undefined {
    const row = this.db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    return row as Order | undefined;
  }

  updateOrder(id: string, changes: Partial<Omit<Order, 'id' | 'amount' | 'currency'>>): void {
    // Column names come from a fixed allow-list, never from input, so building
    // the SET clause is safe; values are always bound parameters.
    const allowed = ['status', 'paid_amount', 'refunded_amount', 'disputed_amount'] as const;
    const cols: string[] = [];
    const values: (string | number)[] = [];
    for (const col of allowed) {
      const v = changes[col];
      if (v !== undefined) {
        cols.push(`${col} = ?`);
        values.push(v);
      }
    }
    if (cols.length === 0) return;
    this.db.prepare(`UPDATE orders SET ${cols.join(', ')} WHERE id = ?`).run(...values, id);
  }

  // ---- events ----

  /** Insert-first idempotency: returns false (and writes nothing) if the id already exists. */
  insertEventIfNew(rec: Omit<EventRecord, 'status' | 'detail'>): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO events (id, type, order_id, created, status, detail, payload, received_at)
         VALUES (?, ?, ?, ?, 'received', NULL, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .run(rec.id, rec.type, rec.order_id, rec.created, rec.payload, rec.received_at);
    return Number(result.changes) === 1;
  }

  setEventStatus(id: string, status: EventStatus, detail: string | null): void {
    this.db.prepare('UPDATE events SET status = ?, detail = ? WHERE id = ?').run(status, detail, id);
  }

  getEvent(id: string): EventRecord | undefined {
    return this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRecord | undefined;
  }

  /** Deferred events for an order, oldest provider timestamp first (id breaks ties deterministically). */
  deferredEventsFor(orderId: string): EventRecord[] {
    return this.db
      .prepare(`SELECT * FROM events WHERE order_id = ? AND status = 'deferred' ORDER BY created, id`)
      .all(orderId) as unknown as EventRecord[];
  }

  countEvents(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number };
    return Number(row.n);
  }

  // ---- ledger ----

  addLedgerEntry(entry: Omit<LedgerEntry, 'id'>): void {
    this.db
      .prepare('INSERT INTO ledger (event_id, order_id, kind, amount, currency) VALUES (?, ?, ?, ?, ?)')
      .run(entry.event_id, entry.order_id, entry.kind, entry.amount, entry.currency);
  }

  ledgerFor(orderId: string): LedgerEntry[] {
    return this.db.prepare('SELECT * FROM ledger WHERE order_id = ? ORDER BY id').all(orderId) as unknown as LedgerEntry[];
  }

  countLedgerEntries(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM ledger').get() as { n: number };
    return Number(row.n);
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}
