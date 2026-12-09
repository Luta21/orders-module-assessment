import { OrderDetailDto } from '@orders/shared';
import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadOrderDetail } from '../../src/modules/orders/detail.ts';
import { closeTestDb, resetDb, testDb } from '../support/db.ts';
import {
  makeAttempt,
  makeCustomer,
  makeEvent,
  makeNotification,
  makeOrder,
  makeProduct,
  makeRefund,
} from '../support/factories.ts';

// `loadOrderDetail` (design section 9, `GET /orders/:id`): the whole order in one read. It is the
// answer of order creation and, later, of every order read, so it is checked here against rows
// built one table at a time with the factories.

const db = testDb();

afterAll(async () => {
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(db);
});

// The database's clock in milliseconds, truncated like the `serverNow` the loader reports.
async function databaseNow(): Promise<number> {
  const { rows } = await sql<{ t: Date }>`select clock_timestamp() as t`.execute(db);
  return (rows[0]?.t ?? new Date(Number.NaN)).getTime();
}

async function orderWithTwoLines() {
  const customer = await makeCustomer(db, {
    name: 'Dana Detail',
    email: 'Dana.Detail@Example.com',
  });
  const a = await makeProduct(db, { id: 'prod_B_first', name: 'First by code unit' });
  const b = await makeProduct(db, {
    id: 'prod_a_second',
    name: 'Second by code unit',
    category: 'furniture',
  });
  const order = await makeOrder(db, {
    customer,
    lines: [
      { product: b, quantity: 2 },
      { product: a, quantity: 1 },
    ],
  });
  return { customer, order, products: { a, b } };
}

