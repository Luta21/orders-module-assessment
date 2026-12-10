import type {
  AttemptStatus,
  EventActor,
  NotificationStatus,
  OrderStatus,
  PaymentStatus,
  RefundKind,
  RefundStatus,
} from '@orders/shared';
import type { BadgeTone } from '../../components/index.ts';

// What each closed status is called on the page, and how loud its badge is. Each map is a `Record`
// over the shared union, so a status added to the shared lists is a compile error here until it has
// a label. The words carry the meaning; the tone only reinforces them.

export const PAYMENT_STATUS: Record<PaymentStatus, { label: string; tone: BadgeTone }> = {
  pending: { label: 'Awaiting payment', tone: 'warning' },
  paid: { label: 'Paid', tone: 'success' },
  expired: { label: 'Expired', tone: 'neutral' },
  refund_pending: { label: 'Refund in progress', tone: 'info' },
  refunded: { label: 'Refunded', tone: 'neutral' },
};

export const ORDER_STATUS: Record<OrderStatus, { label: string; tone: BadgeTone }> = {
  pending: { label: 'Pending', tone: 'warning' },
  confirmed: { label: 'Confirmed', tone: 'success' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  refunded: { label: 'Refunded', tone: 'neutral' },
};

export const ATTEMPT_STATUS: Record<AttemptStatus, { label: string; tone: BadgeTone }> = {
  initiated: { label: 'Waiting for the bank', tone: 'info' },
  succeeded: { label: 'Paid', tone: 'success' },
  failed: { label: 'Declined', tone: 'danger' },
  succeeded_unapplied: { label: 'Paid too late, being refunded', tone: 'warning' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

export const REFUND_STATUS: Record<RefundStatus, { label: string; tone: BadgeTone }> = {
  requested: { label: 'In progress', tone: 'info' },
  succeeded: { label: 'Completed', tone: 'success' },
  failed: { label: 'Declined', tone: 'danger' },
};

export const REFUND_KIND: Record<RefundKind, string> = {
  order: 'Refund of this order',
  unapplied_payment: 'Refund of a payment that could not be applied',
};

export const EMAIL_STATUS: Record<NotificationStatus, { label: string; tone: BadgeTone }> = {
  queued: { label: 'Queued', tone: 'info' },
  sent: { label: 'Sent', tone: 'success' },
  dead: { label: 'Could not be delivered', tone: 'danger' },
};

export const ACTOR: Record<EventActor, string> = {
  customer: 'You',
  provider: 'Payment provider',
  system: 'System',
};
