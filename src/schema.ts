// Event shapes for the fictional SimProvider provider, plus strict hand-written
// runtime validation. A signature only proves the provider sent the bytes; it
// does not prove the bytes have the shape our code assumes, so every field the
// processor relies on is checked here before any database work happens.

/** Exact-match allow-list. An unknown version means "we have not reviewed this shape". */
export const SUPPORTED_API_VERSIONS: readonly string[] = ['2026-06-01'];

/** Event types this receiver acts on. Other well-formed types are recorded and ignored. */
export const HANDLED_EVENT_TYPES = ['payment.succeeded', 'refund.succeeded', 'dispute.opened'] as const;
export type HandledEventType = (typeof HANDLED_EVENT_TYPES)[number];

export interface EventData {
  /** Provider-side id of the payment, refund or dispute object. */
  object_id: string;
  /** Our order id, echoed back by the provider (we sent it as metadata at checkout). */
  order_id: string;
  /** Integer minor units (e.g. cents). Never floats for money. */
  amount: number;
  /** ISO-4217 style, upper case, e.g. "USD". */
  currency: string;
}

export interface SimProviderEvent {
  id: string;
  type: string;
  api_version: string;
  /** Unix seconds when the provider created the event (used to order deferred events). */
  created: number;
  data: EventData;
}

export type ParseResult = { ok: true; event: SimProviderEvent } | { ok: false; errors: string[] };

const EVENT_ID = /^evt_[A-Za-z0-9]{8,64}$/;
const EVENT_TYPE = /^[a-z_]{1,32}\.[a-z_]{1,32}$/;
const API_VERSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const ORDER_ID = /^ord_[A-Za-z0-9_]{1,64}$/;
const OBJECT_ID = /^[a-z]{2,8}_[A-Za-z0-9]{1,64}$/;
const CURRENCY = /^[A-Z]{3}$/;
// Upper bound keeps amounts well inside SQLite INTEGER and JS safe-integer range.
const MAX_AMOUNT = 100_000_000_00;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkString(obj: Record<string, unknown>, key: string, pattern: RegExp, path: string, errors: string[]): void {
  const value = obj[key];
  if (typeof value !== 'string') errors.push(`${path}${key} must be a string`);
  else if (!pattern.test(value)) errors.push(`${path}${key} has an invalid format`);
}

/** Validate an already-parsed JSON value. Unknown extra fields are tolerated (forward compatibility). */
export function validateEvent(value: unknown): ParseResult {
  const errors: string[] = [];
  if (!isPlainObject(value)) return { ok: false, errors: ['event must be a JSON object'] };

  checkString(value, 'id', EVENT_ID, '', errors);
  checkString(value, 'type', EVENT_TYPE, '', errors);
  checkString(value, 'api_version', API_VERSION, '', errors);

  const created = value.created;
  if (typeof created !== 'number' || !Number.isSafeInteger(created) || created <= 0) {
    errors.push('created must be a positive integer (unix seconds)');
  }

  const data = value.data;
  if (!isPlainObject(data)) {
    errors.push('data must be an object');
  } else {
    checkString(data, 'object_id', OBJECT_ID, 'data.', errors);
    checkString(data, 'order_id', ORDER_ID, 'data.', errors);
    checkString(data, 'currency', CURRENCY, 'data.', errors);
    const amount = data.amount;
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
      errors.push('data.amount must be a positive integer in minor units');
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  // Build a fresh object with only the fields we use, so nothing unexpected
  // (extra keys, prototypes) flows further into the system.
  const d = data as Record<string, unknown>;
  return {
    ok: true,
    event: {
      id: value.id as string,
      type: value.type as string,
      api_version: value.api_version as string,
      created: created as number,
      data: {
        object_id: d.object_id as string,
        order_id: d.order_id as string,
        amount: d.amount as number,
        currency: d.currency as string,
      },
    },
  };
}

/** Parse raw JSON text and validate it. */
export function parseEvent(rawJson: string): ParseResult {
  let value: unknown;
  try {
    value = JSON.parse(rawJson);
  } catch {
    return { ok: false, errors: ['body is not valid JSON'] };
  }
  return validateEvent(value);
}

export function isSupportedApiVersion(version: string): boolean {
  return SUPPORTED_API_VERSIONS.includes(version);
}

export function isHandledEventType(type: string): type is HandledEventType {
  return (HANDLED_EVENT_TYPES as readonly string[]).includes(type);
}
