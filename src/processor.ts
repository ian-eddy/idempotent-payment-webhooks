// Business logic: turn one verified, validated event into at most one set of
// side effects, no matter how many times or in what order it arrives.
//
// Every call runs in a single database transaction:
//   1. INSERT the event id (ON CONFLICT DO NOTHING). If nothing was inserted,
//      this is a duplicate: return immediately, no side effects.
//   2. Apply the state change to the order and append to the ledger.
//   3. Record the event's final status.
//   4. COMMIT. If anything throws before this point, everything above is rolled
//      back, including the event-id row, so the provider's retry is processed
//      as if it were the first delivery.

import type { SimProviderEvent } from './schema.ts';
import { isHandledEventType } from './schema.ts';
import type { EventStatus, Order, OrderStatus, Store } from './store.ts';

export type Outcome =
  | {
      result: 'processed';
      orderStatus: OrderStatus;
      /** Deferred events this event's commit applied (payments only). */
      appliedDeferred: string[];
      /** Deferred events that were replayed but flagged instead of applied (payments only). */
      flaggedDeferred: string[];
    }
  | { result: 'deferred'; reason: string }
  | { result: 'ignored'; reason: string }
  | { result: 'flagged'; reason: string }
  | { result: 'duplicate'; previousStatus: EventStatus; payloadMatches: boolean };

/** Named points where tests (and the demo) can simulate a crash mid-transaction. */
export type FaultPoint = 'after_event_insert' | 'after_order_update' | 'after_ledger_insert' | 'before_commit';

export interface ProcessorOptions {
  /** Called at each FaultPoint; throw from it to simulate a crash. */
  faultInjector?: (point: FaultPoint) => void;
  /** Clock in unix seconds (injectable for tests). */
  nowSeconds?: () => number;
}

export class Processor {
  private readonly store: Store;
  private readonly fault: (point: FaultPoint) => void;
  private readonly now: () => number;

