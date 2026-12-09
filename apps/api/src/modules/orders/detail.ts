import { NOTIFICATION_KINDS, type NotificationKind, type OrderDetailDto } from '@orders/shared';
import { sql } from 'kysely';
import type { Db } from '../../db/tx.ts';
import type { NotificationError } from '../../db/types.ts';
import { compareProductIds } from '../catalog/productOrder.ts';
import { availableActions } from './transitions.ts';

// The whole order in one read (design section 9, `GET /orders/:id`): the answer of order creation
// and of every order read after it. Everything is read through `db`, so inside a transaction it
// sees that transaction's own writes.

const NOTIFICATION_KIND_SET: ReadonlySet<string> = new Set(NOTIFICATION_KINDS);

function isNotificationKind(kind: string): kind is NotificationKind {
  return NOTIFICATION_KIND_SET.has(kind);
}

// UTC with a Z and milliseconds, whatever the machine's time zone.
const iso = (date: Date): string => date.toISOString();
const isoOrNull = (date: Date | null): string | null => (date === null ? null : iso(date));

// `<class>`, then ` (<smtpCode>)` when the server sent a code. The reply text is stored on the row
// (cut, with addresses replaced) but the order page never shows it (design section 8, "Confirmation
// email"): what staff need is the kind of failure and the attempt count, and a reply is free text
// written by a server we do not control.
function describeError(error: NotificationError | null): string | null {
  if (error === null) return null;
  const code = error.smtpCode === null ? '' : ` (${String(error.smtpCode)})`;
  return `${error.class}${code}`;
}

export async function loadOrderDetail(
  db: Db,
  orderId: string,
): Promise<OrderDetailDto | undefined> {
  // The order, its customer's name and the database clock in one statement, so `serverNow` and the
  // row it judges come from the same read. `clock_timestamp()` rather than `now()`: inside a
  // transaction that waited on a lock, `now()` is the time the transaction started.
  const order = await db
    .selectFrom('orders')
    .innerJoin('customers', 'customers.id', 'orders.customer_id')
    .selectAll('orders')
    .select(['customers.name as customer_name', sql<Date>`clock_timestamp()`.as('server_now')])
    .where('orders.id', '=', orderId)
    .executeTakeFirst();
  if (!order) return undefined;

  // One query after another, not side by side: a read through the pool must not hold five
  // connections at once, and inside a transaction the queries share one connection anyway.
  const lines = await db
    .selectFrom('order_lines')
    .selectAll()
    .where('order_id', '=', orderId)
    .execute();
  const attempts = await db
    .selectFrom('payment_attempts')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  const refunds = await db
    .selectFrom('refunds')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  const notifications = await db
    .selectFrom('email_notifications')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  // `id` is a bigint identity, assigned in insertion order; the driver returns it as a string, so
  // the database sorts it as a number.
  const events = await db
    .selectFrom('order_events')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('id')
    .execute();

  const serverNow = iso(order.server_now);
  const expiresAt = iso(order.expires_at);

  return {
    id: order.id,
    orderNumber: order.order_number,
    orderRef: `ORD-${String(order.order_number)}`,
    customerId: order.customer_id,
    customerName: order.customer_name,
    customerEmail: order.customer_email,
    deliveryCountry: order.delivery_country,
    currency: order.currency,
    paymentStatus: order.payment_status,
    orderStatus: order.order_status,
    subtotalNetMinor: order.subtotal_net_minor,
    discountMinor: order.discount_minor,
    netTotalMinor: order.net_total_minor,
    vatRateBps: order.vat_rate_bps,
    vatMinor: order.vat_minor,
    totalMinor: order.total_minor,
    coupon:
      order.coupon_code === null || order.coupon_discount_bps === null
        ? null
        : {
            code: order.coupon_code,
            discountBps: order.coupon_discount_bps,
            category: order.coupon_category,
          },
    // Product id order, by code unit, like every other place that walks an order's lines.
    lines: [...lines]
      .sort((a, b) => compareProductIds(a.product_id, b.product_id))
      .map((line) => ({
        id: line.id,
        productId: line.product_id,
        name: line.product_name,
        category: line.category,
        quantity: line.quantity,
        unitNetMinor: line.unit_net_minor,
        lineNetMinor: line.line_net_minor,
        lineDiscountMinor: line.line_discount_minor,
        lineNetAfterDiscountMinor: line.line_net_minor - line.line_discount_minor,
      })),
    createdAt: iso(order.created_at),
    expiresAt,
    paidAt: isoOrNull(order.paid_at),
    expiredAt: isoOrNull(order.expired_at),
    refundedAt: isoOrNull(order.refunded_at),
    serverNow,
    availableActions: availableActions(
      { paymentStatus: order.payment_status, expiresAt },
      serverNow,
    ),
    attempts: attempts.map((attempt) => ({
      id: attempt.id,
      status: attempt.status,
      amountMinor: attempt.amount_minor,
      currency: attempt.currency,
      providerReference: attempt.provider_reference,
      failureReason: attempt.failure_reason,
      createdAt: iso(attempt.created_at),
      completedAt: isoOrNull(attempt.completed_at),
    })),
    refunds: refunds.map((refund) => ({
      id: refund.id,
      kind: refund.kind,
      status: refund.status,
      amountMinor: refund.amount_minor,
      currency: refund.currency,
      failureReason: refund.failure_reason,
      attemptId: refund.attempt_id,
      unresolvedAt: isoOrNull(refund.unresolved_at),
      createdAt: iso(refund.created_at),
      completedAt: isoOrNull(refund.completed_at),
    })),
    notifications: notifications.map((notification) => {
      if (!isNotificationKind(notification.kind)) {
        throw new Error(`a notification has the unknown kind ${notification.kind}`);
      }
      return {
        id: notification.id,
        kind: notification.kind,
        status: notification.status,
        toEmail: notification.to_email,
        attempts: notification.attempts,
        lastError: describeError(notification.last_error),
        sentAt: isoOrNull(notification.sent_at),
        createdAt: iso(notification.created_at),
      };
    }),
    events: events.map((event) => ({
      id: event.id,
      type: event.type,
      actor: event.actor,
      data: event.data,
      createdAt: iso(event.created_at),
    })),
    flags: {
      hasUnresolvedRefund: refunds.some((refund) => refund.unresolved_at !== null),
      hasUnappliedPayment: attempts.some((attempt) => attempt.status === 'succeeded_unapplied'),
      hasIgnoredPaymentEvent: events.some((event) => event.type === 'payment_event_ignored'),
    },
  };
}
