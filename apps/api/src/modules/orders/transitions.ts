import type {
  AttemptStatus,
  AvailableAction,
  Currency,
  IgnoredReason,
  NotAppliedReason,
  OrderStatus,
  PaymentStatus,
} from '@orders/shared';

// The payment-state transition table, the decision for a payment event and the available actions
// (design section 7, "Statuses and transitions", "Payment outcome procedure" and "Available
// actions"; calls C7, C18, C24). Pure functions: the caller holds the order lock, reads the
// database time and performs the writes; nothing here touches a clock or a database.

export const TRANSITION_EVENTS = [
  'payment_applied',
  'expire',
  'refund_requested',
  'refund_succeeded',
  'refund_declined',
  'refund_unresolved',
] as const;
export type TransitionEvent = (typeof TRANSITION_EVENTS)[number];

/**
 * Every allowed change of `payment_status`. `refund_unresolved` keeps `refund_pending`: when retries
 * run out the provider may already have moved money, so the order is never put back to `paid` (call
 * C18). `expired` and `refunded` are final.
 */
export const TRANSITIONS: readonly {
  readonly event: TransitionEvent;
  readonly from: PaymentStatus;
  readonly to: PaymentStatus;
}[] = [
  { event: 'payment_applied', from: 'pending', to: 'paid' },
  { event: 'expire', from: 'pending', to: 'expired' },
  { event: 'refund_requested', from: 'paid', to: 'refund_pending' },
  { event: 'refund_succeeded', from: 'refund_pending', to: 'refunded' },
  { event: 'refund_declined', from: 'refund_pending', to: 'paid' },
  { event: 'refund_unresolved', from: 'refund_pending', to: 'refund_pending' },
];

/** The payment status an event leads to from `from`, or null when the event is not allowed there. */
export function nextPaymentStatus(
  from: PaymentStatus,
  event: TransitionEvent,
): PaymentStatus | null {
  return TRANSITIONS.find((t) => t.from === from && t.event === event)?.to ?? null;
}

/** The `order_status` that goes with each `payment_status`: the five pairs of the orders CHECK. */
export const ORDER_STATUS_BY_PAYMENT: Record<PaymentStatus, OrderStatus> = {
  pending: 'pending',
  paid: 'confirmed',
  expired: 'cancelled',
  refund_pending: 'confirmed',
  refunded: 'refunded',
};

export type PaymentDecision =
  | { kind: 'apply' }
  | { kind: 'fail_attempt' }
  | { kind: 'ignored'; reason: IgnoredReason }
  | { kind: 'not_applied'; reason: NotAppliedReason };

/**
 * Decides what a signed payment event does, from rows the caller holds locked. `order.inTime` is the
 * database's answer to "is `expires_at` still in the future at the instant read after the lock": it
 * is a boolean computed by SQL, never a comparison made here.
 *
 * - A decline fails an `initiated` attempt; for any other attempt status it is ignored.
 * - A success for an attempt that already `succeeded` or `succeeded_unapplied` is a replay: ignored.
 * - Otherwise a success is applied when the attempt is `initiated`, amount and currency equal the
 *   attempt's, and the order is `pending` and in time.
 * - Otherwise it is not applied, with the first reason that holds: `amount_mismatch`, `expired`
 *   (the order is `expired`, or `pending` and late, or the attempt was `cancelled`), `duplicate` (the
 *   order is `paid`, `refund_pending` or `refunded`), `attempt_failed`. The order's state is judged
 *   before the attempt's, so each reason can be reached by a signed test event.
 */
export function decidePaymentEvent(input: {
  order: { paymentStatus: PaymentStatus; inTime: boolean };
  attempt: { status: AttemptStatus; amountMinor: number; currency: Currency };
  event: {
    type: 'payment.succeeded' | 'payment.failed';
    amountMinor: number;
    currency: Currency;
  };
}): PaymentDecision {
  const { order, attempt, event } = input;

  if (event.type === 'payment.failed') {
    return attempt.status === 'initiated'
      ? { kind: 'fail_attempt' }
      : { kind: 'ignored', reason: 'decline_on_settled_attempt' };
  }

  if (attempt.status === 'succeeded' || attempt.status === 'succeeded_unapplied') {
    return { kind: 'ignored', reason: 'replay' };
  }

  const amountMatches =
    event.amountMinor === attempt.amountMinor && event.currency === attempt.currency;
  if (
    attempt.status === 'initiated' &&
    amountMatches &&
    order.paymentStatus === 'pending' &&
    order.inTime
  ) {
    return { kind: 'apply' };
  }

  if (!amountMatches) return { kind: 'not_applied', reason: 'amount_mismatch' };
  if (
    order.paymentStatus === 'expired' ||
    (order.paymentStatus === 'pending' && !order.inTime) ||
    attempt.status === 'cancelled'
  ) {
    return { kind: 'not_applied', reason: 'expired' };
  }
  if (
    order.paymentStatus === 'paid' ||
    order.paymentStatus === 'refund_pending' ||
    order.paymentStatus === 'refunded'
  ) {
    return { kind: 'not_applied', reason: 'duplicate' };
  }
  // What is left is a pending, in-time order whose attempt is `failed`: with `initiated` it would
  // have been applied above, and `cancelled`, `succeeded` and `succeeded_unapplied` returned earlier.
  return { kind: 'not_applied', reason: 'attempt_failed' };
}

/**
 * The actions to offer for an order, for display: `pay` while a `pending` order's `expiresAt` is still
 * after `nowIso`, `refund` once it is `paid`. The guarded writes decide independently, so a stale
 * answer here can only offer a button the server then refuses. A timestamp that cannot be read offers
 * nothing.
 */
export function availableActions(
  order: { paymentStatus: PaymentStatus; expiresAt: string },
  nowIso: string,
): AvailableAction[] {
  if (order.paymentStatus === 'paid') return ['refund'];
  if (order.paymentStatus === 'pending' && Date.parse(order.expiresAt) > Date.parse(nowIso)) {
    return ['pay'];
  }
  return [];
}