describe('loadOrderDetail', () => {
  it('answers undefined for an order that does not exist', async () => {
    await orderWithTwoLines();
    expect(await loadOrderDetail(db, '00000000-0000-4000-8000-000000000000')).toBeUndefined();
  });

  it('describes an order with no payment history: empty lists, no flags, a pay action', async () => {
    const { customer, order } = await orderWithTwoLines();
    const detail = await loadOrderDetail(db, order.id);
    if (!detail) throw new Error('expected an order');

    expect(() => OrderDetailDto.parse(detail)).not.toThrow();
    expect(detail).toMatchObject({
      id: order.id,
      orderNumber: order.order_number,
      orderRef: `ORD-${String(order.order_number)}`,
      customerId: customer.id,
      customerName: 'Dana Detail',
      // The address snapshotted on the order, as stored.
      customerEmail: 'Dana.Detail@Example.com',
      deliveryCountry: order.delivery_country,
      currency: order.currency,
      paymentStatus: 'pending',
      orderStatus: 'pending',
      subtotalNetMinor: order.subtotal_net_minor,
      discountMinor: 0,
      netTotalMinor: order.net_total_minor,
      vatRateBps: order.vat_rate_bps,
      vatMinor: order.vat_minor,
      totalMinor: order.total_minor,
      coupon: null,
      paidAt: null,
      expiredAt: null,
      refundedAt: null,
      availableActions: ['pay'],
      attempts: [],
      refunds: [],
      notifications: [],
      events: [],
      flags: {
        hasUnresolvedRefund: false,
        hasUnappliedPayment: false,
        hasIgnoredPaymentEvent: false,
      },
    });
  });

  it('lists the lines in product id order, by code unit, with the snapshot of each', async () => {
    const { order, products } = await orderWithTwoLines();
    const detail = await loadOrderDetail(db, order.id);
    if (!detail) throw new Error('expected an order');

    // "prod_B_first" sorts before "prod_a_second" by code unit; a locale order would reverse them.
    expect(detail.lines.map((l) => l.productId)).toEqual(['prod_B_first', 'prod_a_second']);
    expect(detail.lines[1]).toMatchObject({
      productId: products.b.id,
      name: 'Second by code unit',
      category: 'furniture',
      quantity: 2,
      unitNetMinor: 10000,
      lineNetMinor: 20000,
      lineDiscountMinor: 0,
      lineNetAfterDiscountMinor: 20000,
    });
    expect(detail.lines.every((l) => /^[0-9a-f-]{36}$/.test(l.id))).toBe(true);
  });

  it('reads the coupon snapshot of an order that used one', async () => {
    const { order } = await orderWithTwoLines();
    await db
      .updateTable('orders')
      .set({ coupon_code: 'SAVE10', coupon_discount_bps: 1000, coupon_category: 'furniture' })
      .where('id', '=', order.id)
      .execute();
    const detail = await loadOrderDetail(db, order.id);
    expect(detail?.coupon).toEqual({ code: 'SAVE10', discountBps: 1000, category: 'furniture' });
  });

  it('reports every part of a paid order that went wrong: attempts, refund, email, events and flags', async () => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db);
    const order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      paymentStatus: 'refund_pending',
    });
    const paid = await makeAttempt(db, order, {
      status: 'succeeded',
      providerReference: 'sim_paid',
    });
    const late = await makeAttempt(db, order, {
      status: 'succeeded_unapplied',
      providerReference: 'sim_late',
    });
    const refund = await makeRefund(db, order, paid, { unresolved: true });
    const unapplied = await makeRefund(db, order, late, { kind: 'unapplied_payment' });
    await makeNotification(db, order, {
      status: 'dead',
      attempts: 24,
      lastError: { class: 'SmtpError', smtpCode: 421, text: 'mailbox busy, try later' },
    });
    await makeEvent(db, order, { type: 'order_created', actor: 'customer' });
    await makeEvent(db, order, { type: 'payment_succeeded', actor: 'provider', data: { n: 1 } });
    await makeEvent(db, order, { type: 'payment_event_ignored', actor: 'provider' });
    await makeEvent(db, order, { type: 'refund_requested', actor: 'customer' });

    const detail = await loadOrderDetail(db, order.id);
    if (!detail) throw new Error('expected an order');
    expect(() => OrderDetailDto.parse(detail)).not.toThrow();

    expect(detail.flags).toEqual({
      hasUnresolvedRefund: true,
      hasUnappliedPayment: true,
      hasIgnoredPaymentEvent: true,
    });
    expect(detail.paymentStatus).toBe('refund_pending');
    expect(detail.availableActions).toEqual([]);

    expect(detail.attempts.map((a) => [a.providerReference, a.status])).toEqual([
      ['sim_paid', 'succeeded'],
      ['sim_late', 'succeeded_unapplied'],
    ]);
    expect(detail.attempts[0]).toMatchObject({
      id: paid.id,
      amountMinor: order.total_minor,
      currency: order.currency,
      failureReason: null,
    });
    expect(detail.attempts[0]?.completedAt).toMatch(/Z$/);

    expect(detail.refunds.map((r) => [r.id, r.kind, r.attemptId])).toEqual([
      [refund.id, 'order', paid.id],
      [unapplied.id, 'unapplied_payment', late.id],
    ]);
    expect(detail.refunds[0]?.unresolvedAt).toMatch(/Z$/);
    expect(detail.refunds[1]?.unresolvedAt).toBeNull();

    expect(detail.notifications).toHaveLength(1);
    expect(detail.notifications[0]).toMatchObject({
      status: 'dead',
      attempts: 24,
      toEmail: order.customer_email,
      lastError: 'SmtpError (421)',
      sentAt: null,
    });

    // Oldest first, and the bigint id is a string.
    expect(detail.events.map((e) => e.type)).toEqual([
      'order_created',
      'payment_succeeded',
      'payment_event_ignored',
      'refund_requested',
    ]);
    expect(detail.events.every((e) => typeof e.id === 'string' && /^\d+$/.test(e.id))).toBe(true);
    const ids = detail.events.map((e) => BigInt(e.id));
    expect(ids).toEqual([...ids].sort((x, y) => (x < y ? -1 : 1)));
    expect(detail.events[1]).toMatchObject({ actor: 'provider', data: { n: 1 } });
  });

  it.each([
    ['an unresolved refund', 'hasUnresolvedRefund'],
    ['an unapplied payment', 'hasUnappliedPayment'],
    ['an ignored payment event', 'hasIgnoredPaymentEvent'],
  ] as const)('raises only the flag for %s', async (_label, flag) => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db);
    const order = await makeOrder(db, { customer, lines: [{ product, quantity: 1 }] });
    if (flag === 'hasUnresolvedRefund') {
      const attempt = await makeAttempt(db, order, { status: 'succeeded' });
      await makeRefund(db, order, attempt, { unresolved: true });
    } else if (flag === 'hasUnappliedPayment') {
      await makeAttempt(db, order, { status: 'succeeded_unapplied' });
    } else {
      await makeEvent(db, order, { type: 'payment_event_ignored', actor: 'provider' });
    }
    const detail = await loadOrderDetail(db, order.id);
    const expected = {
      hasUnresolvedRefund: false,
      hasUnappliedPayment: false,
      hasIgnoredPaymentEvent: false,
      [flag]: true,
    };
    expect(detail?.flags).toEqual(expected);
  });

  it('does not flag a refund that is requested but not unresolved, or a closed attempt', async () => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db);
    const order = await makeOrder(db, { customer, lines: [{ product, quantity: 1 }] });
    const attempt = await makeAttempt(db, order, { status: 'succeeded' });
    await makeRefund(db, order, attempt);
    await makeAttempt(db, order, { status: 'failed', failureReason: 'declined' });
    await makeAttempt(db, order, { status: 'cancelled' });
    await makeEvent(db, order, { type: 'payment_failed', actor: 'provider' });
    const detail = await loadOrderDetail(db, order.id);
    expect(detail?.flags).toEqual({
      hasUnresolvedRefund: false,
      hasUnappliedPayment: false,
      hasIgnoredPaymentEvent: false,
    });
    expect(detail?.attempts.find((a) => a.status === 'failed')?.failureReason).toBe('declined');
  });

  it.each([
    [
      'a class, a code and a text (the text is stored but not shown)',
      { class: 'SmtpError', smtpCode: 550, text: 'no such user' },
      'SmtpError (550)',
    ],
    [
      'a class and a text, no code (the text is stored but not shown)',
      { class: 'ConnectionError', smtpCode: null, text: 'timed out' },
      'ConnectionError',
    ],
    [
      'a class and a code, no text',
      { class: 'SmtpError', smtpCode: 421, text: '' },
      'SmtpError (421)',
    ],
    ['only a class', { class: 'Unknown', smtpCode: null, text: '' }, 'Unknown'],
  ])('renders a notification error with %s', async (_label, lastError, expected) => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db);
    const order = await makeOrder(db, { customer, lines: [{ product, quantity: 1 }] });
    await makeNotification(db, order, { status: 'queued', attempts: 1, lastError });
    const detail = await loadOrderDetail(db, order.id);
    expect(detail?.notifications[0]?.lastError).toBe(expected);
  });

  it('shows a sent notification with its time, and no error', async () => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db);
    const order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      paymentStatus: 'paid',
    });
    await makeAttempt(db, order, { status: 'succeeded' });
    await makeNotification(db, order, { status: 'sent', attempts: 1 });
    const detail = await loadOrderDetail(db, order.id);
    expect(detail?.notifications[0]).toMatchObject({ status: 'sent', lastError: null });
    expect(detail?.notifications[0]?.sentAt).toMatch(/Z$/);
    expect(detail?.availableActions).toEqual(['refund']);
    expect(detail?.paidAt).toMatch(/Z$/);
  });

  it('takes serverNow from the database clock and offers pay only before expiry', async () => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db, { allowBackorder: true });
    const open = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      expiresInSeconds: 600,
    });
    const overdue = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      expiresInSeconds: -5,
    });

    // Bracketed by the database's own clock, not the test machine's: after the machine sleeps, the
    // container's clock can lag the host's by minutes until it is resynchronised.
    const before = await databaseNow();
    const detail = await loadOrderDetail(db, open.id);
    const after = await databaseNow();
    const late = await loadOrderDetail(db, overdue.id);

    expect(detail?.serverNow).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const serverNow = Date.parse(detail?.serverNow ?? '');
    expect(serverNow).toBeGreaterThanOrEqual(before);
    expect(serverNow).toBeLessThanOrEqual(after);
    expect(Date.parse(detail?.expiresAt ?? '') - serverNow).toBeGreaterThan(590_000);
    expect(detail?.availableActions).toEqual(['pay']);
    expect(late?.availableActions).toEqual([]);
    expect(late?.paymentStatus).toBe('pending');
  });

  it('reads serverNow when it is asked for, not when the transaction began', async () => {
    const { order } = await orderWithTwoLines();
    // `now()` is frozen at the start of a transaction; `clock_timestamp()` is not. The database lets
    // 100 ms pass inside the transaction, so a loader that used `now()` would report the start.
    const { startedAt, detail } = await db.transaction().execute(async (trx) => {
      const { rows } = await sql<{ t: Date }>`select now() as t`.execute(trx);
      await sql`select pg_sleep(0.1)`.execute(trx);
      return {
        startedAt: (rows[0]?.t ?? new Date(Number.NaN)).getTime(),
        detail: await loadOrderDetail(trx, order.id),
      };
    });
    expect(Date.parse(detail?.serverNow ?? '') - startedAt).toBeGreaterThanOrEqual(100);
  });

  it('gives the same answer inside a transaction as outside it', async () => {
    const { order } = await orderWithTwoLines();
    const outside = await loadOrderDetail(db, order.id);
    const inside = await db.transaction().execute((trx) => loadOrderDetail(trx, order.id));
    // serverNow is read at the time of the call; everything else is the same row data.
    expect({ ...inside, serverNow: '' }).toEqual({ ...outside, serverNow: '' });
  });

  it('formats every timestamp as UTC with a Z', async () => {
    const { order } = await orderWithTwoLines();
    const detail = await loadOrderDetail(db, order.id);
    for (const value of [detail?.createdAt, detail?.expiresAt, detail?.serverNow]) {
      expect(value).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    }
  });
});
