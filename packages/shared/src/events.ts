import type { EventType } from './enums.ts';

// The label shown for each kind of order event on the order timeline. Typed as a `Record` over the
// closed list, so adding an event type without a label is a compile error. Labels are plain
// statements of what happened, in the order a customer would read them; they never carry data.
export const EVENT_LABELS: Record<EventType, string> = {
  order_created: 'Order placed',
  payment_attempt_started: 'Payment started',
  payment_failed: 'Payment declined',
  payment_succeeded: 'Payment received',
  payment_not_applied: 'Payment received but not applied to the order, being refunded',
  payment_event_ignored: 'Duplicate payment notification ignored',
  order_expired: 'Order expired',
  refund_requested: 'Refund requested',
  refund_succeeded: 'Refund completed',
  refund_declined: 'Refund declined',
  refund_unresolved: 'Refund needs attention',
  refund_redriven: 'Refund retried by an operator',
  email_sent: 'Confirmation email sent',
  email_dead: 'Confirmation email could not be delivered',
  email_redriven: 'Confirmation email retried by an operator',
};
