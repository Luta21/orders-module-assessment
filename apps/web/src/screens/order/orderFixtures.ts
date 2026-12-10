import { OrderDetailDto } from '@orders/shared';

// Orders for the Order screen's tests. Every order is parsed with the shared schema, so a fixture
// that the real client would reject fails here, with the schema's own message. The amounts are odd
// on purpose: no arithmetic in the browser could produce them, so seeing them means seeing the
// server's numbers.

export const ORDER_ID = '4f1d0a7e-3b6c-4c1e-9a52-8d2e7f6b1a01';
export const ATTEMPT_ID = '9c2b6a10-5d4e-4f33-8b71-0a1c2d3e4f01';
export const REFUND_ID = '7a3c5e92-1b0d-4e68-a4f7-6c9d8e2b3a01';
export const NOTIFICATION_ID = '2e8f4b61-7c3a-4d95-b0e2-1f5a6c7d8e01';

export const T0_ISO = '2026-12-10T12:00:00.000Z';
export const T0 = Date.parse(T0_ISO);

const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

type Order = OrderDetailDto;
type Attempt = Order['attempts'][number];
type Refund = Order['refunds'][number];
type Notification = Order['notifications'][number];
type OrderEvent = Order['events'][number];

export function attempt(overrides: Partial<Attempt> = {}): Attempt {
  return {
    id: ATTEMPT_ID,
    status: 'initiated',
    amountMinor: 14814,
    currency: 'GBP',
    providerReference: 'sim_pay_0123456789abcdef01234567',
    failureReason: null,
    createdAt: iso(1000),
    completedAt: null,
    ...overrides,
  };
}

export function refund(overrides: Partial<Refund> = {}): Refund {
  return {
    id: REFUND_ID,
    kind: 'order',
    status: 'requested',
    amountMinor: 14814,
    currency: 'GBP',
    failureReason: null,
    attemptId: ATTEMPT_ID,
    unresolvedAt: null,
    createdAt: iso(2000),
    completedAt: null,
    ...overrides,
  };
}

export function notification(overrides: Partial<Notification> = {}): Notification {
  return {
    id: NOTIFICATION_ID,
    kind: 'order_confirmation',
    status: 'queued',
    toEmail: 'alice@example.com',
    attempts: 0,
    lastError: null,
    sentAt: null,
    createdAt: iso(1500),
    ...overrides,
  };
}

let nextEventId = 1;
export function event(
  type: OrderEvent['type'],
  actor: OrderEvent['actor'] = 'system',
  data: Record<string, unknown> = {},
  atMs = 0,
): OrderEvent {
  return { id: String(nextEventId++), type, actor, data, createdAt: iso(atMs) };
}

/** A pending order with one line, a 20% VAT total of £148.14 and ten minutes to pay. */
export function makeOrder(overrides: Partial<Order> = {}): Order {
  return OrderDetailDto.parse({
    id: ORDER_ID,
    orderNumber: 100001,
    orderRef: 'ORD-100001',
    customerId: 'cus_alice',
    customerName: 'Alice Morgan',
    customerEmail: 'alice@example.com',
    deliveryCountry: 'GB',
    currency: 'GBP',
    paymentStatus: 'pending',
    orderStatus: 'pending',
    coupon: null,
    subtotalNetMinor: 12345,
    discountMinor: 0,
    netTotalMinor: 12345,
    vatRateBps: 2000,
    vatMinor: 2469,
    totalMinor: 14814,
    lines: [
      {
        id: '5d9e3c20-8a1f-4b47-9c6d-2e0f1a3b4c01',
        productId: 'prod_desk',
        name: 'Standing desk',
        category: 'furniture',
        quantity: 1,
        unitNetMinor: 12345,
        lineNetMinor: 12345,
        lineDiscountMinor: 0,
        lineNetAfterDiscountMinor: 12345,
      },
    ],
    createdAt: T0_ISO,
    expiresAt: iso(600_000),
    paidAt: null,
    expiredAt: null,
    refundedAt: null,
    serverNow: T0_ISO,
    availableActions: ['pay'],
    attempts: [],
    refunds: [],
    notifications: [],
    events: [event('order_created', 'customer')],
    flags: {
      hasUnresolvedRefund: false,
      hasUnappliedPayment: false,
      hasIgnoredPaymentEvent: false,
    },
    ...overrides,
  });
}

/** A paid order whose confirmation email has been sent: nothing left to wait for. */
export function paidOrder(overrides: Partial<Order> = {}): Order {
  return makeOrder({
    paymentStatus: 'paid',
    orderStatus: 'confirmed',
    paidAt: iso(5000),
    availableActions: ['refund'],
    attempts: [attempt({ status: 'succeeded', completedAt: iso(5000) })],
    notifications: [notification({ status: 'sent', attempts: 1, sentAt: iso(7000) })],
    events: [
      event('order_created', 'customer', {}, 0),
      event('payment_attempt_started', 'customer', {}, 1000),
      event('payment_succeeded', 'provider', {}, 5000),
      event('email_sent', 'system', {}, 7000),
    ],
    ...overrides,
  });
}
