import { randomUUID } from 'node:crypto';
import { QUEUES, type AttemptStatus, type PaymentStatus } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { Database, OrderRow } from '../../src/db/types.ts';
import { clearJobs, closeTestBoss, installTestBoss, jobsOf, testBoss } from '../support/boss.ts';
import { closeTestDb, resetDb, seedDemo, testDb } from '../support/db.ts';
import { TEST_WEBHOOK_SECRET, testConfig } from '../support/env.ts';
import { makeCoupon, makeCustomer, makeOrder, makeProduct } from '../support/factories.ts';
import { assertInvariants, captureBaseline } from '../support/invariants.ts';
import { referencePrice } from '../support/pricingOracle.ts';

// The harness every later phase leans on: factories, the seed, a producer to read the outbox through,
// and the invariant checker of design section 13. A checker that never fails proves nothing, so each
// identity is tested twice: it holds on a valid state and it names itself when that state is corrupted.

const db = testDb();

beforeEach(async () => {
  await resetDb(db);
  await clearJobs(db);
});

afterAll(async () => {
  await closeTestBoss();
  await closeTestDb();
});

async function count(table: string): Promise<number> {
  const { rows } = await sql<{
    n: number;
  }>`select count(*)::int as n from ${sql.table(table)}`.execute(db);
  return rows[0]?.n ?? -1;
}

describe('env', () => {
  it('has a webhook secret that satisfies the configuration (32 characters or more)', () => {
    expect(TEST_WEBHOOK_SECRET.length).toBeGreaterThanOrEqual(32);
  });

  it('testConfig loads a valid configuration over the given database, with overrides on top', () => {
    const config = testConfig(inject('databaseUrl'));
    expect(config.databaseUrl).toBe(inject('databaseUrl'));
    expect(config.paymentWebhookSecret).toBe(TEST_WEBHOOK_SECRET);
    expect(config.orderExpirySeconds).toBe(600);

    const fast = testConfig(inject('databaseUrl'), { ORDER_EXPIRY_SECONDS: '5' });
    expect(fast.orderExpirySeconds).toBe(5);
  });
});

