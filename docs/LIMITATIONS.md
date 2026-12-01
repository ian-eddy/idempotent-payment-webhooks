# Limitations

This repository is an **educational simulation**, not a production-ready financial integration and not production code. It demonstrates patterns and the controls behind them; its tests show specific behaviour, not general guarantees.

## Scope

- **Fictional provider.** "SimProvider" (any resemblance to a real company is unintended), its headers (`X-SimProvider-Timestamp`, `X-SimProvider-Signature: sim1=...`) and its event shapes are invented. A real integration must follow the real provider's documented format and use its official verification library where one exists.
- **Synthetic data only.** Orders, amounts and ids are made up.
- **Three event types.** `payment.succeeded`, `refund.succeeded`, `dispute.opened`. Others are recorded and ignored. There is no dispute resolution (won/lost), payment failure, or partial capture.
- **Orders are pre-seeded.** There is no checkout API; the demo and server seed fixture orders at startup.

## Storage and scale

- **Single-node SQLite, in memory by default.** Production would use Postgres (or similar) with the same unique-constraint pattern: `INSERT ... ON CONFLICT DO NOTHING` inside a transaction, with a unique index on the event id. That pattern covers event-id idempotency only. The order-level rules (the shared refund + dispute limit, flagging a second payment, replaying deferred events) rely here on SQLite's database-wide write lock (`BEGIN IMMEDIATE`) serialising every event; on Postgres, two different events for the same order could read the same totals, so a port would also need a row lock on the order (`SELECT ... FOR UPDATE`) or SERIALIZABLE isolation.
- **One process.** `node:sqlite` is synchronous, so in-process requests are serialised by the event loop; parallel HTTP requests in one process do not test database contention. Two-writer tests (two connections to one file, one in a worker thread) check the insert-first contract and the write lock under specific interleavings. Multi-instance and multi-machine behaviour is reasoned about, not tested, and nothing is load-tested.
- **Atomicity is per event, per database.** One SQLite transaction covers the event row, order update, ledger entry and any deferred replay. Nothing outside that database (emails, shipping, other services) is covered.
- **No outbound queue.** Downstream work (emails, shipping, accounting exports) is not modelled. A real system would write an outbox row in the same transaction and deliver it separately with its own retries.
- **No retry scheduler for the provider side.** The simulator does not implement exponential backoff; tests and the demo retry explicitly.

## Behaviour

- **Deferred events never expire** and nothing alerts on them. Deferred events for an order in `needs_review` stay deferred.
- **Unsupported API versions are rejected, not stored.** They get `400 unsupported_api_version` and appear only in logs. If support is added later, a provider retry would succeed, but providers usually stop retrying on 4xx, so those events are effectively dropped. An alternative is to store them as flagged and return 200; this demo chose the simpler rejection.
- **Refund and dispute amounts share one limit** (refunds + disputes <= amount paid). An event that would cross it is flagged, not applied, even if the provider really did move the money; reconciling it is left to a human.
- **Flagged refunds and disputes do not change order status.** The order is already unshippable in every case where they can occur, but there is no separate "has flagged events" marker.
- **Flagged events need a human,** but there is no review UI or workflow; `needs_review` is a terminal state here.
- **Event ordering uses the provider's `created` timestamp** (ties broken by id) for deferred replay. Events created in the same second have no true order.
- **Fulfillment is only a check** (`canFulfil`); nothing is shipped.
- **One signing secret** at a time; no rotation overlap.

## Engineering

- **Node 24+ only.** It relies on built-in TypeScript type stripping, `node:sqlite` and `node:test`. `node:sqlite` may print an experimental warning on some Node versions.
- **No coverage tooling or linting** beyond `tsc --noEmit`.
- **Not independently reviewed or audited.**
