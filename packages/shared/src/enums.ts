// Every closed list of the domain, once. Each list is `as const`; the matching type is
// derived from it, so a list and its type cannot drift apart. Erasable TypeScript only.

export const CURRENCIES = ['GBP', 'EUR'] as const;
export type Currency = (typeof CURRENCIES)[number];

export const COUNTRIES = ['GB', 'IE'] as const;
export type Country = (typeof COUNTRIES)[number];

export const CATEGORIES = ['furniture', 'electronics'] as const;
export type Category = (typeof CATEGORIES)[number];

export const PAYMENT_STATUSES = [
  'pending',
  'paid',
  'expired',
  'refund_pending',
  'refunded',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const ORDER_STATUSES = ['pending', 'confirmed', 'cancelled', 'refunded'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ATTEMPT_STATUSES = [
  'initiated',
  'succeeded',
  'failed',
  'succeeded_unapplied',
  'cancelled',
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const REFUND_STATUSES = ['requested', 'succeeded', 'failed'] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

export const REFUND_KINDS = ['order', 'unapplied_payment'] as const;
export type RefundKind = (typeof REFUND_KINDS)[number];

export const NOTIFICATION_STATUSES = ['queued', 'sent', 'dead'] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

export const EVENT_TYPES = [
  'order_created',
  'payment_attempt_started',
  'payment_failed',
  'payment_succeeded',
  'payment_not_applied',
  'payment_event_ignored',
  'order_expired',
  'refund_requested',
  'refund_succeeded',
  'refund_declined',
  'refund_unresolved',
  'refund_redriven',
  'email_sent',
  'email_dead',
  'email_redriven',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const EVENT_ACTORS = ['customer', 'provider', 'system'] as const;
export type EventActor = (typeof EVENT_ACTORS)[number];

export const COUPON_REJECTIONS = [
  'unknown',
  'expired',
  'no_eligible_lines',
  'no_effect',
  'zero_total',
] as const;
export type CouponRejection = (typeof COUPON_REJECTIONS)[number];

// Precedence order: the first reason that holds is the one recorded (design section 7).
export const NOT_APPLIED_REASONS = [
  'amount_mismatch',
  'expired',
  'duplicate',
  'attempt_failed',
] as const;
export type NotAppliedReason = (typeof NOT_APPLIED_REASONS)[number];

export const IGNORED_REASONS = ['replay', 'decline_on_settled_attempt'] as const;
export type IgnoredReason = (typeof IGNORED_REASONS)[number];

export const UNRESOLVED_REASONS = ['retries_exhausted', 'declined'] as const;
export type UnresolvedReason = (typeof UNRESOLVED_REASONS)[number];

export const AVAILABLE_ACTIONS = ['pay', 'refund'] as const;
export type AvailableAction = (typeof AVAILABLE_ACTIONS)[number];

export const AVAILABILITY = ['in_stock', 'backorder', 'sold_out'] as const;
export type Availability = (typeof AVAILABILITY)[number];

// pg-boss queue names. The dead-letter names are confirmed against pg-boss in P3.
export const QUEUES = {
  expire: 'order.expire',
  sweep: 'orders.sweep-expired',
  email: 'email.order-confirmation',
  emailDlq: 'email.order-confirmation.dlq',
  refund: 'refund.process',
  refundDlq: 'refund.process.dlq',
  webhookDelivery: 'provider.webhook-delivery',
  cleanup: 'maintenance.cleanup',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
