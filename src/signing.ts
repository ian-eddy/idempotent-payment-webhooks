// Webhook signing for the fictional "SimProvider" provider.
//
// SimProvider's scheme (invented for this demo):
//   X-SimProvider-Timestamp: <unix seconds, digits only>
//   X-SimProvider-Signature: sim1=<base64url(HMAC-SHA256(secret, timestamp + "." + rawBody))>
//
// Why these choices:
// - The signature covers the RAW request bytes. Re-serialising parsed JSON can
//   change key order or whitespace and silently break (or weaken) verification.
// - The timestamp is inside the signed material, so an attacker cannot take an
//   old, validly signed request and attach a fresh timestamp to it.
// - The comparison is constant-time (crypto.timingSafeEqual) so response timing
//   does not leak how many leading bytes of a forged signature were correct.

import { createHmac, timingSafeEqual } from 'node:crypto';

export const TIMESTAMP_HEADER = 'x-simprovider-timestamp';
export const SIGNATURE_HEADER = 'x-simprovider-signature';
export const SIGNATURE_SCHEME = 'sim1';

/** Requests whose timestamp is further than this from "now" (either direction) are rejected. */
export const REPLAY_WINDOW_SECONDS = 5 * 60;

// HMAC-SHA256 is 32 bytes, which is exactly 43 base64url characters (no padding).
const SIGNATURE_PATTERN = /^sim1=([A-Za-z0-9_-]{43})$/;
const TIMESTAMP_PATTERN = /^[0-9]{1,12}$/;

export function computeSignature(secret: string, timestamp: string, rawBody: Buffer | string): string {
  const mac = createHmac('sha256', secret);
  mac.update(timestamp, 'utf8');
  mac.update('.', 'utf8');
  mac.update(rawBody);
  return mac.digest('base64url');
}

/** The full header value a SimProvider sender would attach. */
export function signatureHeaderValue(secret: string, timestamp: string, rawBody: Buffer | string): string {
  return `${SIGNATURE_SCHEME}=${computeSignature(secret, timestamp, rawBody)}`;
}

export type VerifyFailure =
  | 'missing_timestamp'
  | 'malformed_timestamp'
  | 'missing_signature'
  | 'malformed_signature'
  | 'signature_mismatch'
  | 'timestamp_outside_window';

export type VerifyResult = { ok: true; timestamp: number } | { ok: false; reason: VerifyFailure };

export interface VerifyInput {
  secret: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  rawBody: Buffer;
  nowSeconds: number;
  toleranceSeconds?: number;
}

export function verifySignature(input: VerifyInput): VerifyResult {
  const { secret, timestampHeader, signatureHeader, rawBody, nowSeconds } = input;
  const tolerance = input.toleranceSeconds ?? REPLAY_WINDOW_SECONDS;

  if (timestampHeader === undefined || timestampHeader === '') return { ok: false, reason: 'missing_timestamp' };
  if (!TIMESTAMP_PATTERN.test(timestampHeader)) return { ok: false, reason: 'malformed_timestamp' };
  if (signatureHeader === undefined || signatureHeader === '') return { ok: false, reason: 'missing_signature' };

  const match = SIGNATURE_PATTERN.exec(signatureHeader);
  if (!match) return { ok: false, reason: 'malformed_signature' };

  const provided = Buffer.from(match[1], 'base64url');
  const expected = Buffer.from(computeSignature(secret, timestampHeader, rawBody), 'base64url');
  // Lengths are fixed by the pattern above, but timingSafeEqual throws on a
  // length mismatch, so keep the guard explicit. Length is not secret.
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, reason: 'signature_mismatch' };
  }

  // Authenticity first, freshness second: only an authentic request learns
  // (via logs) that its timestamp was the problem.
  const timestamp = Number(timestampHeader);
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return { ok: false, reason: 'timestamp_outside_window' };
  }
  return { ok: true, timestamp };
}
