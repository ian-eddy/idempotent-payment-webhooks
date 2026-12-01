import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPLAY_WINDOW_SECONDS, computeSignature, signatureHeaderValue, verifySignature } from '../src/signing.ts';
import { TEST_SECRET } from './helpers.ts';

const NOW = 1_800_000_000;
const BODY = Buffer.from('{"id":"evt_abcdefgh","amount":100}');

function verify(overrides: Partial<Parameters<typeof verifySignature>[0]> = {}) {
  const ts = String(NOW);
  return verifySignature({
    secret: TEST_SECRET,
    timestampHeader: ts,
    signatureHeader: signatureHeaderValue(TEST_SECRET, ts, BODY),
    rawBody: BODY,
    nowSeconds: NOW,
    ...overrides,
  });
}

test('signature is deterministic base64url HMAC-SHA256 (43 chars)', () => {
  const a = computeSignature(TEST_SECRET, '1', BODY);
  assert.equal(a, computeSignature(TEST_SECRET, '1', BODY));
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
});

test('timestamp is part of the signed material', () => {
  assert.notEqual(computeSignature(TEST_SECRET, '1', BODY), computeSignature(TEST_SECRET, '2', BODY));
});

test('header value uses the sim1= scheme prefix', () => {
  assert.match(signatureHeaderValue(TEST_SECRET, '1', BODY), /^sim1=/);
});

test('valid signature verifies and returns the timestamp', () => {
  assert.deepEqual(verify(), { ok: true, timestamp: NOW });
});

test('a single changed body byte fails verification', () => {
  const tampered = Buffer.from(BODY);
  tampered[tampered.length - 2] = '9'.charCodeAt(0);
  assert.deepEqual(verify({ rawBody: tampered }), { ok: false, reason: 'signature_mismatch' });
});

test('re-serialised JSON with different whitespace fails (raw bytes are what is signed)', () => {
  const reformatted = Buffer.from(JSON.stringify(JSON.parse(BODY.toString()), null, 2));
  assert.equal(verify({ rawBody: reformatted }).ok, false);
});

test('wrong secret fails', () => {
  const ts = String(NOW);
  const r = verify({ signatureHeader: signatureHeaderValue('some-other-fake-secret', ts, BODY) });
  assert.deepEqual(r, { ok: false, reason: 'signature_mismatch' });
});

test('changing the timestamp header after signing fails', () => {
  assert.deepEqual(verify({ timestampHeader: String(NOW + 1) }), { ok: false, reason: 'signature_mismatch' });
});

test('missing and malformed headers are distinguished', () => {
  assert.equal((verify({ timestampHeader: undefined }) as { reason: string }).reason, 'missing_timestamp');
  assert.equal((verify({ timestampHeader: '12.5' }) as { reason: string }).reason, 'malformed_timestamp');
  assert.equal((verify({ timestampHeader: '-5' }) as { reason: string }).reason, 'malformed_timestamp');
  assert.equal((verify({ signatureHeader: undefined }) as { reason: string }).reason, 'missing_signature');
  assert.equal((verify({ signatureHeader: 'sim1=short' }) as { reason: string }).reason, 'malformed_signature');
  assert.equal((verify({ signatureHeader: 'sp2=' + 'A'.repeat(43) }) as { reason: string }).reason, 'malformed_signature');
});

test('stale timestamp beyond the window is rejected', () => {
  const ts = String(NOW - REPLAY_WINDOW_SECONDS - 1);
  const r = verify({ timestampHeader: ts, signatureHeader: signatureHeaderValue(TEST_SECRET, ts, BODY) });
  assert.deepEqual(r, { ok: false, reason: 'timestamp_outside_window' });
});

test('future timestamp beyond the window is rejected', () => {
  const ts = String(NOW + REPLAY_WINDOW_SECONDS + 1);
  const r = verify({ timestampHeader: ts, signatureHeader: signatureHeaderValue(TEST_SECRET, ts, BODY) });
  assert.deepEqual(r, { ok: false, reason: 'timestamp_outside_window' });
});

test('timestamps exactly at the window edge are accepted', () => {
  for (const ts of [String(NOW - REPLAY_WINDOW_SECONDS), String(NOW + REPLAY_WINDOW_SECONDS)]) {
    assert.equal(verify({ timestampHeader: ts, signatureHeader: signatureHeaderValue(TEST_SECRET, ts, BODY) }).ok, true);
  }
});

test('a forged signature is rejected even when it is the right length', () => {
  assert.deepEqual(verify({ signatureHeader: 'sim1=' + 'A'.repeat(43) }), { ok: false, reason: 'signature_mismatch' });
});
