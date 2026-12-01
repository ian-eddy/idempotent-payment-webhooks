// HTTP front door: POST /webhooks/simprovider and GET /health on node:http.
//
// Response codes are the contract with the provider's retry logic:
//   200  processed, duplicate, ignored or flagged-for-review -> stop retrying
//   202  stored and deferred (will apply when its payment arrives) -> stop retrying
//   400  bad signature, stale timestamp, unknown API version, invalid payload
//        -> a retry of the same signed request can never succeed (a provider
//           retry that re-signs with a fresh timestamp is a new request)
//   413 / 415 / 404 / 405  request is not a webhook we accept
//   500 / 503  something transient failed and nothing was committed -> please retry
//
// Pipeline order matters: read raw bytes -> verify signature over those exact
// bytes -> only then parse JSON -> validate -> check API version -> process.
// Nothing from an unauthenticated body is parsed or touches the database.

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verifySignature } from './signing.ts';
import { isSupportedApiVersion, parseEvent } from './schema.ts';
import { Processor } from './processor.ts';
import type { Outcome } from './processor.ts';
import { Store } from './store.ts';
import { seedDemoOrders } from './fixtures.ts';

export const WEBHOOK_PATH = '/webhooks/simprovider';
export const MAX_BODY_BYTES = 64 * 1024;
/** Minimum signing-secret length. Shorter secrets (including '') are refused at startup. */
export const MIN_SECRET_BYTES = 32;
/** Explicit socket limits, so a slow sender cannot hold a connection for Node's 5-minute default. */
export const REQUEST_TIMEOUT_MS = 15_000;
export const HEADERS_TIMEOUT_MS = 10_000;

export interface LogEntry {
  level: 'info' | 'warn' | 'error';
  msg: string;
  [key: string]: unknown;
}

export interface ServerOptions {
  store: Store;
  secret: string;
  /** Defaults to a Processor on `store`; pass one to inject faults. */
  processor?: Processor;
  nowSeconds?: () => number;
  log?: (entry: LogEntry) => void;
  maxBodyBytes?: number;
}

class BodyTooLarge extends Error {}

/**
 * Read the body up to `limit` bytes. As soon as the limit is crossed we stop
 * reading and reject; the caller answers 413 and closes the connection, so an
 * oversized upload is never read to the end.
 */
function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limit) {
        settled = true;
        req.off('data', onData);
        req.pause();
        chunks.length = 0;
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!settled) reject(err);
    });
  });
}

/** 413, then close the socket once the response is flushed, without reading the rest of the body. */
function rejectTooLarge(req: IncomingMessage, res: ServerResponse): void {
  res.on('finish', () => req.destroy());
  send(res, 413, { error: 'payload_too_large' }, { connection: 'close' });
}

function send(res: ServerResponse, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json), ...headers });
  res.end(json);
}

/**
 * Exactly one value, or undefined. `req.headers` would join a repeated custom
 * header into one "a, b" string; `headersDistinct` keeps the copies apart, so
 * a repeated timestamp or signature header really is treated as missing.
 */
function headerValue(req: IncomingMessage, name: string): string | undefined {
  const values = req.headersDistinct[name];
  return values && values.length === 1 ? values[0] : undefined;
}

/** SQLite reports lock contention as "database is locked" (SQLITE_BUSY). */
function isBusyError(err: unknown): boolean {
  return err instanceof Error && /database is locked|SQLITE_BUSY/i.test(err.message);
}

function statusFor(outcome: Outcome): number {
  return outcome.result === 'deferred' ? 202 : 200;
}