  constructor(store: Store, options: ProcessorOptions = {}) {
    this.store = store;
    this.fault = options.faultInjector ?? (() => {});
    this.now = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  handleEvent(event: SimProviderEvent): Outcome {
    // Stored payload is our canonical re-serialisation of the validated event.
    // It is used for deferral replay and duplicate comparison, never for
    // signature checks (those use the raw body, in server.ts).
    const payload = JSON.stringify(event);

    return this.store.transaction((): Outcome => {
      const inserted = this.store.insertEventIfNew({
        id: event.id,
        type: event.type,
        order_id: event.data.order_id,
        created: event.created,
        payload,
        received_at: this.now(),
      });
      if (!inserted) {
        const previous = this.store.getEvent(event.id);
        // Inside the write transaction the conflicting row must exist. If it
        // does not, something is badly wrong: fail loudly (rollback, 500)
        // rather than report a made-up status.
        if (!previous) throw new Error(`event ${event.id} conflicted but no row was found`);
        // A provider should never reuse an id for different content; if it
        // does, we still refuse to re-apply, but report it so it can be logged.
        return {
          result: 'duplicate',
          previousStatus: previous.status,
          payloadMatches: previous.payload === payload,
        };
      }
      this.fault('after_event_insert');

      const outcome = this.apply(event);
      this.recordOutcome(event.id, outcome);
      this.fault('before_commit');
      return outcome;
    });
  }

  /** Fulfillment (shipping goods) is only safe for a fully paid order with no refund, dispute or anomaly. */
  canFulfil(orderId: string): { ok: true } | { ok: false; reason: string } {
    const order = this.store.getOrder(orderId);
    if (!order) return { ok: false, reason: 'unknown_order' };
    if (order.status !== 'paid') return { ok: false, reason: `order is ${order.status}` };
    return { ok: true };
  }

  // ---- internals (always called inside the transaction) ----

  private recordOutcome(eventId: string, outcome: Outcome): void {
    if (outcome.result === 'duplicate') return;
    const detail = outcome.result === 'processed' ? null : outcome.reason;
    this.store.setEventStatus(eventId, outcome.result, detail);
  }

  private apply(event: SimProviderEvent): Outcome {
    if (!isHandledEventType(event.type)) {
      // Safe to acknowledge: we have recorded it, and acting on an event type
      // we have not designed for would be worse than ignoring it.
      return { result: 'ignored', reason: 'unhandled_event_type' };
    }

    const order = this.store.getOrder(event.data.order_id);
    if (!order) return { result: 'flagged', reason: 'unknown_order' };

    switch (event.type) {
      case 'payment.succeeded':
        return this.applyPayment(event, order);
      case 'refund.succeeded':
        if (event.data.currency !== order.currency) return { result: 'flagged', reason: 'currency_mismatch' };
        return this.applyRefund(event, order);
      case 'dispute.opened':
        if (event.data.currency !== order.currency) return { result: 'flagged', reason: 'currency_mismatch' };
        return this.applyDispute(event, order);
    }
  }

  /**
   * Money already taken back out of the order (refunds) or held against it
   * (disputes). Refunds and disputes are counted together: a chargeback on an
   * order we have already refunded would otherwise take the money out twice.
   */
  private reversedAmount(order: Order): number {
    return order.refunded_amount + order.disputed_amount;
  }

  private applyPayment(event: SimProviderEvent, order: Order): Outcome {
    if (order.status !== 'awaiting_payment') {
      // A second, different payment event for the same order: possibly a
      // double charge. Never auto-apply; a human decides. This includes an
      // order already in needs_review after an earlier flagged payment, so a
      // later "correct" payment cannot silently make it shippable.
      return { result: 'flagged', reason: `payment_for_${order.status}_order` };
    }
    // Any payment we cannot apply moves the order to needs_review. Money may
    // have moved at the provider, so the order must not stay awaiting_payment,
    // where the next payment would be auto-applied.
    if (event.data.currency !== order.currency) {
      this.store.updateOrder(order.id, { status: 'needs_review' });
      return { result: 'flagged', reason: 'currency_mismatch' };
    }
    if (event.data.amount !== order.amount) {
      this.store.updateOrder(order.id, { status: 'needs_review' });
      return { result: 'flagged', reason: 'amount_mismatch' };
    }

    this.store.updateOrder(order.id, { status: 'paid', paid_amount: event.data.amount });
    this.fault('after_order_update');
    this.store.addLedgerEntry({
      event_id: event.id,
      order_id: order.id,
      kind: 'payment',
      amount: event.data.amount,
      currency: event.data.currency,
    });
    this.fault('after_ledger_insert');

    // Payment unblocks anything that arrived early. Replay deferred events in
    // provider order, inside this same transaction, so "payment applied" and
    // "early refund applied" commit together or not at all.
    const appliedDeferred: string[] = [];
    const flaggedDeferred: string[] = [];
    for (const deferred of this.store.deferredEventsFor(order.id)) {
      const early = JSON.parse(deferred.payload) as SimProviderEvent;
      const result = this.apply(early);
      this.recordOutcome(early.id, result);
      if (result.result === 'processed') appliedDeferred.push(early.id);
      else if (result.result === 'flagged') flaggedDeferred.push(early.id);
    }

    const after = this.store.getOrder(order.id) as Order;
    return { result: 'processed', orderStatus: after.status, appliedDeferred, flaggedDeferred };
  }

  private applyRefund(event: SimProviderEvent, order: Order): Outcome {
    if (order.status === 'awaiting_payment') return { result: 'deferred', reason: 'payment_not_yet_received' };
    if (order.status === 'needs_review') return { result: 'flagged', reason: 'order_needs_review' };

    const refunded = order.refunded_amount + event.data.amount;
    if (refunded > order.paid_amount) return { result: 'flagged', reason: 'refund_exceeds_payment' };
    // Refund on top of an open dispute: the two together must not exceed
    // what was paid. Flag it; the order is already blocked (disputed).
    if (this.reversedAmount(order) + event.data.amount > order.paid_amount) {
      return { result: 'flagged', reason: 'refunds_and_disputes_exceed_payment' };
    }

    // A dispute outranks refund states: the order stays blocked as disputed.
    let status: OrderStatus = refunded === order.paid_amount ? 'refunded' : 'partially_refunded';
    if (order.status === 'disputed') status = 'disputed';

    this.store.updateOrder(order.id, { status, refunded_amount: refunded });
    this.fault('after_order_update');
    this.store.addLedgerEntry({
      event_id: event.id,
      order_id: order.id,
      kind: 'refund',
      amount: -event.data.amount,
      currency: event.data.currency,
    });
    this.fault('after_ledger_insert');
    return { result: 'processed', orderStatus: status, appliedDeferred: [], flaggedDeferred: [] };
  }

  private applyDispute(event: SimProviderEvent, order: Order): Outcome {
    if (order.status === 'awaiting_payment') return { result: 'deferred', reason: 'payment_not_yet_received' };
    if (order.status === 'needs_review') return { result: 'flagged', reason: 'order_needs_review' };
    if (order.status === 'disputed') return { result: 'flagged', reason: 'order_already_disputed' };
    if (event.data.amount > order.paid_amount) return { result: 'flagged', reason: 'dispute_exceeds_payment' };
    // Chargeback on an order we already (partly) refunded: recording both
    // would take the money out twice. Flag it for a human, write no second
    // reversal. The order is already blocked (refunded or partially_refunded).
    if (this.reversedAmount(order) + event.data.amount > order.paid_amount) {
      return { result: 'flagged', reason: 'refunds_and_disputes_exceed_payment' };
    }

    this.store.updateOrder(order.id, { status: 'disputed', disputed_amount: event.data.amount });
    this.fault('after_order_update');
    this.store.addLedgerEntry({
      event_id: event.id,
      order_id: order.id,
      kind: 'dispute_hold',
      amount: -event.data.amount,
      currency: event.data.currency,
    });
    this.fault('after_ledger_insert');
    return { result: 'processed', orderStatus: 'disputed', appliedDeferred: [], flaggedDeferred: [] };
  }
}
