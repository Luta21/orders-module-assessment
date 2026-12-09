import type {
  AttemptStatus,
  Category,
  Country,
  Currency,
  EventActor,
  EventType,
  NotificationStatus,
  PaymentStatus,
  RefundKind,
  RefundStatus,
} from '@orders/shared';
import { sql, type Kysely, type Selectable } from 'kysely';
import type {
  CustomerRow,
  Database,
  DiscountCouponsTable,
  EmailNotificationsTable,
  NotificationError,
  OrderEventsTable,
  OrderRow,
  PaymentAttemptsTable,
  ProductRow,
  RefundsTable,
} from '../../src/db/types.ts';
import { compareProductIds } from '../../src/modules/catalog/productOrder.ts';
import { priceCart, unitNetFor, type CartLine } from '../../src/modules/orders/pricing.ts';
import { ORDER_STATUS_BY_PAYMENT } from '../../src/modules/orders/transitions.ts';

// Test data comes from these factories, not from the demo seed (design section 13). Nothing is
// random: ids and addresses come from a counter (`cus_t1`, `prod_t1`, `t1@example.com`), so a
// failure names the same rows on every run and no address in a log is a real one. Every factory
// inserts through the real tables, so a row that breaks a CHECK fails here, loudly.

export type DiscountCouponRow = Selectable<DiscountCouponsTable>;
export type AttemptRow = Selectable<PaymentAttemptsTable>;
export type RefundRow = Selectable<RefundsTable>;
export type NotificationRow = Selectable<EmailNotificationsTable>;
export type EventRow = Selectable<OrderEventsTable>;

const counters = { customer: 0, product: 0, coupon: 0, attempt: 0 };