describe('factories', () => {
  it('makeCustomer gives distinct ids and example.com addresses and honours overrides', async () => {
    const a = await makeCustomer(db);
    const b = await makeCustomer(db);
    expect(a.id).toMatch(/^cus_t\d+$/);
    expect(a.email).toMatch(/^t\d+@example\.com$/);
    expect(b.id).not.toBe(a.id);
    expect(b.email).not.toBe(a.email);
    expect(a).toMatchObject({
      delivery_country: 'GB',
      order_currency: 'GBP',
      completed_orders_count: 0,
      abandoned_orders_count: 0,
    });

    const c = await makeCustomer(db, {
      id: 'cus_custom',
      name: 'Custom Name',
      email: 'Custom.Mixed@Example.com',
      deliveryCountry: 'IE',
      orderCurrency: 'EUR',
      completedOrdersCount: 3,
      abandonedOrdersCount: 2,
    });
    expect(c).toMatchObject({
      id: 'cus_custom',
      name: 'Custom Name',
      email: 'Custom.Mixed@Example.com',
      delivery_country: 'IE',
      order_currency: 'EUR',
      completed_orders_count: 3,
      abandoned_orders_count: 2,
    });
  });

  it('makeProduct defaults to stock 10, both prices 10000 and no category, and honours overrides', async () => {
    const a = await makeProduct(db);
    expect(a.id).toMatch(/^prod_t\d+$/);
    expect(a).toMatchObject({
      in_stock: 10,
      allow_selling_when_out_of_stock: false,
      category: null,
      price_gbp_minor: 10000,
      price_eur_minor: 10000,
    });

    const b = await makeProduct(db, {
      id: 'prod_custom',
      name: 'Custom',
      category: 'furniture',
      inStock: -3,
      allowBackorder: true,
      priceGbpMinor: 500,
      priceEurMinor: null,
    });
    expect(b).toMatchObject({
      id: 'prod_custom',
      name: 'Custom',
      category: 'furniture',
      in_stock: -3,
      allow_selling_when_out_of_stock: true,
      price_gbp_minor: 500,
      price_eur_minor: null,
    });
  });

  it('makeProduct refuses negative stock without backorder, through the table CHECK', async () => {
    await expect(makeProduct(db, { inStock: -1 })).rejects.toThrow(/products_in_stock_chk/);
  });

  it('makeCoupon belongs to the customer, defaults to a reusable 10% coupon and honours overrides', async () => {
    const customer = await makeCustomer(db);
    const a = await makeCoupon(db, customer);
    expect(a).toMatchObject({
      customer_id: customer.id,
      discount_bps: 1000,
      category: null,
      expired: false,
    });
    const b = await makeCoupon(db, customer, {
      code: 'FURN5',
      discountBps: 500,
      category: 'furniture',
      expired: true,
    });
    expect(b).toMatchObject({
      customer_id: customer.id,
      code: 'FURN5',
      discount_bps: 500,
      category: 'furniture',
      expired: true,
    });
    expect(b.code).not.toBe(a.code);
  });

  it.each([
    ['GB', 'GBP', 2000],
    ['IE', 'EUR', 2300],
    ['IE', 'GBP', 2300],
  ] as const)(
    'makeOrder for %s paying %s prices two lines like the oracle and reserves their stock',
    async (country, currency, vatBps) => {
      const customer = await makeCustomer(db, {
        deliveryCountry: country,
        orderCurrency: currency,
      });
      const sofa = await makeProduct(db, {
        category: 'furniture',
        priceGbpMinor: 12345,
        priceEurMinor: 14999,
        inStock: 10,
      });
      const cable = await makeProduct(db, { priceGbpMinor: 999, priceEurMinor: 1233, inStock: 7 });

      const order = await makeOrder(db, {
        customer,
        lines: [
          { product: sofa, quantity: 2 },
          { product: cable, quantity: 3 },
        ],
      });

      const unit = (p: typeof sofa) => (currency === 'GBP' ? p.price_gbp_minor : p.price_eur_minor);
      const expected = referencePrice(
        [
          { category: sofa.category, unitNetMinor: unit(sofa) as number, quantity: 2 },
          { category: cable.category, unitNetMinor: unit(cable) as number, quantity: 3 },
        ],
        null,
        vatBps,
      );
      expect(order).toMatchObject({
        customer_id: customer.id,
        customer_email: customer.email,
        delivery_country: country,
        currency,
        payment_status: 'pending',
        order_status: 'pending',
        vat_rate_bps: vatBps,
        subtotal_net_minor: Number(expected.subtotal),
        discount_minor: 0,
        net_total_minor: Number(expected.net),
        vat_minor: Number(expected.vat),
        total_minor: Number(expected.total),
        coupon_code: null,
      });
      expect(order.net_total_minor).toBe(order.subtotal_net_minor - order.discount_minor);
      expect(order.total_minor).toBe(order.net_total_minor + order.vat_minor);
      expect(order.order_number).toBe(100001);

      const lines = await db
        .selectFrom('order_lines')
        .selectAll()
        .where('order_id', '=', order.id)
        .orderBy('product_id')
        .execute();
      const byId = new Map(lines.map((l) => [l.product_id, l]));
      expect(byId.get(sofa.id)).toMatchObject({
        product_name: sofa.name,
        category: 'furniture',
        quantity: 2,
        unit_net_minor: unit(sofa),
        line_net_minor: (unit(sofa) as number) * 2,
        line_discount_minor: 0,
      });
      expect(byId.get(cable.id)).toMatchObject({
        category: null,
        quantity: 3,
        unit_net_minor: unit(cable),
        line_net_minor: (unit(cable) as number) * 3,
      });

      const stock = async (id: string) =>
        (await db.selectFrom('products').select('in_stock').where('id', '=', id).executeTakeFirst())
          ?.in_stock;
      expect(await stock(sofa.id)).toBe(8);
      expect(await stock(cable.id)).toBe(4);
    },
  );

  it('makeOrder expires 600 seconds after creation by default, and can be made overdue', async () => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db);
    const fresh = await makeOrder(db, { customer, lines: [{ product, quantity: 1 }] });
    const overdue = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      expiresInSeconds: -30,
    });

    const { rows } = await sql<{ id: string; seconds: number; overdue: boolean }>`
      select id, extract(epoch from expires_at - created_at)::int as seconds, expires_at < now() as overdue
      from orders`.execute(db);
    const row = (o: OrderRow) => rows.find((r) => r.id === o.id);
    expect(row(fresh)).toMatchObject({ seconds: 600, overdue: false });
    expect(row(overdue)).toMatchObject({ seconds: -30, overdue: true });
  });

  it('makeOrder leaves stock alone with reserveStock false, and refuses to oversell without backorder', async () => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db, { inStock: 2 });
    await makeOrder(db, { customer, lines: [{ product, quantity: 2 }], reserveStock: false });
    expect((await db.selectFrom('products').selectAll().executeTakeFirstOrThrow()).in_stock).toBe(
      2,
    );

    await expect(makeOrder(db, { customer, lines: [{ product, quantity: 3 }] })).rejects.toThrow(
      /products_in_stock_chk/,
    );
    expect(await count('orders')).toBe(1);
    expect(await count('order_lines')).toBe(1);

    const backorder = await makeProduct(db, { inStock: 0, allowBackorder: true });
    await makeOrder(db, { customer, lines: [{ product: backorder, quantity: 4 }] });
    expect(
      (
        await db
          .selectFrom('products')
          .select('in_stock')
          .where('id', '=', backorder.id)
          .executeTakeFirstOrThrow()
      ).in_stock,
    ).toBe(-4);
  });

  it.each([
    ['pending', 'pending', true, false, false, false],
    ['paid', 'confirmed', true, true, false, false],
    ['expired', 'cancelled', false, false, true, false],
    ['refund_pending', 'confirmed', true, true, false, false],
    ['refunded', 'refunded', false, true, false, true],
  ] as const)(
    'makeOrder with payment status %s stores order status %s (holds stock %s)',
    async (paymentStatus, orderStatus, holdsStock, paidAt, expiredAt, refundedAt) => {
      const customer = await makeCustomer(db);
      const product = await makeProduct(db, { inStock: 10 });
      const order = await makeOrder(db, {
        customer,
        lines: [{ product, quantity: 3 }],
        paymentStatus,
      });
      expect(order).toMatchObject({ payment_status: paymentStatus, order_status: orderStatus });
      expect(order.paid_at !== null).toBe(paidAt);
      expect(order.expired_at !== null).toBe(expiredAt);
      expect(order.refunded_at !== null).toBe(refundedAt);

      // An order that has given its stock back (expired, refunded) holds none: reserve then release.
      const stock = (
        await db
          .selectFrom('products')
          .select('in_stock')
          .where('id', '=', product.id)
          .executeTakeFirstOrThrow()
      ).in_stock;
      expect(stock).toBe(holdsStock ? 7 : 10);
    },
  );
});