export function createWebhookServer(options: ServerOptions): Server {
  const { store, secret } = options;
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) {
    // An empty secret would let anyone "sign" with ''. Refuse to start.
    throw new Error(`webhook signing secret must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  const processor = options.processor ?? new Processor(store);
  const now = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const log = options.log ?? (() => {});
  const limit = options.maxBodyBytes ?? MAX_BODY_BYTES;

  async function handleWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      req.resume();
      return send(res, 415, { error: 'unsupported_media_type' });
    }

    // Declared size over the limit: refuse before reading a single body byte.
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) return rejectTooLarge(req, res);

    let rawBody: Buffer;
    try {
      rawBody = await readRawBody(req, limit);
    } catch (err) {
      // Undeclared (chunked) or understated size: stopped at the limit.
      if (err instanceof BodyTooLarge) return rejectTooLarge(req, res);
      throw err;
    }

    const verified = verifySignature({
      secret,
      timestampHeader: headerValue(req, TIMESTAMP_HEADER),
      signatureHeader: headerValue(req, SIGNATURE_HEADER),
      rawBody,
      nowSeconds: now(),
    });
    if (!verified.ok) {
      // Detailed reason goes to our logs only; the caller gets a generic answer
      // so a forger learns as little as possible.
      log({ level: 'warn', msg: 'signature rejected', reason: verified.reason });
      return send(res, 400, { error: 'invalid_signature' });
    }

    const parsed = parseEvent(rawBody.toString('utf8'));
    if (!parsed.ok) {
      log({ level: 'warn', msg: 'invalid payload', errors: parsed.errors });
      return send(res, 400, { error: 'invalid_payload', details: parsed.errors });
    }
    const event = parsed.event;

    if (!isSupportedApiVersion(event.api_version)) {
      // Logged loudly: this usually means the provider account was upgraded
      // and someone needs to review the new shape before we accept it.
      log({ level: 'warn', msg: 'unsupported api version', api_version: event.api_version, event_id: event.id });
      return send(res, 400, { error: 'unsupported_api_version' });
    }

    let outcome: Outcome;
    try {
      outcome = processor.handleEvent(event);
    } catch (err) {
      // The transaction rolled back, so nothing was recorded; asking the
      // provider to retry is both safe and necessary.
      const message = err instanceof Error ? err.message : String(err);
      if (isBusyError(err)) {
        log({ level: 'warn', msg: 'database busy, asking provider to retry', event_id: event.id });
        return send(res, 503, { error: 'temporarily_unavailable' }, { 'retry-after': '1' });
      }
      log({ level: 'error', msg: 'processing failed, rolled back', event_id: event.id, error: message });
      return send(res, 500, { error: 'processing_failed' });
    }

    if (outcome.result === 'duplicate' && !outcome.payloadMatches) {
      log({ level: 'warn', msg: 'duplicate event id with different payload', event_id: event.id });
    }
    if (outcome.result === 'flagged') {
      log({ level: 'warn', msg: 'event flagged for review', event_id: event.id, reason: outcome.reason });
    } else {
      log({ level: 'info', msg: 'event handled', event_id: event.id, type: event.type, result: outcome.result });
    }
    return send(res, statusFor(outcome), { event_id: event.id, ...outcome });
  }

  return createServer({ requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: HEADERS_TIMEOUT_MS }, (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/health') {
      req.resume();
      if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
      return send(res, 200, { ok: true });
    }
    if (path === WEBHOOK_PATH) {
      if (req.method !== 'POST') {
        req.resume();
        return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      }
      handleWebhook(req, res).catch((err: unknown) => {
        log({ level: 'error', msg: 'unexpected error', error: err instanceof Error ? err.message : String(err) });
        if (!res.headersSent) send(res, 500, { error: 'internal_error' });
        else res.destroy();
      });
      return;
    }
    req.resume();
    send(res, 404, { error: 'not_found' });
  });
}

// ---- standalone entry point: `npm start` ----

export type SecretResolution =
  | { ok: true; secret: string; source: 'configured' | 'generated' }
  | { ok: false; error: string };

/**
 * Decide the signing secret from the configured value (SIMPROVIDER_WEBHOOK_SECRET).
 * Unset: generate a random 32-byte secret. Set but empty or short: refuse,
 * because that is a misconfiguration, not a request for a random secret.
 * The error message never contains the value.
 */
export function resolveSigningSecret(configured: string | undefined): SecretResolution {
  if (configured === undefined) return { ok: true, secret: randomBytes(32).toString('base64url'), source: 'generated' };
  if (Buffer.byteLength(configured, 'utf8') < MIN_SECRET_BYTES) {
    return { ok: false, error: `SIMPROVIDER_WEBHOOK_SECRET is set but empty or shorter than ${MIN_SECRET_BYTES} bytes. Refusing to start.` };
  }
  return { ok: true, secret: configured, source: 'configured' };
}

function main(): void {
  const port = Number(process.env.PORT ?? 3000);
  // The secret value is never printed; only where it came from.
  const resolved = resolveSigningSecret(process.env.SIMPROVIDER_WEBHOOK_SECRET);
  if (!resolved.ok) {
    console.error(resolved.error);
    process.exitCode = 1;
    return;
  }
  const store = new Store(':memory:');
  seedDemoOrders(store);
  const server = createWebhookServer({
    store,
    secret: resolved.secret,
    log: (e) => console.log(JSON.stringify(e)),
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`SimProvider (fictional) webhook receiver listening on http://127.0.0.1:${port}${WEBHOOK_PATH}`);
    console.log(
      resolved.source === 'configured'
        ? 'Signing secret: read from SIMPROVIDER_WEBHOOK_SECRET.'
        : 'Signing secret: randomly generated (not shown). Set SIMPROVIDER_WEBHOOK_SECRET (at least 32 bytes) in both shells to use the simulator.',
    );
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
