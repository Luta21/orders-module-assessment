import type {
  NotAppliedReason,
  NotificationStatus,
  OrderDetailDto,
  PaymentStatus,
} from '@orders/shared';
import { EMAIL_STATUS, PAYMENT_STATUS, REFUND_STATUS } from './labels.ts';

// The sentences the Order screen adds above its panels, and the sentences it announces when
// something changes. Both are read from the order the server sent (its flags, refunds and events),
// never from what the browser guesses.

export type Notice = { id: string; tone: 'info' | 'warning'; text: string };

const NOT_APPLIED_REASONS = ['amount_mismatch', 'expired', 'duplicate', 'attempt_failed'] as const;

function isReason(value: unknown): value is NotAppliedReason {
  return (NOT_APPLIED_REASONS as readonly unknown[]).includes(value);
}

/** Why a refund of kind `unapplied_payment` exists: the reason on the `payment_not_applied` event that names it. */
function unappliedReason(order: OrderDetailDto, refundId: string): NotAppliedReason | null {
  const event = order.events.find(
    (candidate) => candidate.type === 'payment_not_applied' && candidate.data.refundId === refundId,
  );
  const reason = event?.data.reason;
  return isReason(reason) ? reason : null;
}

function lateSubject(reason: NotAppliedReason | null): string {
  switch (reason) {
    case 'expired':
      return 'Your payment arrived after the order expired';
    case 'duplicate':
      return 'A second payment arrived for this order';
    case 'amount_mismatch':
      return 'A payment for a different amount arrived';
    case 'attempt_failed':
      return 'A payment arrived for an attempt that had already failed';
    case null:
      return 'A payment arrived that could not be applied to this order';
  }
}

export function orderNotices(order: OrderDetailDto): Notice[] {
  const notices: Notice[] = [];

  const unapplied = order.refunds.filter((refund) => refund.kind === 'unapplied_payment');
  for (const refund of unapplied) {
    const subject = lateSubject(unappliedReason(order, refund.id));
    if (refund.status === 'succeeded') {
      notices.push({
        id: `late-${refund.id}`,
        tone: 'info',
        text: `${subject} and has been refunded.`,
      });
    } else if (refund.status === 'requested' && refund.unresolvedAt === null) {
      notices.push({
        id: `late-${refund.id}`,
        tone: 'info',
        text: `${subject} and is being refunded.`,
      });
    } else {
      notices.push({
        id: `late-${refund.id}`,
        tone: 'warning',
        text: `${subject}. Its refund has not completed yet and needs attention.`,
      });
    }
  }
  if (order.flags.hasUnappliedPayment && unapplied.length === 0) {
    notices.push({
      id: 'late-unknown',
      tone: 'info',
      text: 'A payment arrived that could not be applied to this order and is being refunded.',
    });
  }

  if (order.flags.hasUnresolvedRefund) {
    notices.push({
      id: 'needs-attention',
      tone: 'warning',
      text:
        'A refund for this order needs attention. The payment provider has not confirmed it, so an ' +
        'operator has to retry it. The order stays as it is until then.',
    });
  }

  const lastOrderRefund = order.refunds.filter((refund) => refund.kind === 'order').at(-1);
  if (
    lastOrderRefund?.status === 'failed' &&
    order.paymentStatus === 'paid' &&
    order.availableActions.includes('refund')
  ) {
    notices.push({
      id: 'refund-declined',
      tone: 'info',
      text: 'The last refund request was declined. You can request it again.',
    });
  }

  if (order.flags.hasIgnoredPaymentEvent) {
    notices.push({
      id: 'ignored-event',
      tone: 'info',
      text: 'A duplicate payment notification was ignored. The timeline below shows it.',
    });
  }
  return notices;
}

/** The parts of an order whose change is worth announcing. */
export type Snapshot = {
  payment: PaymentStatus;
  email: NotificationStatus | null;
  refunds: string;
};

export function snapshotOf(order: OrderDetailDto): Snapshot {
  return {
    payment: order.paymentStatus,
    email: order.notifications[0]?.status ?? null,
    refunds: order.refunds.map((refund) => `${refund.kind}:${refund.status}`).join(','),
  };
}

/** The sentences for what changed between two readings, empty when nothing did. */
export function describeChanges(previous: Snapshot, next: Snapshot): string[] {
  const sentences: string[] = [];
  if (previous.payment !== next.payment) {
    sentences.push(`Payment status: ${PAYMENT_STATUS[next.payment].label}.`);
  }
  if (next.email !== null && previous.email !== next.email) {
    sentences.push(`Confirmation email: ${EMAIL_STATUS[next.email].label}.`);
  }
  if (previous.refunds !== next.refunds && next.refunds !== '') {
    const last = next.refunds.split(',').at(-1) ?? '';
    const status = last.split(':')[1];
    if (status === 'requested' || status === 'succeeded' || status === 'failed') {
      sentences.push(`Refund: ${REFUND_STATUS[status].label}.`);
    }
  }
  return sentences;
}
