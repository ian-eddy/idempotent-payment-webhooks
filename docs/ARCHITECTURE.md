# Architecture

This is an educational simulation of a webhook receiver for a fictional provider, not a production-ready financial integration. The design notes below explain the controls it uses and what its tests show.

## Modules

| File | Responsibility | Depends on |
|---|---|---|
| `src/signing.ts` | HMAC-SHA256 signing and verification over `timestamp.rawBody`; 5-minute replay window; constant-time compare | `node:crypto` |
| `src/schema.ts` | Event types, strict hand-written validation, API-version allow-list | none |
| `src/store.ts` | SQLite schema (orders, events, ledger) and the transaction helper | `node:sqlite` |
| `src/processor.ts` | Idempotency, order state machine, deferral of early events, fault points | schema, store |
| `src/server.ts` | `POST /webhooks/simprovider`, `GET /health`; maps outcomes to HTTP status codes | signing, schema, processor, store |
| `src/simulator.ts` | Plays the provider: builds, signs and sends events (normal and hostile) | signing, schema |
| `src/fixtures.ts` | Synthetic demo orders | store |
| `src/demo.ts` | Narrated run of every scenario against a real server on an ephemeral port | all of the above |

Each layer trusts only what the layer before it has proven: the server does not parse a body until its signature checks out, and the processor never sees an event that has not passed validation and the version check.

## Request flow

```mermaid
sequenceDiagram
    autonumber
    participant P as SimProvider (simulator)
    participant H as server.ts
    participant V as signing.ts / schema.ts
    participant R as processor.ts
    participant D as SQLite

    P->>H: POST /webhooks/simprovider (raw body + X-SimProvider-Timestamp + X-SimProvider-Signature)
    H->>H: content-type is JSON? body <= 64 KiB? (else 415 / 413 + close)
    H->>V: verify HMAC over timestamp + "." + raw bytes, then 5-minute window
    alt signature bad or stale
        V-->>H: reason (logged only)
        H-->>P: 400 invalid_signature
    end
    H->>V: parse JSON, validate fields, check api_version allow-list
    alt invalid or unknown version
        H-->>P: 400 invalid_payload / unsupported_api_version
    end
    H->>R: handleEvent(event)
    R->>D: BEGIN IMMEDIATE
    R->>D: INSERT INTO events ... ON CONFLICT (id) DO NOTHING
    alt id already present
        R->>D: COMMIT (nothing written)
        H-->>P: 200 duplicate
    else new event
        R->>D: UPDATE orders (state change)
        R->>D: INSERT INTO ledger (UNIQUE event_id)
        R->>D: replay deferred events for this order (payments only)
        R->>D: UPDATE events SET status = final
        R->>D: COMMIT
        H-->>P: 200 processed / flagged / ignored, or 202 deferred
    end
    Note over R,D: Any throw before COMMIT -> ROLLBACK of every step,<br/>including the event-id row. Server answers 500/503 so the provider retries.
```

## Order state machine

```mermaid
stateDiagram-v2
    [*] --> awaiting_payment: order created at checkout
    awaiting_payment --> paid: payment.succeeded (amount and currency match)
    awaiting_payment --> needs_review: payment.succeeded (amount or currency mismatch)
    needs_review --> needs_review: any later payment (flagged, not applied)
    awaiting_payment --> awaiting_payment: refund / dispute arrives early (event deferred)
    paid --> partially_refunded: refund.succeeded (less than paid)
    paid --> refunded: refund.succeeded (total equals paid)
    partially_refunded --> partially_refunded: further partial refund
    partially_refunded --> refunded: refunds reach amount paid
    paid --> disputed: dispute.opened
    partially_refunded --> disputed: dispute.opened (refunds + dispute <= paid)
    disputed --> disputed: refund.succeeded (refunds + dispute <= paid; stays disputed)
    needs_review --> [*]: human decision (out of scope)
```

Only `paid` allows fulfillment (`Processor.canFulfil`). Everything else, including any refund, blocks shipping.

