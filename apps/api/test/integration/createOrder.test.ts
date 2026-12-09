import { randomUUID } from 'node:crypto';
import { OrderDetailDto, QuoteResponse, type ErrorCode } from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import { sql, type Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { Database } from '../../src/db/types.ts';
import { buildApp } from '../../src/http/app.ts';
import { loadOrderDetail } from '../../src/modules/orders/detail.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss, jobsOf, testBoss } from '../support/boss.ts';
import { closeTestDb, resetDb, seedDemo } from '../support/db.ts';
import { testConfig } from '../support/env.ts';
import { makeCoupon, makeCustomer, makeProduct } from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { waitForLockWait } from '../support/locks.ts';
import { referencePrice, type OracleCoupon, type OraclePrice } from '../support/pricingOracle.ts';

// I1, I2 and I4's neighbours, and I3 and I5 through the API (design sections 8 and 13): `POST
// /api/orders` over the real application and a real Postgres. Expected totals are never typed from the
// seed: they come from `referencePrice`, the BigInt oracle of U1 to U3, applied to the rows read back
// from the database. The VAT rates are the one number written out, so a wrong rate cannot hide behind
// a lookup that is wrong the same way.

const EXPIRY_SECONDS = 900; // not the default of 600, so a hard-coded value would show

let ctx: TestApp;
let racers: Kysely<Database>; // sixteen connections: the concurrent requests, and the lock holder
let raceApp: TestApp;
let baseline: Baseline;

beforeAll(async () => {
  ctx = await startTestApp({ configOverrides: { ORDER_EXPIRY_SECONDS: String(EXPIRY_SECONDS) } });
  racers = createDb(inject('databaseUrl'), { max: 16 });
  const logs: string[] = [];
  const app = buildApp({
    config: testConfig(inject('databaseUrl'), { LOG_LEVEL: 'info' }),
    db: racers,
    boss: await testBoss(),
    ports: { payment: new SimulatedPaymentProvider() },
    readiness: async () => {},
    lifecycle: { draining: false },
    logStream: { write: (message: string) => void logs.push(message.trimEnd()) },
  });
  await app.ready();
  raceApp = { app, db: racers, logs, stop: () => app.close() };
});

afterAll(async () => {
  await raceApp.stop();
  await racers.destroy();
  await ctx.stop();
  await closeTestBoss();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(ctx.db);
  await clearJobs(ctx.db);
  await seedDemo(ctx.db);
  ctx.logs.length = 0;
  raceApp.logs.length = 0;
  baseline = await captureBaseline(ctx.db);
});

afterEach(async () => {
  await assertInvariants(ctx.db, baseline);
});

type CartLineInput = { productId: string; quantity: number };

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';
const VAT = { GB: 2000, IE: 2300 } as const;

// ---- helpers -----------------------------------------------------------------------------------

function post(
  payload: unknown,
  o: { key?: string | null; app?: TestApp['app'] } = {},
): Promise<LightMyRequestResponse> {
  const key = o.key === undefined ? randomUUID() : o.key;
  return (o.app ?? ctx.app).inject({
    method: 'POST',
    url: '/api/orders',
    payload: payload as object,
    headers: key === null ? {} : { 'idempotency-key': key },
  });
}

function orderBody(
  email: string,
  lines: CartLineInput[],
  extra: { couponCode?: string; expectedTotalMinor?: number } = {},
) {
  return { email, lines, ...extra };
}

async function created(
  email: string,
  lines: CartLineInput[],
  extra: { couponCode?: string; expectedTotalMinor?: number } = {},
) {
  const response = await post(orderBody(email, lines, extra));
  expect(response.statusCode, response.body).toBe(201);
  return OrderDetailDto.parse(response.json());
}

// Everything a rejected create must leave alone: the order tables, the idempotency keys, the job
// table and every product's stock.
async function footprint() {
  const count = async (table: string): Promise<number> => {
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from ${sql.table(table)}`.execute(ctx.db);
    return rows[0]?.n ?? 0;
  };
  const stock = await ctx.db
    .selectFrom('products')
    .select(['id', 'in_stock'])
    .orderBy('id')
    .execute();
  return {
    orders: await count('orders'),
    orderLines: await count('order_lines'),
    orderEvents: await count('order_events'),
    idempotencyKeys: await count('idempotency_keys'),
    attempts: await count('payment_attempts'),
    notifications: await count('email_notifications'),
    refunds: await count('refunds'),
    jobs: await count('pgboss.job'),
    stock,
  };
}

async function expectRejected(
  response: LightMyRequestResponse,
  status: number,
  code: ErrorCode,
  before: Awaited<ReturnType<typeof footprint>>,
) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers['content-type']).toBe(PROBLEM_JSON);
  expect(response.json<{ code: string }>().code).toBe(code);
  expect(await footprint(), 'a rejected create must write nothing').toEqual(before);
}

// The database's clock in milliseconds, truncated like the `serverNow` the API reports.
async function databaseNow(): Promise<number> {
  const { rows } = await sql<{ t: Date }>`select clock_timestamp() as t`.execute(ctx.db);
  return (rows[0]?.t ?? new Date(Number.NaN)).getTime();
}

async function stockOf(productId: string): Promise<number> {
  const row = await ctx.db
    .selectFrom('products')
    .select('in_stock')
    .where('id', '=', productId)
    .executeTakeFirstOrThrow();
  return row.in_stock;
}

async function customerRow(id: string) {
  return ctx.db.selectFrom('customers').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

async function orderRow(id: string) {
  return ctx.db.selectFrom('orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

// The exact price of a cart for the customer with this email, from the rows in the database.
async function oracleFor(email: string, lines: CartLineInput[], couponCode: string | null) {
  const customer = await ctx.db
    .selectFrom('customers')
    .selectAll()
    .where(sql<boolean>`lower(email) = ${email.trim().toLowerCase()}`)
    .executeTakeFirstOrThrow();
  const merged = new Map<string, number>();
  for (const l of lines) merged.set(l.productId, (merged.get(l.productId) ?? 0) + l.quantity);
  const sorted = [...merged]
    .map(([productId, quantity]) => ({ productId, quantity }))
    .sort((a, b) => (a.productId < b.productId ? -1 : 1));
  const rows = await ctx.db
    .selectFrom('products')
    .selectAll()
    .where(
      'id',
      'in',
      sorted.map((l) => l.productId),
    )
    .execute();
  const oracleLines = sorted.map(({ productId, quantity }) => {
    const row = rows.find((r) => r.id === productId);
    if (!row) throw new Error(`no product ${productId}`);
    const unit = customer.order_currency === 'GBP' ? row.price_gbp_minor : row.price_eur_minor;
    if (unit === null) throw new Error(`no price for ${productId}`);
    return { category: row.category, unitNetMinor: unit, quantity };
  });
  let coupon: OracleCoupon = null;
  if (couponCode !== null) {
    const row = await ctx.db
      .selectFrom('discount_coupons')
      .selectAll()
      .where('customer_id', '=', customer.id)
      .where(sql<boolean>`upper(code) = ${couponCode.trim().toUpperCase()}`)
      .executeTakeFirstOrThrow();
    coupon = { discountBps: row.discount_bps, category: row.category };
  }
  return {
    customer,
    sorted,
    price: referencePrice(oracleLines, coupon, VAT[customer.delivery_country]),
  };
}

function expectMatches(body: OrderDetailDto, price: OraclePrice, vatRateBps: number) {
  expect(body.subtotalNetMinor).toBe(Number(price.subtotal));
  expect(body.discountMinor).toBe(Number(price.discount));
  expect(body.netTotalMinor).toBe(Number(price.net));
  expect(body.vatRateBps).toBe(vatRateBps);
  expect(body.vatMinor).toBe(Number(price.vat));
  expect(body.totalMinor).toBe(Number(price.total));
  expect(body.lines.map((l) => l.lineDiscountMinor)).toEqual(price.lineDiscount.map(Number));
}

// ---- I1: one order per seeded customer ---------------------------------------------------------

const CARTS = [
  {
    name: 'Alice (GB, GBP)',
    email: 'alice@example.com',
    country: 'GB',
    currency: 'GBP',
    lines: [
      { productId: 'prod_sofa', quantity: 1 },
      { productId: 'prod_notebook', quantity: 2 },
    ],
  },
  {
    name: 'Brian (IE, EUR)',
    email: 'brian@example.com',
    country: 'IE',
    currency: 'EUR',
    lines: [
      { productId: 'prod_desk', quantity: 1 },
      { productId: 'prod_notebook', quantity: 3 },
    ],
  },
  {
    name: 'Ciara (IE, GBP)',
    email: 'ciara@example.com',
    country: 'IE',
    currency: 'GBP',
    lines: [{ productId: 'prod_headphones', quantity: 2 }],
  },
  {
    name: 'David (GB, EUR)',
    email: 'david@example.com',
    country: 'GB',
    currency: 'EUR',
    lines: [
      { productId: 'prod_notebook', quantity: 1 },
      { productId: 'prod_giftwrap', quantity: 2 },
    ],
  },
  {
    name: 'Emma (GB, GBP)',
    email: 'emma@example.com',
    country: 'GB',
    currency: 'GBP',
    lines: [{ productId: 'prod_armchair', quantity: 1 }],
  },
] as const;

describe('creating an order (I1)', () => {
  it.each(CARTS)('creates the order of $name', async (c) => {
    const lines = c.lines.map((l) => ({ ...l }));
    const stockBefore = new Map<string, number>();
    for (const l of lines) stockBefore.set(l.productId, await stockOf(l.productId));

    // Bracketed by the database's own clock, not the test machine's: after the machine sleeps, the
    // container's clock can lag the host's by minutes until it is resynchronised.
    const before = await databaseNow();
    const body = await created(c.email, lines);
    const after = await databaseNow();
    const { customer, price, sorted } = await oracleFor(c.email, lines, null);

    // What the customer's record decides.
    expect(body.currency).toBe(c.currency);
    expect(body.deliveryCountry).toBe(c.country);
    expect(body.customerId).toBe(customer.id);
    expect(body.customerName).toBe(customer.name);
    expect(body.customerEmail).toBe(customer.email);
    expectMatches(body, price, VAT[c.country]);
    expect(body.coupon).toBeNull();
    expect(body.lines.map((l) => [l.productId, l.quantity])).toEqual(
      sorted.map((l) => [l.productId, l.quantity]),
    );

    // A fresh order: pending, payable, no history yet but its own creation.
    expect(body.orderNumber).toBe(100001);
    expect(body.orderRef).toBe('ORD-100001');
    expect(body.paymentStatus).toBe('pending');
    expect(body.orderStatus).toBe('pending');
    expect(body.availableActions).toEqual(['pay']);
    expect(body.paidAt).toBeNull();
    expect(body.expiredAt).toBeNull();
    expect(body.refundedAt).toBeNull();
    expect(body.attempts).toEqual([]);
    expect(body.refunds).toEqual([]);
    expect(body.notifications).toEqual([]);
    expect(body.flags).toEqual({
      hasUnresolvedRefund: false,
      hasUnappliedPayment: false,
      hasIgnoredPaymentEvent: false,
    });

    // The countdown: expiresAt is the configured number of seconds after creation, and serverNow is
    // the database clock, read while the order was being created.
    expect(Date.parse(body.expiresAt) - Date.parse(body.createdAt)).toBe(EXPIRY_SECONDS * 1000);
    expect(Date.parse(body.serverNow)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(body.serverNow)).toBeLessThanOrEqual(after);

    // What was stored is what was answered.
    const row = await orderRow(body.id);
    expect(row).toMatchObject({
      order_number: body.orderNumber,
      customer_id: customer.id,
      customer_email: customer.email,
      delivery_country: c.country,
      currency: c.currency,
      order_status: 'pending',
      payment_status: 'pending',
      subtotal_net_minor: body.subtotalNetMinor,
      discount_minor: body.discountMinor,
      net_total_minor: body.netTotalMinor,
      vat_rate_bps: body.vatRateBps,
      vat_minor: body.vatMinor,
      total_minor: body.totalMinor,
      coupon_code: null,
      coupon_discount_bps: null,
      coupon_category: null,
      paid_at: null,
      expired_at: null,
      refunded_at: null,
    });
    expect(row.created_at.toISOString()).toBe(body.createdAt);
    expect(row.expires_at.toISOString()).toBe(body.expiresAt);

    const stored = await ctx.db
      .selectFrom('order_lines')
      .selectAll()
      .where('order_id', '=', body.id)
      .execute();
    expect(stored).toHaveLength(body.lines.length);
    for (const line of body.lines) {
      expect(stored.find((s) => s.product_id === line.productId)).toMatchObject({
        id: line.id,
        product_name: line.name,
        category: line.category,
        quantity: line.quantity,
        unit_net_minor: line.unitNetMinor,
        line_net_minor: line.lineNetMinor,
        line_discount_minor: line.lineDiscountMinor,
      });
    }

    // The units are reserved.
    for (const l of lines) {
      expect(await stockOf(l.productId)).toBe((stockBefore.get(l.productId) ?? 0) - l.quantity);
    }

    // One event: who, what, and ids and amounts only.
    const events = await ctx.db
      .selectFrom('order_events')
      .selectAll()
      .where('order_id', '=', body.id)
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'order_created',
      actor: 'customer',
      data: { customerId: customer.id, totalMinor: body.totalMinor, currency: c.currency },
    });
    expect(Object.keys(events[0]?.data ?? {}).sort()).toEqual([
      'currency',
      'customerId',
      'totalMinor',
    ]);

    // The only other effect: the delayed expiry job, due when the order expires.
    const jobs = await jobsOf(ctx.db, 'order.expire');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toEqual({ orderId: body.id });
    const { rows } = await sql<{ due: boolean }>`
      select j.start_after = o.expires_at as due
      from pgboss.job j join orders o on o.id = (j.data ->> 'orderId')::uuid
      where j.name = 'order.expire'`.execute(ctx.db);
    expect(rows).toEqual([{ due: true }]);
    const { rows: all } = await sql<{ n: number }>`
      select count(*)::int as n from pgboss.job`.execute(ctx.db);
    expect(all[0]?.n).toBe(1);
  });

  it('answers with exactly the members of the schema, as application/json', async () => {
    const response = await post(
      orderBody('alice@example.com', [{ productId: 'prod_sofa', quantity: 1 }]),
    );
    expect(response.statusCode).toBe(201);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.json()).toEqual(OrderDetailDto.parse(response.json()));
  });

  it('numbers orders in sequence', async () => {
    const first = await created('alice@example.com', [{ productId: 'prod_notebook', quantity: 1 }]);
    const second = await created('alice@example.com', [
      { productId: 'prod_notebook', quantity: 1 },
    ]);
    expect([first.orderNumber, second.orderNumber]).toEqual([100001, 100002]);
    expect(second.orderRef).toBe('ORD-100002');
  });

  it('merges a product that appears on two lines into one order line', async () => {
    const body = await created('emma@example.com', [
      { productId: 'prod_notebook', quantity: 2 },
      { productId: 'prod_headphones', quantity: 1 },
      { productId: 'prod_notebook', quantity: 3 },
    ]);
    expect(body.lines.map((l) => [l.productId, l.quantity])).toEqual([
      ['prod_headphones', 1],
      ['prod_notebook', 5],
    ]);
    expect(await stockOf('prod_notebook')).toBe(95);
  });

  it('keeps the snapshot: a later change of price or name does not touch the order', async () => {
    const body = await created('alice@example.com', [{ productId: 'prod_sofa', quantity: 1 }]);
    await ctx.db
      .updateTable('products')
      .set({ price_gbp_minor: 1, name: 'Renamed sofa' })
      .where('id', '=', 'prod_sofa')
      .execute();
    const reread = await loadOrderDetail(ctx.db, body.id);
    expect(reread?.lines[0]).toMatchObject({
      name: 'Sofa',
      unitNetMinor: 49900,
      lineNetMinor: 49900,
    });
    expect(reread?.totalMinor).toBe(body.totalMinor);
  });
});

// ---- the coupon --------------------------------------------------------------------------------

describe('a coupon', () => {
  it("applies the customer's code however it is typed, and snapshots it on the order", async () => {
    const lines = [
      { productId: 'prod_sofa', quantity: 1 },
      { productId: 'prod_notebook', quantity: 2 },
    ];
    const body = await created('alice@example.com', lines, { couponCode: ' save10 ' });
    const { price } = await oracleFor('alice@example.com', lines, 'SAVE10');
    expectMatches(body, price, 2000);
    expect(body.discountMinor).toBeGreaterThan(0);
    expect(body.coupon).toEqual({ code: 'SAVE10', discountBps: 1000, category: null });
    expect(await orderRow(body.id)).toMatchObject({
      coupon_code: 'SAVE10',
      coupon_discount_bps: 1000,
      coupon_category: null,
    });
    expect(body.lines.every((l) => l.lineDiscountMinor > 0)).toBe(true);
  });

  it('discounts only the lines of the coupon category, and stores the category', async () => {
    const lines = [
      { productId: 'prod_sofa', quantity: 1 },
      { productId: 'prod_notebook', quantity: 2 },
    ];
    const body = await created('alice@example.com', lines, { couponCode: 'FURN15' });
    const { price } = await oracleFor('alice@example.com', lines, 'FURN15');
    expectMatches(body, price, 2000);
    expect(body.coupon).toEqual({ code: 'FURN15', discountBps: 1500, category: 'furniture' });
    expect(body.lines.find((l) => l.productId === 'prod_sofa')?.lineDiscountMinor).toBeGreaterThan(
      0,
    );
    expect(body.lines.find((l) => l.productId === 'prod_notebook')?.lineDiscountMinor).toBe(0);
    expect(await orderRow(body.id)).toMatchObject({
      coupon_code: 'FURN15',
      coupon_discount_bps: 1500,
      coupon_category: 'furniture',
    });
  });

  it('treats a blank code as no coupon', async () => {
    const body = await created('alice@example.com', [{ productId: 'prod_sofa', quantity: 1 }], {
      couponCode: '   ',
    });
    expect(body.coupon).toBeNull();
    expect(body.discountMinor).toBe(0);
  });

  it.each([
    [
      'an unknown code',
      'alice@example.com',
      [{ productId: 'prod_sofa', quantity: 1 }],
      'NOSUCH',
      'unknown',
    ],
    [
      'an expired code',
      'alice@example.com',
      [{ productId: 'prod_sofa', quantity: 1 }],
      'OLD20',
      'expired',
    ],
    [
      "another customer's code",
      'emma@example.com',
      [{ productId: 'prod_armchair', quantity: 1 }],
      'SAVE10',
      'unknown',
    ],
    [
      'a category code with no line of that category',
      'david@example.com',
      [{ productId: 'prod_notebook', quantity: 1 }],
      'NOMATCH',
      'no_eligible_lines',
    ],
  ] as const)(
    'rejects %s with 422 coupon_invalid and writes nothing',
    async (_n, email, lines, code, reason) => {
      const before = await footprint();
      const response = await post(
        orderBody(
          email,
          lines.map((l) => ({ ...l })),
          { couponCode: code },
        ),
      );
      await expectRejected(response, 422, 'coupon_invalid', before);
      expect(response.json<{ reason: string }>().reason).toBe(reason);
    },
  );

  it('rejects a coupon that would leave nothing to pay (zero_total) with 422, and stores nothing', async () => {
    const alice = await customerRow('cus_alice');
    const cheap = await makeProduct(ctx.db, { priceGbpMinor: 1, priceEurMinor: 1 });
    await makeCoupon(ctx.db, alice, { code: 'HALFOFF', discountBps: 5000 });
    baseline = await captureBaseline(ctx.db);
    const before = await footprint();
    const response = await post(
      orderBody('alice@example.com', [{ productId: cheap.id, quantity: 1 }], {
        couponCode: 'halfoff',
      }),
    );
    await expectRejected(response, 422, 'coupon_invalid', before);
    expect(response.json<{ reason: string }>().reason).toBe('zero_total');
  });

  it('rejects a coupon that discounts nothing (no_effect) with 422', async () => {
    const alice = await customerRow('cus_alice');
    const cheap = await makeProduct(ctx.db, { priceGbpMinor: 1, priceEurMinor: 1 });
    await makeCoupon(ctx.db, alice, { code: 'TINY', discountBps: 1 });
    baseline = await captureBaseline(ctx.db);
    const before = await footprint();
    const response = await post(
      orderBody('alice@example.com', [{ productId: cheap.id, quantity: 1 }], {
        couponCode: 'tiny',
      }),
    );
    await expectRejected(response, 422, 'coupon_invalid', before);
    expect(response.json<{ reason: string }>().reason).toBe('no_effect');
  });
});

// ---- expectedTotalMinor ------------------------------------------------------------------------

describe('the total the customer reviewed', () => {
  const lines = [
    { productId: 'prod_sofa', quantity: 1 },
    { productId: 'prod_notebook', quantity: 2 },
  ];

  async function quotedTotal(): Promise<number> {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders/quote',
      payload: orderBody('alice@example.com', lines),
    });
    return QuoteResponse.parse(response.json()).totalMinor;
  }

  it('creates the order when expectedTotalMinor is the computed total', async () => {
    const total = await quotedTotal();
    const body = await created('alice@example.com', lines, { expectedTotalMinor: total });
    expect(body.totalMinor).toBe(total);
  });

  it('answers 409 price_changed with the fresh quote when it is not, and writes nothing', async () => {
    const total = await quotedTotal();
    const before = await footprint();
    const response = await post(
      orderBody('alice@example.com', lines, { expectedTotalMinor: total + 1 }),
    );
    await expectRejected(response, 409, 'price_changed', before);
    const problem = response.json<{ quote: unknown }>();
    const fresh = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders/quote',
      payload: orderBody('alice@example.com', lines),
    });
    expect(problem.quote).toEqual(fresh.json());
    expect(QuoteResponse.parse(problem.quote).totalMinor).toBe(total);
  });

  it('notices a price that moved after the customer saw the quote', async () => {
    const total = await quotedTotal();
    await ctx.db
      .updateTable('products')
      .set({ price_gbp_minor: 50000 })
      .where('id', '=', 'prod_sofa')
      .execute();
    const before = await footprint();
    const response = await post(
      orderBody('alice@example.com', lines, { expectedTotalMinor: total }),
    );
    await expectRejected(response, 409, 'price_changed', before);
    expect(response.json<{ quote: { totalMinor: number } }>().quote.totalMinor).not.toBe(total);
  });

  it('does not require it', async () => {
    const response = await post(orderBody('alice@example.com', lines));
    expect(response.statusCode).toBe(201);
  });
});

// ---- I2: the customer ---------------------------------------------------------------------------

describe('the customer (I2)', () => {
  const sofa = [{ productId: 'prod_sofa', quantity: 1 }];

  it('rejects an unknown address with 422 customer_email_unknown and no side effects', async () => {
    const before = await footprint();
    const response = await post(orderBody('nobody@example.com', sofa));
    await expectRejected(response, 422, 'customer_email_unknown', before);
  });

  it.each([
    ['a missing email', { lines: [{ productId: 'prod_sofa', quantity: 1 }] }],
    [
      'a malformed email',
      { email: 'not-an-email', lines: [{ productId: 'prod_sofa', quantity: 1 }] },
    ],
    ['an empty email', { email: '', lines: [{ productId: 'prod_sofa', quantity: 1 }] }],
    [
      'an email longer than 254 characters',
      { email: `${'a'.repeat(250)}@example.com`, lines: [{ productId: 'prod_sofa', quantity: 1 }] },
    ],
    ['an email that is not text', { email: 42, lines: [{ productId: 'prod_sofa', quantity: 1 }] }],
  ])('rejects %s with 400 validation_error and no side effects', async (_name, payload) => {
    const before = await footprint();
    const response = await post(payload);
    await expectRejected(response, 400, 'validation_error', before);
  });

  it('matches an address with surrounding whitespace and any case', async () => {
    const body = await created('  ALICE@Example.COM ', sofa);
    expect(body.customerId).toBe('cus_alice');
    expect(body.customerEmail).toBe('alice@example.com');
  });

  it('matches a stored mixed-case address, and the order keeps the stored spelling', async () => {
    const customer = await makeCustomer(ctx.db, { email: 'Mixed.Case@Example.com' });
    const product = await makeProduct(ctx.db);
    baseline = await captureBaseline(ctx.db);
    const body = await created('mixed.case@example.com', [{ productId: product.id, quantity: 1 }]);
    expect(body.customerId).toBe(customer.id);
    expect(body.customerEmail).toBe('Mixed.Case@Example.com');
    expect((await orderRow(body.id)).customer_email).toBe('Mixed.Case@Example.com');
  });
});

// ---- the precedence of the rejections ------------------------------------------------------------

describe('which rejection wins', () => {
  // One request that is wrong in every way, then the same request with one fault fixed at a time, in
  // the order of design section 7: the body, the customer, the product, the coupon, the total the
  // customer reviewed, and last the stock.
  it('reports 400, then the customer, the product, the coupon, the price and the stock, in that order', async () => {
    const monitorOnly = [{ productId: 'prod_monitor', quantity: 1 }]; // sold out
    const before = await footprint();
    const fresh = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders/quote',
      payload: orderBody('brian@example.com', monitorOnly),
    });
    const freshTotal = QuoteResponse.parse(fresh.json()).totalMinor;

    const steps: [string, unknown, number, ErrorCode][] = [
      [
        'a quantity of 0 (400) beats everything',
        {
          email: 'nobody@example.com',
          lines: [{ productId: 'prod_nosuch', quantity: 0 }],
          couponCode: 'NOSUCH',
          expectedTotalMinor: 1,
        },
        400,
        'validation_error',
      ],
      [
        'an unknown customer beats an unknown product',
        {
          email: 'nobody@example.com',
          lines: [{ productId: 'prod_nosuch', quantity: 1 }],
          couponCode: 'NOSUCH',
          expectedTotalMinor: 1,
        },
        422,
        'customer_email_unknown',
      ],
      [
        'an unknown product beats a bad coupon',
        {
          email: 'brian@example.com',
          lines: [{ productId: 'prod_nosuch', quantity: 1 }],
          couponCode: 'NOSUCH',
          expectedTotalMinor: 1,
        },
        422,
        'product_not_purchasable',
      ],
      [
        'a product with no price in the currency beats a bad coupon',
        {
          email: 'brian@example.com',
          lines: [{ productId: 'prod_laptop', quantity: 1 }], // pounds only; Brian pays in euros
          couponCode: 'NOSUCH',
          expectedTotalMinor: 1,
        },
        422,
        'product_not_purchasable',
      ],
      [
        'a bad coupon beats a stale total and a short product',
        {
          email: 'brian@example.com',
          lines: monitorOnly,
          couponCode: 'NOSUCH',
          expectedTotalMinor: 1,
        },
        422,
        'coupon_invalid',
      ],
      [
        'a stale total beats a short product',
        { email: 'brian@example.com', lines: monitorOnly, expectedTotalMinor: freshTotal + 1 },
        409,
        'price_changed',
      ],
      [
        'a short product is what is left',
        { email: 'brian@example.com', lines: monitorOnly, expectedTotalMinor: freshTotal },
        409,
        'insufficient_stock',
      ],
    ];
    for (const [label, payload, status, code] of steps) {
      const response = await post(payload);
      expect(response.statusCode, `${label}: ${response.body}`).toBe(status);
      expect(response.json<{ code: string }>().code, label).toBe(code);
    }
    expect(await footprint(), 'no rejection wrote anything').toEqual(before);
  });

  it('names the product in product_not_purchasable', async () => {
    const response = await post(
      orderBody('brian@example.com', [{ productId: 'prod_laptop', quantity: 1 }]),
    );
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      code: 'product_not_purchasable',
      productId: 'prod_laptop',
      reason: 'no_price_in_currency',
    });
  });
});

// ---- the body ----------------------------------------------------------------------------------

describe('the body', () => {
  it.each([
    ['no lines', { email: 'alice@example.com', lines: [] }],
    [
      'an unknown member',
      { email: 'alice@example.com', lines: [{ productId: 'prod_sofa', quantity: 1 }], extra: 1 },
    ],
    [
      'a quantity of 0',
      { email: 'alice@example.com', lines: [{ productId: 'prod_sofa', quantity: 0 }] },
    ],
    [
      'a quantity of 100',
      { email: 'alice@example.com', lines: [{ productId: 'prod_sofa', quantity: 100 }] },
    ],
    [
      'a fractional quantity',
      { email: 'alice@example.com', lines: [{ productId: 'prod_sofa', quantity: 1.5 }] },
    ],
    [
      'an expected total of 0',
      {
        email: 'alice@example.com',
        lines: [{ productId: 'prod_sofa', quantity: 1 }],
        expectedTotalMinor: 0,
      },
    ],
    [
      'an expected total that is not a whole number',
      {
        email: 'alice@example.com',
        lines: [{ productId: 'prod_sofa', quantity: 1 }],
        expectedTotalMinor: 10.5,
      },
    ],
    [
      'more than 99 of one product across lines',
      {
        email: 'alice@example.com',
        lines: [
          { productId: 'prod_notebook', quantity: 60 },
          { productId: 'prod_notebook', quantity: 40 },
        ],
      },
    ],
  ])('rejects %s with 400 validation_error and writes nothing', async (_name, payload) => {
    const before = await footprint();
    const response = await post(payload);
    await expectRejected(response, 400, 'validation_error', before);
  });

  it('does not echo the request in the problem body', async () => {
    const response = await post({ email: 'secret.person@example.com', lines: [], note: 'x' });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('secret.person@example.com');
  });
});

// ---- the logs -----------------------------------------------------------------------------------

describe('personal data', () => {
  it('writes no email address to a log line, whatever the outcome', async () => {
    await created('alice@example.com', [{ productId: 'prod_sofa', quantity: 1 }]);
    await post(orderBody('nobody@example.com', [{ productId: 'prod_sofa', quantity: 1 }]));
    await post({ email: 'bad-address', lines: [] });
    await post(orderBody('brian@example.com', [{ productId: 'prod_monitor', quantity: 1 }]));
    const text = ctx.logs.join('\n');
    expect(ctx.logs.length).toBeGreaterThan(0);
    for (const address of ['alice@example.com', 'nobody@example.com', 'brian@example.com']) {
      expect(text).not.toContain(address);
    }
  });

  it('keeps addresses out of the audit trail', async () => {
    const body = await created('alice@example.com', [{ productId: 'prod_sofa', quantity: 1 }]);
    const events = await ctx.db
      .selectFrom('order_events')
      .select('data')
      .where('order_id', '=', body.id)
      .execute();
    expect(JSON.stringify(events)).not.toContain('@');
  });
});

// ---- stock: the last unit (I3) and a failing second line (I5) ------------------------------------

// Holds `FOR UPDATE` on a product row, starts the requests, waits until `pg_stat_activity` shows every
// one of them queued behind it, and only then lets go. The holder is released even if the wait fails,
// so a broken run cannot leave a lock behind for the rest of the file.
async function behindProductLock<T>(
  productId: string,
  starters: readonly (() => Promise<T>)[],
): Promise<T[]> {
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = racers.transaction().execute(async (trx) => {
    await trx.selectFrom('products').select('id').where('id', '=', productId).forUpdate().execute();
    locked.resolve();
    await release.promise;
  });
  holder.catch((error: unknown) => locked.reject(error));
  await locked.promise;

  const racing = starters.map((start) => start());
  let waitFailure: Error | undefined;
  try {
    await waitForLockWait(ctx.db, { minWaiters: starters.length });
  } catch (error) {
    waitFailure = error instanceof Error ? error : new Error(String(error));
  }
  release.resolve();
  const settled = await Promise.allSettled([holder, ...racing]);
  if (waitFailure !== undefined) throw waitFailure;
  const failed = settled.find((outcome) => outcome.status === 'rejected');
  if (failed)
    throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
  return Promise.all(racing);
}

describe('the last unit (I3, through the API)', () => {
  it('lets one of six concurrent orders for the last Armchair win and answers the rest 409 insufficient_stock', async () => {
    expect(await stockOf('prod_armchair')).toBe(1);
    const starters = Array.from(
      { length: 6 },
      () => () =>
        post(orderBody('emma@example.com', [{ productId: 'prod_armchair', quantity: 1 }]), {
          app: raceApp.app,
        }),
    );
    const responses = await behindProductLock('prod_armchair', starters);

    expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409, 409, 409]);
    for (const loser of responses.filter((r) => r.statusCode === 409)) {
      expect(loser.headers['content-type']).toBe(PROBLEM_JSON);
      expect(loser.json()).toMatchObject({
        code: 'insufficient_stock',
        productId: 'prod_armchair',
        requested: 1,
        available: 0,
      });
    }
    expect(await stockOf('prod_armchair')).toBe(0);
    const orders = await ctx.db.selectFrom('orders').select('id').execute();
    expect(orders).toHaveLength(1);
    expect((await footprint()).idempotencyKeys).toBe(1);
    expect(await jobsOf(ctx.db, 'order.expire')).toHaveLength(1);
  });

  it('succeeds for exactly the stock there is, and no more', async () => {
    const customer = await makeCustomer(ctx.db, { email: 'stock.test@example.com' });
    const product = await makeProduct(ctx.db, { inStock: 3 });
    baseline = await captureBaseline(ctx.db);
    const starters = Array.from(
      { length: 5 },
      () => () =>
        post(orderBody(customer.email, [{ productId: product.id, quantity: 1 }]), {
          app: raceApp.app,
        }),
    );
    const responses = await behindProductLock(product.id, starters);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 201, 201, 409, 409]);
    expect(await stockOf(product.id)).toBe(0);
  });

  it('puts a backorder product below zero and still creates the order', async () => {
    const body = await created('alice@example.com', [{ productId: 'prod_cable', quantity: 3 }]);
    expect(body.lines[0]?.quantity).toBe(3);
    expect(await stockOf('prod_cable')).toBe(-3);
  });

  it('does not deadlock when carts with the same products arrive in opposite order', async () => {
    const forward = [
      { productId: 'prod_headphones', quantity: 1 },
      { productId: 'prod_notebook', quantity: 1 },
    ];
    const backward = [...forward].reverse();
    const requests = Array.from({ length: 20 }, (_unused, i) =>
      post(orderBody('emma@example.com', i % 2 === 0 ? forward : backward), { app: raceApp.app }),
    );
    const responses = await Promise.all(requests);
    expect(responses.map((r) => r.statusCode)).toEqual(Array.from({ length: 20 }, () => 201));
    expect(await stockOf('prod_headphones')).toBe(25 - 20);
    expect(await stockOf('prod_notebook')).toBe(100 - 20);
    const bodies = responses.map((r) => OrderDetailDto.parse(r.json()));
    expect(new Set(bodies.map((b) => b.id)).size).toBe(20);
    for (const b of bodies) {
      expect(b.lines.map((l) => l.productId)).toEqual(['prod_headphones', 'prod_notebook']);
    }
  });
});

describe('a cart whose second line fails (I5, through the API)', () => {
  it('rolls back the first line, the order, the key and the job', async () => {
    const desk = await stockOf('prod_desk');
    const before = await footprint();
    const response = await post(
      orderBody('brian@example.com', [
        { productId: 'prod_desk', quantity: 1 },
        { productId: 'prod_monitor', quantity: 1 },
      ]),
    );
    await expectRejected(response, 409, 'insufficient_stock', before);
    expect(response.json()).toMatchObject({
      productId: 'prod_monitor',
      requested: 1,
      available: 0,
    });
    expect(await stockOf('prod_desk')).toBe(desk);
    const after = await footprint();
    expect([after.orders, after.idempotencyKeys, after.jobs]).toEqual([0, 0, 0]);
  });

  it('lets the same key be used again once the cause is gone', async () => {
    const key = randomUUID();
    const payload = orderBody('brian@example.com', [{ productId: 'prod_monitor', quantity: 1 }]);
    const first = await post(payload, { key });
    expect(first.statusCode).toBe(409);
    await ctx.db
      .updateTable('products')
      .set({ in_stock: 4 })
      .where('id', '=', 'prod_monitor')
      .execute();
    baseline = await captureBaseline(ctx.db);
    const second = await post(payload, { key });
    expect(second.statusCode, second.body).toBe(201);
  });
});