export async function makeCustomer(
  db: Kysely<Database>,
  o: Partial<{
    id: string;
    name: string;
    email: string;
    deliveryCountry: Country;
    orderCurrency: Currency;
    completedOrdersCount: number;
    abandonedOrdersCount: number;
  }> = {},
): Promise<CustomerRow> {
  const n = ++counters.customer;
  return db
    .insertInto('customers')
    .values({
      id: o.id ?? `cus_t${n}`,
      name: o.name ?? `Test Customer ${n}`,
      email: o.email ?? `t${n}@example.com`,
      delivery_country: o.deliveryCountry ?? 'GB',
      order_currency: o.orderCurrency ?? 'GBP',
      completed_orders_count: o.completedOrdersCount ?? 0,
      abandoned_orders_count: o.abandonedOrdersCount ?? 0,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

// A price of `null` means the product cannot be bought in that currency, so it is kept as given.
export async function makeProduct(
  db: Kysely<Database>,
  o: Partial<{
    id: string;
    name: string;
    category: Category | null;
    inStock: number;
    allowBackorder: boolean;
    priceGbpMinor: number | null;
    priceEurMinor: number | null;
  }> = {},
): Promise<ProductRow> {
  const n = ++counters.product;
  return db
    .insertInto('products')
    .values({
      id: o.id ?? `prod_t${n}`,
      name: o.name ?? `Test Product ${n}`,
      in_stock: o.inStock ?? 10,
      allow_selling_when_out_of_stock: o.allowBackorder ?? false,
      category: o.category ?? null,
      price_gbp_minor: o.priceGbpMinor === undefined ? 10000 : o.priceGbpMinor,
      price_eur_minor: o.priceEurMinor === undefined ? 10000 : o.priceEurMinor,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function makeCoupon(
  db: Kysely<Database>,
  customer: CustomerRow,
  o: Partial<{
    code: string;
    discountBps: number;
    category: Category | null;
    expired: boolean;
  }> = {},
): Promise<DiscountCouponRow> {
  const n = ++counters.coupon;
  return db
    .insertInto('discount_coupons')
    .values({
      customer_id: customer.id,
      code: o.code ?? `CODE${n}`,
      discount_bps: o.discountBps ?? 1000,
      category: o.category ?? null,
      expired: o.expired ?? false,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

// The payment statuses in which an order holds its reserved units (design section 7, stock).
const HOLDS_STOCK: ReadonlySet<PaymentStatus> = new Set(['pending', 'paid', 'refund_pending']);
const WAS_PAID: ReadonlySet<PaymentStatus> = new Set(['paid', 'refund_pending', 'refunded']);

// An order as a customer's cart would make it: priced by the real `priceCart` (no coupon), every
// price, name and category snapshotted on its lines, the order status that goes with the payment
// status. It writes no attempt, notification, refund or event; a test that needs them inserts them.
//
// Stock: the units are taken from the products (by delta, like the real reservation) when the order
// is in a status that holds them. An expired or refunded order has given them back, so the net
// effect of making one is none. `reserveStock: false` leaves the products alone for a test that
// reserves by itself.
//
// Counters: a status other than `pending` is set here directly, so the customer's counters are not
// bumped as the real payment or expiry would. The invariant baseline is therefore taken after such
// an order exists (see invariants.ts).
export async function makeOrder(
  db: Kysely<Database>,
  o: {
    customer: CustomerRow;
    lines: { product: ProductRow; quantity: number }[];
    paymentStatus?: PaymentStatus;
    /** Seconds from now until `expires_at`; negative makes the order overdue. Default 600. */
    expiresInSeconds?: number;
    reserveStock?: boolean;
  },
): Promise<OrderRow> {
  const { customer } = o;
  const paymentStatus = o.paymentStatus ?? 'pending';

  const cart: CartLine[] = o.lines.map(({ product, quantity }) => {
    const unitNetMinor = unitNetFor(
      { priceGbpMinor: product.price_gbp_minor, priceEurMinor: product.price_eur_minor },
      customer.order_currency,
    );
    if (unitNetMinor === null) {
      throw new Error(`product ${product.id} has no price in ${customer.order_currency}`);
    }
    return {
      productId: product.id,
      name: product.name,
      category: product.category,
      unitNetMinor,
      quantity,
    };
  });
  const { pricing } = priceCart({
    lines: cart,
    couponCode: null,
    customerCoupons: [],
    country: customer.delivery_country,
  });

  return db.transaction().execute(async (trx) => {
    const order = await trx
      .insertInto('orders')
      .values({
        customer_id: customer.id,
        customer_email: customer.email,
        delivery_country: customer.delivery_country,
        currency: customer.order_currency,
        order_status: ORDER_STATUS_BY_PAYMENT[paymentStatus],
        payment_status: paymentStatus,
        subtotal_net_minor: pricing.subtotalNetMinor,
        discount_minor: pricing.discountMinor,
        net_total_minor: pricing.netTotalMinor,
        vat_rate_bps: pricing.vatRateBps,
        vat_minor: pricing.vatMinor,
        total_minor: pricing.totalMinor,
        coupon_code: null,
        coupon_discount_bps: null,
        coupon_category: null,
        expires_at: sql<string>`now() + make_interval(secs => ${o.expiresInSeconds ?? 600})`,
        paid_at: WAS_PAID.has(paymentStatus) ? sql<string>`now()` : null,
        expired_at: paymentStatus === 'expired' ? sql<string>`now()` : null,
        refunded_at: paymentStatus === 'refunded' ? sql<string>`now()` : null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('order_lines')
      .values(
        pricing.lines.map((line) => ({
          order_id: order.id,
          product_id: line.productId,
          product_name: line.name,
          category: line.category,
          quantity: line.quantity,
          unit_net_minor: line.unitNetMinor,
          line_net_minor: line.lineNetMinor,
          line_discount_minor: line.lineDiscountMinor,
        })),
      )
      .execute();

    if (o.reserveStock !== false && HOLDS_STOCK.has(paymentStatus)) {
      // In product id order, like the real reservation, so two concurrent factories cannot deadlock.
      const byProduct = [...cart].sort((a, b) => compareProductIds(a.productId, b.productId));
      for (const line of byProduct) {
        await trx
          .updateTable('products')
          .set({ in_stock: sql<number>`in_stock - ${line.quantity}` })
          .where('id', '=', line.productId)
          .execute();
      }
    }
    return order;
  });
}

// ---- the rows that hang off an order ---------------------------------------------------------------
//
// Each inserts one valid row through the real table, with overrides for the field a test cares about.
// They write only that row: no order status changes, no event, no job. A test that needs a consistent
// story (a paid order with its attempt and notification) builds each piece, so what it asserts on is
// visible in the test.

// A payment attempt. Defaults: `initiated`, for the order's total, in the order's currency, from the
// simulator, with a reference that no other factory attempt shares. Any other status is closed, so
// `completed_at` is set.
export async function makeAttempt(
  db: Kysely<Database>,
  order: OrderRow,
  o: Partial<{
    status: AttemptStatus;
    amountMinor: number;
    providerReference: string;
    failureReason: string | null;
  }> = {},
): Promise<AttemptRow> {
  const n = ++counters.attempt;
  const status = o.status ?? 'initiated';
  return db
    .insertInto('payment_attempts')
    .values({
      order_id: order.id,
      provider: 'simulator',
      provider_reference: o.providerReference ?? `sim_t${n}`,
      status,
      amount_minor: o.amountMinor ?? order.total_minor,
      currency: order.currency,
      failure_reason: o.failureReason ?? null,
      completed_at: status === 'initiated' ? null : sql<string>`now()`,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

// A refund of the attempt, for the order's total. Defaults: kind `order`, status `requested`.
// `unresolved: true` sets the flag the table allows only on a requested refund (or a failed
// unapplied-payment refund). A refund that is not `requested` is closed, so `completed_at` is set.
export async function makeRefund(
  db: Kysely<Database>,
  order: OrderRow,
  attempt: AttemptRow,
  o: Partial<{
    kind: RefundKind;
    status: RefundStatus;
    amountMinor: number;
    unresolved: boolean;
    failureReason: string | null;
    providerReference: string | null;
  }> = {},
): Promise<RefundRow> {
  const status = o.status ?? 'requested';
  return db
    .insertInto('refunds')
    .values({
      order_id: order.id,
      kind: o.kind ?? 'order',
      attempt_id: attempt.id,
      amount_minor: o.amountMinor ?? order.total_minor,
      currency: order.currency,
      status,
      provider_reference: o.providerReference ?? null,
      failure_reason: o.failureReason ?? null,
      unresolved_at: o.unresolved ? sql<string>`now()` : null,
      completed_at: status === 'requested' ? null : sql<string>`now()`,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

// The confirmation email row. Defaults: kind `order_confirmation`, `queued`, to the address
// snapshotted on the order, no failed send yet. A `sent` row gets `sent_at` and a message id.
export async function makeNotification(
  db: Kysely<Database>,
  order: OrderRow,
  o: Partial<{
    kind: string;
    status: NotificationStatus;
    attempts: number;
    lastError: NotificationError | null;
  }> = {},
): Promise<NotificationRow> {
  const status = o.status ?? 'queued';
  return db
    .insertInto('email_notifications')
    .values({
      order_id: order.id,
      kind: o.kind ?? 'order_confirmation',
      to_email: order.customer_email,
      status,
      attempts: o.attempts ?? 0,
      last_error: o.lastError ? JSON.stringify(o.lastError) : null,
      message_id: status === 'sent' ? `<order-confirmation-${order.id}@orders.local>` : null,
      sent_at: status === 'sent' ? sql<string>`now()` : null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

// One audit-trail row. Defaults: `order_created` by the `system`, with no data. Events are ordered
// by their id, which the database assigns in insertion order.
export async function makeEvent(
  db: Kysely<Database>,
  order: OrderRow,
  o: Partial<{ type: EventType; actor: EventActor; data: Record<string, unknown> }> = {},
): Promise<EventRow> {
  return db
    .insertInto('order_events')
    .values({
      order_id: order.id,
      type: o.type ?? 'order_created',
      actor: o.actor ?? 'system',
      data: JSON.stringify(o.data ?? {}),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}