describe('seedDemo', () => {
  it('loads the 5 customers, 6 coupons and 9 products of the seed, and a second call changes nothing', async () => {
    await seedDemo(db);
    const counts = async () => ({
      customers: await count('customers'),
      coupons: await count('discount_coupons'),
      products: await count('products'),
    });
    expect(await counts()).toEqual({ customers: 5, coupons: 6, products: 9 });

    // A row the module has changed since is not reset by the second load.
    await db.updateTable('products').set({ in_stock: 1 }).where('id', '=', 'prod_sofa').execute();
    await seedDemo(db);
    expect(await counts()).toEqual({ customers: 5, coupons: 6, products: 9 });
    expect(
      (
        await db
          .selectFrom('products')
          .select('in_stock')
          .where('id', '=', 'prod_sofa')
          .executeTakeFirstOrThrow()
      ).in_stock,
    ).toBe(1);
  });
});

describe('test boss', () => {
  it('sends to order.expire, reads the job back, and clearJobs empties the application queues', async () => {
    const boss = await testBoss();
    expect(await testBoss()).toBe(boss);

    const expireId = await boss.send(QUEUES.expire, { orderId: 'order-1' });
    const webhookId = await boss.send(QUEUES.webhookDelivery, { n: 1 });
    expect(expireId).toEqual(expect.any(String));
    expect(webhookId).toEqual(expect.any(String));

    expect(await jobsOf(db, QUEUES.expire)).toEqual([
      { id: expireId, data: { orderId: 'order-1' } },
    ]);
    expect(await jobsOf(db, QUEUES.webhookDelivery)).toEqual([{ id: webhookId, data: { n: 1 } }]);
    expect(await jobsOf(db, QUEUES.email)).toEqual([]);

    await clearJobs(db);
    expect(await jobsOf(db, QUEUES.expire)).toEqual([]);
    expect(await jobsOf(db, QUEUES.webhookDelivery)).toEqual([]);
  });

  it('globalSetup installed every application queue', async () => {
    const boss = await testBoss();
    for (const name of Object.values(QUEUES)) {
      expect(await boss.getQueue(name), name).not.toBeNull();
    }
  });

  it('starts a fresh producer after closeTestBoss', async () => {
    const first = await testBoss();
    await closeTestBoss();
    const second = await testBoss();
    expect(second).not.toBe(first);
    expect(await second.send(QUEUES.expire, { orderId: 'again' })).toEqual(expect.any(String));
  });
});

