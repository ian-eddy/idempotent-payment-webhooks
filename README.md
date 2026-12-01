# Idempotent Payment Webhooks

A small, runnable webhook receiver for a **fictional** payment provider ("SimProvider", invented for this demo) that is designed to handle events that are duplicated, delivered concurrently, reordered, replayed, forged, or interrupted by a crash halfway through processing.

> **Educational simulation, not a production-ready financial integration.** It shows patterns and the controls behind them, with tests for the behaviour described here. It has not been audited and talks to no real provider. Statements here describe controls and tested behaviour, not guarantees. See [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

Independently written demonstration; fictional provider; synthetic data.

## What it shows

1. **Signature verification.** HMAC-SHA256 over `timestamp + "." + rawBody`, compared in constant time. The body is verified as raw bytes before it is parsed.
2. **Replay window.** Timestamps more than 5 minutes from the server clock, in either direction, are rejected.
3. **API-version allow-list.** Exact match; unknown versions are rejected and logged.
4. **Idempotency by event id.** The event id is a PRIMARY KEY, inserted first (`INSERT ... ON CONFLICT DO NOTHING`) inside a write-locked transaction. Duplicates return 200 with no side effects. Tests cover sequential duplicates, parallel HTTP duplicates, and two SQLite connections writing the same event id at the same time (see [What the concurrency tests show](#what-the-concurrency-tests-show)).
5. **Atomic side effects.** Event record, order state and ledger entry commit in one SQLite transaction. Fault-injection tests crash the processor at each of four instrumented points (and during deferred replay); in each case nothing is left behind and the retry is applied once.
6. **Out-of-order events.** A refund or dispute that arrives before its payment is parked as `deferred` and applied when the payment commits.
7. **Payment-safety rules.** Amount and currency must match the order. A payment that does not match moves the order to `needs_review`, so a later payment cannot make it shippable without a human. Refunds and disputes together may not exceed the amount paid (for example, a chargeback on a fully refunded order is flagged and creates no second reversal). Second payments and unknown orders are flagged. Refunds and disputes block fulfillment.
8. **HTTP semantics.** 2xx only when the event is processed or safely recorded; 400 when a retry of the same signed request cannot succeed; 5xx on transient failure so the provider retries.

## Quick start

Requires Node 24 or later. There are no runtime dependencies, so there is nothing to install.

```sh
npm run demo        # narrated run of 13 scenarios (or: node src/demo.ts)
npm test            # 85 tests, offline, about 3 seconds (node --test)
```

Optional:

```sh
npm install && npm run typecheck   # tsc --noEmit (typescript and @types/node are dev-only)

# Run the server and drive it with the simulator in a second shell.
# Both shells need the same SIMPROVIDER_WEBHOOK_SECRET (at least 32 bytes); if it is
# unset, the server generates a random one and does not print it. If it is set but
# empty or shorter than 32 bytes, the server refuses to start.
npm start                         # http://127.0.0.1:3000/webhooks/simprovider
npm run simulate -- all           # or: normal | duplicate | reordered | tampered | stale | burst
```

## How it works

```
POST /webhooks/simprovider
  -> content type and size checks          (415 / 413, connection closed at 64 KiB)
  -> verify signature over raw bytes       (400 invalid_signature)
  -> check timestamp window                (400 invalid_signature)
  -> parse + validate JSON                 (400 invalid_payload)
  -> API version allow-list                (400 unsupported_api_version)
  -> BEGIN IMMEDIATE
       INSERT event id ON CONFLICT DO NOTHING   -> already there? 200 duplicate
       apply state change + ledger entry
       replay deferred events (for payments)
       record final event status
     COMMIT                                -> 200 processed / flagged / ignored, 202 deferred
     (any error -> ROLLBACK)               -> 500, or 503 if the database is locked
```

| Module | Role |
|---|---|
| `src/signing.ts` | Sign, verify, replay window |
| `src/schema.ts` | Event types and strict validation |
| `src/store.ts` | SQLite schema and transactions |
| `src/processor.ts` | Idempotency, state machine, deferral, fault points |
| `src/server.ts` | HTTP endpoint and status-code mapping |
| `src/simulator.ts` | The fake provider (and attacker) |
| `src/demo.ts` | Narrated scenarios |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the sequence diagram and order state machine, and [docs/SECURITY.md](docs/SECURITY.md) for the threat model.

## Example output

Abridged from `npm run demo` (event ids are random per run):

```
[2/13] Exact duplicate delivered 5 times
    Providers deliver at-least-once. The event id PRIMARY KEY turns deliveries 2..5 into no-ops.
    > deliveries -> 200 processed | 200 duplicate | 200 duplicate | 200 duplicate | 200 duplicate
    > order paid; ledger [payment +15.00 USD]
    PASS all five get 200
    PASS first processed, rest duplicate
    PASS one ledger entry

[4/13] Refund arrives before its payment
    Delivery order is not guaranteed. An early refund is stored as deferred, then applied when the payment lands.
    > refund.succeeded (first) -> HTTP 202 deferred (payment_not_yet_received)
    > order awaiting_payment; ledger [empty]
    > payment.succeeded (second) -> HTTP 200 processed; applied deferred: ["evt_c3e98b40627af6bac3"]
    > order partially_refunded; ledger [payment +50.00 EUR, refund -20.00 EUR]
    PASS refund accepted as 202 deferred
    ...

[13/13] Crash mid-transaction, then retry
    A fault after the order update but before the ledger write. Everything rolls back; the retry succeeds once.
    > first delivery (crash injected) -> HTTP 500 processing_failed
    > order awaiting_payment; ledger [empty]; event recorded: false
    > provider retry -> HTTP 200 processed
    > another retry -> HTTP 200 duplicate
    > order paid; ledger [payment +30.00 USD]
    PASS crash returns 500 so the provider retries
    ...

All 13 scenarios behaved as expected (37 checks).
```

The 13 scenarios: happy path; exact duplicate x5; 10 parallel duplicates; refund before payment; tampered body; wrong secret; stale timestamp; unknown API version; amount mismatch; wrong-currency payment then a correct one; chargeback after a full refund; dispute blocks fulfillment; crash mid-transaction then retry.

## Tests

`npm test` runs 85 tests with `node --test`, all offline:

| File | Covers |
|---|---|
| `test/signing.test.ts` | HMAC, raw-body sensitivity, header parsing, replay window edges |
| `test/schema.test.ts` | Validation of every field, API-version allow-list |
| `test/processor.test.ts` | State machine, idempotency, deferral ordering, ledger rules (including refund + dispute limits and flagged-payment follow-ups), fulfillment |
| `test/faults.test.ts` | Crash at each of four points mid-transaction, crash during deferred replay, lock contention (503 then retry) |
| `test/concurrency.test.ts` | Two SQLite connections to one on-disk file (one in a worker thread): write lock taken at `BEGIN`, insert-first contract under a concurrent insert, two processor instances handling the same event |
| `test/http.test.ts` | Real HTTP server on an ephemeral port: every scenario, 25 parallel duplicates, parallel over-refund attempt, 404/405/413/415, streamed oversized body cut off, repeated signature header, minimum secret length |
| `test/demo.test.ts` | The narrated demo runs with every check passing |

## What the concurrency tests show

Inside one Node process, `node:sqlite` is synchronous, so two HTTP requests can never interleave inside a transaction. The parallel-request tests and demo scenario 3 therefore exercise the HTTP path, but on their own they cannot tell insert-first from a "check, then act" implementation.

`test/concurrency.test.ts` covers that gap with two connections to the same on-disk SQLite file, one of them in a worker thread. The worker writes the event row and holds the write lock without committing, while the main thread runs its own insert. These tests fail if `insertEventIfNew` is rewritten as "SELECT, then plain INSERT", or if the transaction uses a plain `BEGIN` instead of `BEGIN IMMEDIATE`.

What they do not show: behaviour across machines, on Postgres, or under sustained load. The protection rests on the PRIMARY KEY with `ON CONFLICT DO NOTHING` and on the write lock, and the tests show those controls doing their job in the cases above. More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#why-insert-first).

## Configuration

| Variable | Purpose |
|---|---|
| `SIMPROVIDER_WEBHOOK_SECRET` | Shared signing secret for `npm start` and `npm run simulate`, at least 32 bytes. If unset, the server generates a random one. If set but empty or short, it refuses to start. |
| `PORT` | Server port for `npm start` (default 3000). |

## Limitations

Educational simulation. Fictional provider format; single-node SQLite in memory (production would use Postgres with the same unique-constraint pattern); one process; no outbound queue or downstream retries; deferred events never expire; unsupported API versions are rejected and not stored; one signing secret with no rotation; not audited and not production code. Details in [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## About this project

Independently written demonstration; fictional provider; synthetic data. No real businesses, people or keys are involved.

Built with human direction and AI coding assistance.

## License

Released under the MIT License. See [LICENSE](LICENSE).
