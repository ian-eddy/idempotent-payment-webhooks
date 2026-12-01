# Security notes

This is an educational simulation with a fictional provider, not a production-ready financial integration. The notes below describe the controls in the code, what the tests check, and, as importantly, what is not covered. They are not guarantees.

## Threats and how they are handled

| Threat | Defence | Where | Tested in |
|---|---|---|---|
| **Forgery** (attacker posts a fake `payment.succeeded`) | HMAC-SHA256 with a shared secret over the raw body; no parsing before verification | `signing.ts`, `server.ts` | `signing.test.ts`, `http.test.ts` (wrong secret, missing headers) |
| **Tampering** (body edited in transit) | Signature covers the exact received bytes; one changed byte fails | `signing.ts` | `signing.test.ts`, `http.test.ts` (tampered body) |
| **Replay** (captured genuine request resent later) | Timestamp is inside the signed material and must be within 5 minutes of the server clock, in either direction | `signing.ts` | stale/future/edge tests |
| **Replay within the window / duplicates** | Event-id PRIMARY KEY with insert-first (`ON CONFLICT DO NOTHING`) in a `BEGIN IMMEDIATE` transaction; duplicates return 200 with no side effects | `store.ts`, `processor.ts` | duplicate x5 (`http.test.ts`); two-connection tests in `concurrency.test.ts`. The 25 parallel HTTP requests run in one process and are serialised, so that test covers the HTTP path, not database contention |
| **Reordering** | Refunds and disputes that arrive before their payment are stored as `deferred` and replayed, in provider `created` order, inside the payment's transaction | `processor.ts` | deferral tests |
| **Partial failure** (crash mid-processing) | One SQLite transaction per event; rollback removes the event-id row too, and the server returns 5xx so the provider retries | `store.ts`, `processor.ts`, `server.ts` | `faults.test.ts` (four fault points, crash during deferred replay, lock contention) |
| **Timing attacks** on the signature compare | `crypto.timingSafeEqual` on fixed-length decoded bytes | `signing.ts` | indirectly (right-length forged signature rejected) |
| **Information leakage to a forger** | Client always gets the generic `invalid_signature`; the precise reason is only logged | `server.ts` | `http.test.ts` (response body is exactly `{error: invalid_signature}`) |
| **Business-level anomalies** (wrong amount, wrong currency, over-refund, refunds plus disputes over the amount paid, second payment, unknown order) | Recorded and flagged for review, not auto-applied; a payment that cannot be applied moves the order to `needs_review`, so a later payment cannot make it shippable | `processor.ts` | `processor.test.ts`, demo scenarios 9-11 |
| **Unreviewed payload shapes** | Exact-match API version allow-list; strict field validation; only known fields are copied forward | `schema.ts` | `schema.test.ts`, `http.test.ts` |
| **Resource exhaustion via large bodies** | 64 KiB limit: a larger `Content-Length` gets 413 before any body byte is read; a streamed body is cut off when it crosses the limit (413, `Connection: close`, socket destroyed). Explicit `requestTimeout` (15 s) and `headersTimeout` (10 s) | `server.ts` | declared and streamed oversized body tests |
| **Ambiguous signature headers** | A repeated timestamp or signature header is treated as missing (`headersDistinct`), not joined into one value | `server.ts` | repeated-header test |
| **Weak or empty secret** | `createWebhookServer` refuses a secret under 32 bytes; `npm start` refuses an empty or short `SIMPROVIDER_WEBHOOK_SECRET` | `server.ts` | secret-length tests |
| **SQL injection** | All values are bound parameters; the only dynamic SQL is a SET clause built from a fixed column allow-list | `store.ts` | malformed id test |

## Secret handling

- The server reads the secret from `SIMPROVIDER_WEBHOOK_SECRET`; if it is unset it generates a random 32-byte secret at startup. If it is set but empty or shorter than 32 bytes, the server refuses to start. The value is never logged or printed, only its source.
- The demo uses a fresh random secret per run.
- Tests use a fixed, obviously fake value.
- There are no real provider keys anywhere in this repository.

## Not covered

- **Secret rotation.** Only one secret is accepted at a time. A real receiver would accept the old and new secret for an overlap period.
- **Clock skew monitoring.** A server clock that drifts by more than 5 minutes rejects every webhook. Production systems should alert on bursts of `timestamp_outside_window`.
- **Rate limiting and authentication of the source network.** Anyone can reach the endpoint; forged requests are cheap to reject but are not throttled.
- **Slow senders and connection floods.** The body limit and timeouts bound one request, but many slow connections can still tie up resources; a reverse proxy with connection limits would be needed.
- **Secret quality beyond length.** Only a minimum length is enforced; a long but guessable secret is accepted.
- **Transport security.** The demo listens on plain HTTP on 127.0.0.1. Production must terminate TLS in front of it.
- **Key storage.** No KMS or secret manager integration; environment variable only.
- **Retention of payloads.** Validated event payloads are stored indefinitely in `events.payload`. A real system needs a retention policy and must avoid storing data it does not need.
- **Abuse of deferral.** Deferred events wait forever for a payment. There is no expiry or alert for events that never resolve.
- **Fulfillment race after a later dispute.** `canFulfil` reflects the state at the moment it is called; it cannot recall goods already shipped.
- **Unsupported API versions** are rejected with 400 and only logged, so they are not kept for later processing (see LIMITATIONS).
- **Independent review.** This code has not been audited. It is a teaching demonstration, not production code.