describe('installTestBoss', () => {
  // A database of its own: the point is to drop and install the `pgboss` schema, which the shared
  // database must never lose while other files run.
  it('installs the schema and every queue, and does it again after the schema was dropped', async () => {
    const adminUrl = inject('databaseUrl');
    const name = `support_boss_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;

    const asAdmin = async (statement: string) => {
      const client = new pg.Client({ connectionString: adminUrl });
      await client.connect();
      try {
        await client.query(statement);
      } finally {
        await client.end();
      }
    };

    await asAdmin(`create database ${name}`);
    const own = createDb(url.toString(), { max: 2 });
    try {
      const queues = async () =>
        (
          await sql<{ name: string }>`select name from pgboss.queue order by name`.execute(own)
        ).rows.map((row) => row.name);
      const expected = Object.values(QUEUES).sort();

      await installTestBoss(url.toString());
      expect(await queues()).toEqual(expected);

      await sql`drop schema pgboss cascade`.execute(own);
      await installTestBoss(url.toString());
      expect(await queues()).toEqual(expected);

      // Run on a database that is already installed, it changes nothing.
      await installTestBoss(url.toString());
      expect(await queues()).toEqual(expected);
    } finally {
      await own.destroy();
      await asAdmin(`drop database if exists ${name} with (force)`);
    }
  });
});

// ---- the invariant checker ------------------------------------------------------------------------

let n = 0;
const reference = () => `sim_support_${++n}`;

async function insertAttempt(database: Kysely<Database>, order: OrderRow, status: AttemptStatus) {
  return database
    .insertInto('payment_attempts')
    .values({
      order_id: order.id,
      provider: 'simulator',
      provider_reference: reference(),
      status,
      amount_minor: order.total_minor,
      currency: order.currency,
      failure_reason: null,
      completed_at: null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

async function insertNotification(
  database: Kysely<Database>,
  order: OrderRow,
  kind = 'order_confirmation',
) {
  await database
    .insertInto('email_notifications')
    .values({
      order_id: order.id,
      kind,
      to_email: order.customer_email,
      status: 'queued',
      last_error: null,
      message_id: null,
      sent_at: null,
    })
    .execute();
}

async function insertOrderRefund(
  database: Kysely<Database>,
  order: OrderRow,
  attemptId: string,
  o: { kind?: 'order' | 'unapplied_payment'; status?: 'requested' | 'succeeded' | 'failed' } = {},
) {
  await database
    .insertInto('refunds')
    .values({
      order_id: order.id,
      kind: o.kind ?? 'order',
      attempt_id: attemptId,
      amount_minor: order.total_minor,
      currency: order.currency,
      status: o.status ?? 'requested',
      provider_reference: null,
      failure_reason: null,
      unresolved_at: null,
      completed_at: null,
    })
    .execute();
}

// What a settled payment leaves behind: the one succeeded attempt and the one confirmation email.
async function addPaymentRows(database: Kysely<Database>, order: OrderRow) {
  const attempt = await insertAttempt(database, order, 'succeeded');
  await insertNotification(database, order);
  return attempt;
}

async function violationOf(run: Promise<void>): Promise<string> {
  try {
    await run;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected assertInvariants to throw, but it passed');
}

// The identity tags in a message, so a test can say "this and nothing else was reported".
const tagsOf = (message: string): string[] =>
  [...new Set(message.match(/\[[a-z-]+\]/g) ?? [])].sort();

// One customer, one product with 10 units and one order of 2 of them. A pending order is made after the
// baseline, as the real flows do; an order in another status is made by the factory without the counter
// bump that the real flow gives it, so its baseline is taken once it exists.
async function world(paymentStatus: PaymentStatus = 'pending') {
  const customer = await makeCustomer(db);
  const product = await makeProduct(db, { inStock: 10 });
  const early = paymentStatus === 'pending' ? await captureBaseline(db) : undefined;
  const order = await makeOrder(db, {
    customer,
    lines: [{ product, quantity: 2 }],
    paymentStatus,
  });
  const baseline = early ?? (await captureBaseline(db));
  return { customer, product, baseline, order };
}

describe('assertInvariants', () => {
  it('passes on a seeded database', async () => {
    await seedDemo(db);
    const baseline = await captureBaseline(db);
    await assertInvariants(db, baseline);
  });

  it('passes on an empty database', async () => {
    await assertInvariants(db, await captureBaseline(db));
  });

  it('passes with a makeOrder order created after the baseline was taken', async () => {
    const { baseline } = await world();
    await assertInvariants(db, baseline);
  });

  // What the real payment, expiry and refund flows leave behind for each status, counters included.
  async function settle(order: OrderRow, status: PaymentStatus): Promise<void> {
    if (status === 'expired') {
      await db
        .updateTable('customers')
        .set({ abandoned_orders_count: sql`abandoned_orders_count + 1` })
        .where('id', '=', order.customer_id)
        .execute();
    }
    if (status === 'paid' || status === 'refund_pending' || status === 'refunded') {
      await db
        .updateTable('customers')
        .set({ completed_orders_count: sql`completed_orders_count + 1` })
        .where('id', '=', order.customer_id)
        .execute();
      const attempt = await addPaymentRows(db, order);
      if (status === 'refund_pending') await insertOrderRefund(db, order, attempt.id);
    }
  }

  it.each(['pending', 'paid', 'expired', 'refund_pending', 'refunded'] as const)(
    'passes for a valid %s order, with the baseline taken before it and after it',
    async (status) => {
      const customer = await makeCustomer(db);
      const product = await makeProduct(db, { inStock: 10 });
      const before = await captureBaseline(db);
      const order = await makeOrder(db, {
        customer,
        lines: [{ product, quantity: 2 }],
        paymentStatus: status,
      });
      await settle(order, status);
      const after = await captureBaseline(db);
      await assertInvariants(db, before);
      await assertInvariants(db, after);
    },
  );

  it.each(['paid', 'expired', 'refund_pending', 'refunded'] as const)(
    '[counters] fails for a factory %s order against a baseline taken before it: the factory bumps no counter',
    async (status) => {
      const customer = await makeCustomer(db);
      const product = await makeProduct(db, { inStock: 10 });
      const before = await captureBaseline(db);
      const order = await makeOrder(db, {
        customer,
        lines: [{ product, quantity: 2 }],
        paymentStatus: status,
      });
      if (status !== 'expired') {
        const attempt = await addPaymentRows(db, order);
        if (status === 'refund_pending') await insertOrderRefund(db, order, attempt.id);
      }
      const message = await violationOf(assertInvariants(db, before));
      expect(tagsOf(message)).toEqual(['[counters]']);
    },
  );

  it('accepts earlier failed, cancelled and unapplied attempts next to the one succeeded attempt', async () => {
    const { baseline, order } = await world('paid');
    await addPaymentRows(db, order);
    await insertAttempt(db, order, 'failed');
    await insertAttempt(db, order, 'cancelled');
    await insertAttempt(db, order, 'succeeded_unapplied');
    await assertInvariants(db, baseline);
  });

  it('skips products and customers that did not exist at the baseline', async () => {
    const baseline = await captureBaseline(db);
    await makeProduct(db, { inStock: 3 });
    await makeCustomer(db, { completedOrdersCount: 4, abandonedOrdersCount: 5 });
    await assertInvariants(db, baseline);
  });

  it('[stock] fails when a product has one unit fewer than the orders account for', async () => {
    const { baseline, product } = await world();
    await db
      .updateTable('products')
      .set({ in_stock: sql`in_stock - 1` })
      .where('id', '=', product.id)
      .execute();
    const message = await violationOf(assertInvariants(db, baseline));
    expect(tagsOf(message)).toEqual(['[stock]']);
    expect(message).toContain(product.id);
  });

  it('[stock] fails when an order was expired but its units were not given back', async () => {
    const { baseline, product, order } = await world();
    await db
      .updateTable('orders')
      .set({ payment_status: 'expired', order_status: 'cancelled', expired_at: sql`now()` })
      .where('id', '=', order.id)
      .execute();
    await db
      .updateTable('customers')
      .set({ abandoned_orders_count: sql`abandoned_orders_count + 1` })
      .where('id', '=', order.customer_id)
      .execute();
    // An expired order holds no units, so the product should be back at 10; it is still at 8.
    const message = await violationOf(assertInvariants(db, baseline));
    expect(tagsOf(message)).toEqual(['[stock]']);
    expect(message).toContain(product.id);
  });

  it.each(['completed_orders_count', 'abandoned_orders_count'] as const)(
    '[counters] fails when %s is one too high',
    async (column) => {
      const { baseline, customer } = await world();
      await db
        .updateTable('customers')
        .set(
          column === 'completed_orders_count'
            ? { completed_orders_count: sql`completed_orders_count + 1` }
            : { abandoned_orders_count: sql`abandoned_orders_count + 1` },
        )
        .where('id', '=', customer.id)
        .execute();
      const message = await violationOf(assertInvariants(db, baseline));
      expect(tagsOf(message)).toEqual(['[counters]']);
      expect(message).toContain(customer.id);
      expect(message).toContain(column);
    },
  );

  it('[counters] fails when an order was paid but the completed counter was not raised', async () => {
    const { baseline, order } = await world();
    await db
      .updateTable('orders')
      .set({ payment_status: 'paid', order_status: 'confirmed', paid_at: sql`now()` })
      .where('id', '=', order.id)
      .execute();
    await addPaymentRows(db, order);
    const message = await violationOf(assertInvariants(db, baseline));
    expect(tagsOf(message)).toEqual(['[counters]']);
  });

  it('[paid-family] fails for an order set to paid with no attempt and no notification', async () => {
    const { baseline, order } = await world();
    await db
      .updateTable('orders')
      .set({ payment_status: 'paid', order_status: 'confirmed' })
      .where('id', '=', order.id)
      .execute();
    const message = await violationOf(assertInvariants(db, baseline));
    expect(tagsOf(message)).toEqual(['[paid-family]']);
    expect(message).toContain(`ORD-${order.order_number}`);
    expect(message).toMatch(/0 succeeded attempts/);
    expect(message).toMatch(/0 notifications/);
  });

  it.each(['paid', 'refund_pending', 'refunded'] as const)(
    '[paid-family] applies to a %s order: it has no attempt and no notification',
    async (status) => {
      const { baseline, order } = await world(status);
      const message = await violationOf(assertInvariants(db, baseline));
      expect(tagsOf(message)).toContain('[paid-family]');
      expect(message).toContain(`ORD-${order.order_number}`);
      expect(message).toMatch(/0 succeeded attempts/);
    },
  );

  it('[paid-family] fails for a second succeeded attempt (made by dropping the unique index inside a rolled-back transaction)', async () => {
    const { baseline, order } = await world('paid');
    await addPaymentRows(db, order);
    await assertInvariants(db, baseline);

    const message = await violationOf(
      db.transaction().execute(async (trx) => {
        await sql`drop index payment_attempts_one_succeeded_uq`.execute(trx);
        await insertAttempt(trx, order, 'succeeded');
        await assertInvariants(trx, baseline);
      }),
    );
    expect(tagsOf(message)).toEqual(['[paid-family]']);
    expect(message).toMatch(/2 succeeded attempts/);

    // The rollback kept the index: the corruption was real only inside the transaction.
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from pg_indexes where indexname = 'payment_attempts_one_succeeded_uq'`.execute(
      db,
    );
    expect(rows[0]?.n).toBe(1);
  });

  it('[paid-family] fails for a second notification of another kind', async () => {
    const { baseline, order } = await world('paid');
    await addPaymentRows(db, order);
    await insertNotification(db, order, 'other_notice');
    const message = await violationOf(assertInvariants(db, baseline));
    expect(tagsOf(message)).toEqual(['[paid-family]']);
    expect(message).toMatch(/2 notifications/);
  });

  it('[refund-pending] fails for a refund_pending order with no refund, and passes once it has one', async () => {
    const { baseline, order } = await world('refund_pending');
    const attempt = await addPaymentRows(db, order);
    const message = await violationOf(assertInvariants(db, baseline));
    expect(tagsOf(message)).toEqual(['[refund-pending]']);
    expect(message).toContain(`ORD-${order.order_number}`);
    expect(message).toMatch(/0 requested order refunds/);

    await insertOrderRefund(db, order, attempt.id);
    await assertInvariants(db, baseline);
  });

  it('[refund-pending] fails for two requested order refunds (made inside a rolled-back transaction that drops the unique index)', async () => {
    const { baseline, order } = await world('refund_pending');
    const attempt = await addPaymentRows(db, order);
    await insertOrderRefund(db, order, attempt.id);
    await assertInvariants(db, baseline);

    const message = await violationOf(
      db.transaction().execute(async (trx) => {
        await sql`drop index refunds_one_order_refund_uq`.execute(trx);
        await insertOrderRefund(trx, order, attempt.id);
        await assertInvariants(trx, baseline);
      }),
    );
    expect(tagsOf(message)).toEqual(['[refund-pending]']);
    expect(message).toMatch(/2 requested order refunds/);
  });

  it('[refund-pending] fails when the only order refund is a declined one', async () => {
    const { baseline, order } = await world('refund_pending');
    const attempt = await addPaymentRows(db, order);
    await insertOrderRefund(db, order, attempt.id, { status: 'failed' });
    const message = await violationOf(assertInvariants(db, baseline));
    expect(tagsOf(message)).toEqual(['[refund-pending]']);
    expect(message).toMatch(/0 requested order refunds/);
  });

  it('[refund-pending] does not count the refund of an unapplied payment as the order refund', async () => {
    const { baseline, order } = await world('refund_pending');
    await addPaymentRows(db, order);
    const unapplied = await insertAttempt(db, order, 'succeeded_unapplied');
    await insertOrderRefund(db, order, unapplied.id, { kind: 'unapplied_payment' });
    const message = await violationOf(assertInvariants(db, baseline));
    expect(tagsOf(message)).toEqual(['[refund-pending]']);
    expect(message).toMatch(/0 requested order refunds/);
  });

  it('[open-attempt] fails for an initiated attempt on an expired order', async () => {
    const { baseline, order } = await world('expired');
    await assertInvariants(db, baseline);
    await insertAttempt(db, order, 'initiated');
    const message = await violationOf(assertInvariants(db, baseline));
    expect(tagsOf(message)).toEqual(['[open-attempt]']);
    expect(message).toContain(`ORD-${order.order_number}`);
  });

  it('allows an initiated attempt on a pending order', async () => {
    const { baseline, order } = await world();
    await insertAttempt(db, order, 'initiated');
    await assertInvariants(db, baseline);
  });

  it('lists every violated identity in one error', async () => {
    const { baseline, product, customer } = await world();
    await db
      .updateTable('products')
      .set({ in_stock: sql`in_stock - 1` })
      .where('id', '=', product.id)
      .execute();
    await db
      .updateTable('customers')
      .set({ completed_orders_count: sql`completed_orders_count + 1` })
      .where('id', '=', customer.id)
      .execute();
    const message = await violationOf(assertInvariants(db, baseline));
    expect(tagsOf(message)).toEqual(['[counters]', '[stock]']);
  });
});
