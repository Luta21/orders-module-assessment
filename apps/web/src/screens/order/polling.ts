import type { OrderDetailDto } from '@orders/shared';

// When to look at the order again (design section 8, step 5). Everything here is a pure function of
// the order the server last sent and of two clocks, so the rules can be tested without a screen:
//   - fast (every 2 s): an attempt is open, a refund is in progress, or the confirmation email is queued;
//   - slow (every 15 s): the order is pending and nothing is in flight;
//   - settled: nothing more will change by itself, so polling stops;
//   - after about two minutes of fast polling it stops and the page offers a Refresh button;
//   - at `expiresAt` (moved by the server-clock offset) it looks again at once, then every 2 s until the
//     server reports a status other than `pending`, and gives up after 90 s ("still processing").
// The browser never decides that an order has expired: it only looks again, and the server says.

export const FAST_INTERVAL_MS = 2_000;
export const SLOW_INTERVAL_MS = 15_000;
export const FAST_CAP_MS = 120_000;
export const OVERDUE_INTERVAL_MS = 2_000;
export const OVERDUE_GIVE_UP_MS = 90_000;

export type PollMode = 'fast' | 'slow' | 'settled';

/** An attempt is waiting for the bank's answer. */
export function hasOpenAttempt(order: Pick<OrderDetailDto, 'attempts'>): boolean {
  return order.attempts.some((attempt) => attempt.status === 'initiated');
}

/** A refund is waiting for the worker. One flagged as unresolved is not: it waits for an operator. */
export function hasPendingRefund(order: Pick<OrderDetailDto, 'refunds'>): boolean {
  return order.refunds.some(
    (refund) => refund.status === 'requested' && refund.unresolvedAt === null,
  );
}

export function hasQueuedEmail(order: Pick<OrderDetailDto, 'notifications'>): boolean {
  return order.notifications.some((notification) => notification.status === 'queued');
}

export function pollMode(order: OrderDetailDto): PollMode {
  if (hasOpenAttempt(order) || hasPendingRefund(order) || hasQueuedEmail(order)) return 'fast';
  // Pending and nothing in flight: the customer may still pay, or the deadline will pass. A refund
  // flagged as unresolved stays `refund_pending` until an operator re-drives it, so look now and then.
  if (order.paymentStatus === 'pending' || order.paymentStatus === 'refund_pending') return 'slow';
  return 'settled';
}

/** The offset to add to this browser's clock to get the server's: taken at each fetch. */
export function serverOffsetMs(serverNow: string, fetchedAtMs: number): number {
  return Date.parse(serverNow) - fetchedAtMs;
}

/** Milliseconds until `expiresAt` by the server's clock; zero or negative once it has passed. */
export function remainingMs(
  order: Pick<OrderDetailDto, 'expiresAt'>,
  nowMs: number,
  offsetMs: number,
): number {
  return Date.parse(order.expiresAt) - (nowMs + offsetMs);
}

export type PollInput = {
  order: OrderDetailDto;
  /** This browser's clock now. */
  nowMs: number;
  /** When the answer (or the failure) that this decision follows arrived, by this browser's clock. */
  anchorMs: number;
  offsetMs: number;
  /** When the current run of fast polling began, or null when it begins now. */
  fastSinceMs: number | null;
  /** When the customer last pressed Refresh, which restarts the 90 s window and the cap. */
  refreshedAtMs: number | null;
};

export type PollDecision =
  | { kind: 'wait'; delayMs: number }
  | { kind: 'settled' }
  | { kind: 'capped' }
  | { kind: 'gave_up' };

export function decidePoll(input: PollInput): PollDecision {
  const { order, nowMs, anchorMs, offsetMs, fastSinceMs, refreshedAtMs } = input;
  const mode = pollMode(order);
  if (mode === 'settled') return { kind: 'settled' };

  const pending = order.paymentStatus === 'pending';
  const remaining = remainingMs(order, nowMs, offsetMs);

  if (pending && remaining <= 0) {
    // Past the deadline and the server still says pending: look again every 2 s for 90 s.
    const overdueMs = -remaining;
    const sinceMs =
      refreshedAtMs === null ? overdueMs : Math.min(overdueMs, Math.max(0, nowMs - refreshedAtMs));
    return sinceMs >= OVERDUE_GIVE_UP_MS
      ? { kind: 'gave_up' }
      : {
          kind: 'wait',
          delayMs: Math.max(1, OVERDUE_INTERVAL_MS - Math.max(0, nowMs - anchorMs)),
        };
  }

  if (mode === 'fast' && fastSinceMs !== null && nowMs - fastSinceMs >= FAST_CAP_MS) {
    return { kind: 'capped' };
  }

  // The interval counts from the answer, not from the moment this code ran: rendering a screen takes
  // a few milliseconds, and a schedule that added them up would drift.
  const interval = mode === 'fast' ? FAST_INTERVAL_MS : SLOW_INTERVAL_MS;
  const untilNext = interval - Math.max(0, nowMs - anchorMs);
  // A pending order is looked at again exactly when its deadline passes, if that comes first.
  const delayMs = pending ? Math.min(untilNext, remaining) : untilNext;
  return { kind: 'wait', delayMs: Math.max(1, Math.ceil(delayMs)) };
}