Rules the diagram does not show:

- **A payment that cannot be applied** (wrong amount or wrong currency) moves the order to `needs_review`. Any later payment for that order is flagged (`payment_for_needs_review_order`) and not applied, so it cannot make the order shippable. Deferred refunds and disputes for that order stay deferred.
- **Refunds and disputes share one limit.** `refunded_amount + disputed_amount + new amount` may not exceed `paid_amount`. A chargeback on a fully refunded order, or a refund on top of a full dispute, is flagged (`refunds_and_disputes_exceed_payment`). No second reversal is written, so the ledger for the order does not go below zero. The order keeps its current, already unshippable, status; a human reconciles the flagged event.
- **Refunds and disputes in the wrong currency** are flagged without changing the order.

Events that cannot be applied safely are never silently dropped. They are recorded with a status:

| Event status | Meaning | HTTP |
|---|---|---|
| `processed` | Side effects committed | 200 |
| `deferred` | Arrived before its payment; parked, replayed when the payment commits | 202 |
| `flagged` | Authentic but unsafe to apply automatically (amount or currency mismatch, unknown order, second payment, payment for an order in review, over-refund, refunds plus disputes over the amount paid, second dispute); needs a human | 200 |
| `ignored` | Authentic, well-formed, but an event type this receiver does not act on | 200 |

A duplicate delivery does not get a row of its own; it is answered from the existing row with `200 duplicate`.

When a payment replays deferred events, its response lists them in two fields: `appliedDeferred` (applied) and `flaggedDeferred` (replayed but flagged, for example an early refund that would exceed the payment).

## Why insert-first

The common bug is "check, then act": `SELECT` to see whether the event was seen, then process it, then record it. Two concurrent deliveries can both pass the check. Here the event-id insert is the first write, the PRIMARY KEY makes the second insert a no-op, and the whole unit commits or rolls back together. If processing crashes, the event-id row disappears with everything else, so the retry is not wrongly treated as a duplicate.

Two controls work together:

1. **`BEGIN IMMEDIATE`** takes SQLite's write lock when the transaction starts, so a second connection waits (or gets `SQLITE_BUSY`, answered with 503) instead of working from a stale read.
2. **The PRIMARY KEY with `ON CONFLICT DO NOTHING`** makes "insert if new" one atomic statement. If another writer committed the same id first, the insert writes nothing and reports zero changes; it does not depend on an earlier read.

### What the tests show, and what they do not

- **Single process.** `node:sqlite` is synchronous and the server runs on one event loop, so in-process requests are serialised: one transaction finishes before the next begins. The "25 parallel requests" HTTP test and demo scenario 3 therefore exercise the HTTP path. They would pass even with a check-then-act bug, so they are not evidence for the database controls.
- **Two writers.** `test/concurrency.test.ts` opens two connections to the same on-disk file, one in a worker thread. The worker writes the event row and holds the write lock, uncommitted, while the main thread runs its own check and insert. A "SELECT, then plain INSERT" version sees no row, waits for the lock, then hits the PRIMARY KEY and throws; the test fails. Another test checks that `Store.transaction()` holds the write lock before its first statement, so replacing `BEGIN IMMEDIATE` with `BEGIN` also fails. A third runs two `Processor` instances on the same event and checks one result is `processed`, the other `duplicate`, with one ledger entry.
- **Lock contention at the HTTP layer.** `test/faults.test.ts` holds the lock from another connection and checks the 503 + `Retry-After` path, then a successful retry.
- **Not shown.** Multiple machines, Postgres, network partitions, sustained load, or timing beyond these specific interleavings. A multi-instance deployment on Postgres would rely on the same unique-constraint pattern, but this repository does not test one.

## Ledger

The ledger is append-only and signed: `payment` is positive, `refund` and `dispute_hold` are negative. `ledger.event_id` is UNIQUE, so even a logic bug cannot write two entries for one event. Amounts are integer minor units.
