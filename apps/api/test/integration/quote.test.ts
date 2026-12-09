import { QuoteResponse } from '@orders/shared';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss } from '../support/boss.ts';
import { closeTestDb, resetDb, seedDemo } from '../support/db.ts';
import { makeCoupon, makeProduct } from '../support/factories.ts';
import { referencePrice, type OracleCoupon, type OraclePrice } from '../support/pricingOracle.ts';

// I20, second half (design section 13): `POST /api/orders/quote`. Expected totals are never typed from
// the seed: they come from `referencePrice`, the exact BigInt oracle of U1 to U3, applied to the rows
// read back from the database. The VAT rate is the one number written out, so a wrong rate cannot hide
// behind a lookup that is wrong the same way.

let ctx: TestApp;

beforeAll(async () => {
  ctx = await startTestApp();
});

afterAll(async () => {
  await ctx.stop();
  await closeTestBoss();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(ctx.db);
  await clearJobs(ctx.db);
  await seedDemo(ctx.db);
});

type CartLineInput = { productId: string; quantity: number };

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';
const VAT = { GB: 2000, IE: 2300 } as const;

// ---- no side effects ---------------------------------------------------------------------------

// Everything a quote must leave alone: the order tables, the idempotency keys, the job table and
// every product's stock. Taken before and after each request.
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

// Every request in this file goes through here, so every one of them (a 200, a 400 and a 422 alike)
// is checked for side effects. No worker runs in the test app, so a job a quote enqueued would sit
// in the table where the footprint sees it.
async function quote(payload: unknown) {
  const before = await footprint();
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/orders/quote',
    payload: payload as object,
  });
  expect(await footprint(), 'a quote must write nothing').toEqual(before);
  return response;
}

async function quoted(email: string, lines: CartLineInput[], couponCode?: string) {
  const response = await quote({
    email,
    lines,
    ...(couponCode === undefined ? {} : { couponCode }),
  });
  expect(response.statusCode, response.body).toBe(200);
  return QuoteResponse.parse(response.json());
}

// ---- the oracle, fed from the database ---------------------------------------------------------

async function oracleFor(
  email: string,
  lines: CartLineInput[],
  couponCode: string | null,
): Promise<{
  price: OraclePrice;
  sorted: CartLineInput[];
  currency: 'GBP' | 'EUR';
  country: 'GB' | 'IE';
}> {
  const customer = await ctx.db
    .selectFrom('customers')
    .selectAll()
    .where(sql<boolean>`lower(email) = ${email.trim().toLowerCase()}`)
    .executeTakeFirstOrThrow();

  // Merge and sort the way the API promises: one line per product, in product id order.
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
    price: referencePrice(oracleLines, coupon, VAT[customer.delivery_country]),
    sorted,
    currency: customer.order_currency,
    country: customer.delivery_country,
  };
}

function expectMatches(body: QuoteResponse, price: OraclePrice, vatRateBps: number) {
  expect(body.subtotalNetMinor).toBe(Number(price.subtotal));
  expect(body.discountMinor).toBe(Number(price.discount));
  expect(body.netTotalMinor).toBe(Number(price.net));
  expect(body.vatRateBps).toBe(vatRateBps);
  expect(body.vatMinor).toBe(Number(price.vat));
  expect(body.totalMinor).toBe(Number(price.total));
  expect(body.lines.map((l) => l.lineDiscountMinor)).toEqual(price.lineDiscount.map(Number));
  for (const line of body.lines) {
    expect(line.lineNetMinor).toBe(line.unitNetMinor * line.quantity);
    expect(line.lineNetAfterDiscountMinor).toBe(line.lineNetMinor - line.lineDiscountMinor);
  }
  // The lines add up to the totals, in whole minor units.
  expect(body.lines.reduce((sum, l) => sum + l.lineNetMinor, 0)).toBe(body.subtotalNetMinor);
  expect(body.lines.reduce((sum, l) => sum + l.lineDiscountMinor, 0)).toBe(body.discountMinor);
}

async function customerRow(id: string) {
  return ctx.db.selectFrom('customers').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

// ---- priced carts ------------------------------------------------------------------------------

describe('a valid cart', () => {
  it('prices Alice (GB, GBP): Sofa 1 and Notebook 2, no coupon', async () => {
    const cart = [
      { productId: 'prod_sofa', quantity: 1 },
      { productId: 'prod_notebook', quantity: 2 },
    ];
    const body = await quoted('alice@example.com', cart);
    const { price } = await oracleFor('alice@example.com', cart, null);
    expectMatches(body, price, 2000);
    expect(body.currency).toBe('GBP');
    expect(body.deliveryCountry).toBe('GB');
    expect(body.coupon).toBeNull();
    expect(body.warnings).toEqual([]);
    expect(body.discountMinor).toBe(0);
    // Lines come back in product id order, with the snapshot an order would keep.
    expect(body.lines.map((l) => l.productId)).toEqual(['prod_notebook', 'prod_sofa']);
    expect(body.lines[1]).toEqual({
      productId: 'prod_sofa',
      name: 'Sofa',
      category: 'furniture',
      quantity: 1,
      unitNetMinor: 49900,
      lineNetMinor: 49900,
      lineDiscountMinor: 0,
      lineNetAfterDiscountMinor: 49900,
    });
  });

  it.each([
    ['brian@example.com', 'IE', 'EUR', 2300],
    ['ciara@example.com', 'IE', 'GBP', 2300],
    ['david@example.com', 'GB', 'EUR', 2000],
    ['alice@example.com', 'GB', 'GBP', 2000],
  ] as const)(
    'prices %s with delivery %s and currency %s at a VAT rate of %i',
    async (email, country, currency, vatBps) => {
      const cart = [
        { productId: 'prod_headphones', quantity: 1 },
        { productId: 'prod_notebook', quantity: 3 },
      ];
      const body = await quoted(email, cart);
      const { price } = await oracleFor(email, cart, null);
      expectMatches(body, price, vatBps);
      expect(body.deliveryCountry).toBe(country);
      expect(body.currency).toBe(currency);
      // The currency decides the price column, the delivery country decides the VAT rate.
      const expectedUnit = currency === 'GBP' ? 12900 : 14900;
      expect(body.lines.find((l) => l.productId === 'prod_headphones')?.unitNetMinor).toBe(
        expectedUnit,
      );
    },
  );

  it('merges two lines of one product into one line, in product id order', async () => {
    const cart = [
      { productId: 'prod_sofa', quantity: 1 },
      { productId: 'prod_notebook', quantity: 1 },
      { productId: 'prod_sofa', quantity: 2 },
    ];
    const body = await quoted('alice@example.com', cart);
    expect(body.lines.map((l) => [l.productId, l.quantity])).toEqual([
      ['prod_notebook', 1],
      ['prod_sofa', 3],
    ]);
    const { price } = await oracleFor('alice@example.com', cart, null);
    expectMatches(body, price, 2000);
  });

  it('finds the customer from an address with capitals and spaces', async () => {
    const body = await quoted('  ALICE@Example.COM ', [
      { productId: 'prod_notebook', quantity: 1 },
    ]);
    expect(body.currency).toBe('GBP');
  });

  it('prices the largest cart the limits allow without leaving the integer range', async () => {
    // 20 products at 500,000 minor units, 99 of each, with 23% VAT: 1,217,700,000 (design C22).
    const ids: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const product = await makeProduct(ctx.db, {
        id: `prod_big_${String(i).padStart(2, '0')}`,
        priceGbpMinor: 500000,
        priceEurMinor: 500000,
        allowBackorder: true,
      });
      ids.push(product.id);
    }
    const cart = ids.map((productId) => ({ productId, quantity: 99 }));
    const body = await quoted('brian@example.com', cart);
    const { price } = await oracleFor('brian@example.com', cart, null);
    expectMatches(body, price, 2300);
    expect(body.totalMinor).toBe(1_217_700_000);
  });
});

// ---- coupons -----------------------------------------------------------------------------------

describe('coupons', () => {
  it("applies Alice's SAVE10 typed as ' save10 ', with the code as stored", async () => {
    const cart = [
      { productId: 'prod_sofa', quantity: 1 },
      { productId: 'prod_notebook', quantity: 2 },
    ];
    const body = await quoted('alice@example.com', cart, ' save10 ');
    const { price } = await oracleFor('alice@example.com', cart, 'SAVE10');
    expectMatches(body, price, 2000);
    expect(body.coupon).toEqual({
      applied: true,
      code: 'SAVE10',
      discountBps: 1000,
      category: null,
    });
    expect(body.discountMinor).toBeGreaterThan(0);
    // Every line of a coupon with no category is discounted.
    expect(body.lines.every((l) => l.lineDiscountMinor > 0)).toBe(true);
  });

  it('discounts only the furniture line with FURN15', async () => {
    const cart = [
      { productId: 'prod_sofa', quantity: 1 },
      { productId: 'prod_headphones', quantity: 1 },
      { productId: 'prod_notebook', quantity: 1 },
    ];
    const body = await quoted('alice@example.com', cart, 'FURN15');
    const { price } = await oracleFor('alice@example.com', cart, 'FURN15');
    expectMatches(body, price, 2000);
    expect(body.coupon).toEqual({
      applied: true,
      code: 'FURN15',
      discountBps: 1500,
      category: 'furniture',
    });
    const discountOf = (id: string) =>
      body.lines.find((l) => l.productId === id)?.lineDiscountMinor;
    expect(discountOf('prod_sofa')).toBe(7485); // 15% of 49,900, rounded half up
    expect(discountOf('prod_headphones')).toBe(0);
    expect(discountOf('prod_notebook')).toBe(0);
  });

  it("applies a fractional percentage: Brian's HALF is 12.5%", async () => {
    const cart = [{ productId: 'prod_notebook', quantity: 1 }];
    const body = await quoted('brian@example.com', cart, 'half');
    const { price } = await oracleFor('brian@example.com', cart, 'HALF');
    expectMatches(body, price, 2300);
    expect(body.coupon).toEqual({ applied: true, code: 'HALF', discountBps: 1250, category: null });
  });

  it('answers the code as stored, whatever case the customer typed', async () => {
    const alice = await customerRow('cus_alice');
    await makeCoupon(ctx.db, alice, { code: 'Welcome5', discountBps: 500 });
    const body = await quoted(
      'alice@example.com',
      [{ productId: 'prod_sofa', quantity: 1 }],
      ' WELCOME5',
    );
    expect(body.coupon).toEqual({
      applied: true,
      code: 'Welcome5',
      discountBps: 500,
      category: null,
    });
  });

  it('treats a blank code as no coupon', async () => {
    const cart = [{ productId: 'prod_sofa', quantity: 1 }];
    const none = await quoted('alice@example.com', cart);
    for (const blank of ['', '   ']) {
      const body = await quoted('alice@example.com', cart, blank);
      expect(body.coupon).toBeNull();
      expect(body).toEqual(none);
    }
  });

  it('answers 200 with applied:false when no line matches the coupon, and prices the cart without it', async () => {
    // David's NOMATCH is a furniture coupon; the cart is Headphones only.
    const cart = [{ productId: 'prod_headphones', quantity: 1 }];
    const body = await quoted('david@example.com', cart, 'nomatch');
    expect(body.coupon).toEqual({ applied: false, code: 'NOMATCH', reason: 'no_eligible_lines' });
    const { price } = await oracleFor('david@example.com', cart, null);
    expectMatches(body, price, 2000);
    expect(body.discountMinor).toBe(0);
  });

  it.each([
    ['alice@example.com', 'OLD20', 'expired'],
    ['alice@example.com', ' old20 ', 'expired'],
    ['alice@example.com', 'NOSUCH', 'unknown'],
    // Brian's code typed by Alice: the same answer as a code that does not exist.
    ['alice@example.com', 'HALF', 'unknown'],
    ['emma@example.com', 'SAVE10', 'unknown'],
  ] as const)('%s with %j comes back applied:false, reason %s', async (email, typed, reason) => {
    const cart = [{ productId: 'prod_sofa', quantity: 1 }];
    const body = await quoted(email, cart, typed);
    expect(body.coupon).toEqual({ applied: false, code: typed.trim().toUpperCase(), reason });
    const { price } = await oracleFor(email, cart, null);
    expectMatches(body, price, 2000);
    expect(body.discountMinor).toBe(0);
  });

  it('rejects a coupon that discounts nothing (no_effect): 0.01% of one minor unit', async () => {
    const alice = await customerRow('cus_alice');
    const cheap = await makeProduct(ctx.db, { priceGbpMinor: 1, priceEurMinor: 1 });
    await makeCoupon(ctx.db, alice, { code: 'TINY', discountBps: 1 });
    const body = await quoted('alice@example.com', [{ productId: cheap.id, quantity: 1 }], 'tiny');
    expect(body.coupon).toEqual({ applied: false, code: 'TINY', reason: 'no_effect' });
    expect(body.discountMinor).toBe(0);
    expect(body.netTotalMinor).toBe(1);
  });

  it('rejects a coupon that would leave nothing to pay (zero_total): 50% of one minor unit', async () => {
    const alice = await customerRow('cus_alice');
    const cheap = await makeProduct(ctx.db, { priceGbpMinor: 1, priceEurMinor: 1 });
    await makeCoupon(ctx.db, alice, { code: 'HALFOFF', discountBps: 5000 });
    const body = await quoted(
      'alice@example.com',
      [{ productId: cheap.id, quantity: 1 }],
      'halfoff',
    );
    expect(body.coupon).toEqual({ applied: false, code: 'HALFOFF', reason: 'zero_total' });
    expect(body.discountMinor).toBe(0);
    expect(body.netTotalMinor).toBe(1);
    expect(body.totalMinor).toBeGreaterThan(0);
  });
});

// ---- warnings ----------------------------------------------------------------------------------

describe('stock warnings', () => {
  const alice = 'alice@example.com';

  it('warns `backorder` for Cable x3: stock 0, backorders allowed', async () => {
    const body = await quoted(alice, [{ productId: 'prod_cable', quantity: 3 }]);
    expect(body.warnings).toEqual([
      { code: 'backorder', productId: 'prod_cable', requested: 3, available: 0 },
    ]);
  });

  it('warns `insufficient_stock` for Desk x3: stock 2, no backorders', async () => {
    const body = await quoted(alice, [{ productId: 'prod_desk', quantity: 3 }]);
    expect(body.warnings).toEqual([
      { code: 'insufficient_stock', productId: 'prod_desk', requested: 3, available: 2 },
    ]);
  });

  it('warns `insufficient_stock` for Monitor x1: sold out', async () => {
    const body = await quoted(alice, [{ productId: 'prod_monitor', quantity: 1 }]);
    expect(body.warnings).toEqual([
      { code: 'insufficient_stock', productId: 'prod_monitor', requested: 1, available: 0 },
    ]);
  });

  it('does not stop the quote: the cart is still priced', async () => {
    const cart = [
      { productId: 'prod_desk', quantity: 3 },
      { productId: 'prod_monitor', quantity: 1 },
    ];
    const body = await quoted(alice, cart);
    const { price } = await oracleFor(alice, cart, null);
    expectMatches(body, price, 2000);
    expect(body.warnings.map((w) => w.productId)).toEqual(['prod_desk', 'prod_monitor']);
  });

  it('does not warn when the quantity equals the stock, and warns at one more', async () => {
    expect((await quoted(alice, [{ productId: 'prod_sofa', quantity: 5 }])).warnings).toEqual([]);
    expect((await quoted(alice, [{ productId: 'prod_sofa', quantity: 6 }])).warnings).toEqual([
      { code: 'insufficient_stock', productId: 'prod_sofa', requested: 6, available: 5 },
    ]);
  });

  it('reports the units on hand for a partly backordered line, never a negative number', async () => {
    const partly = await makeProduct(ctx.db, { inStock: 2, allowBackorder: true });
    const owed = await makeProduct(ctx.db, { inStock: -4, allowBackorder: true });
    const body = await quoted(alice, [
      { productId: partly.id, quantity: 5 },
      { productId: owed.id, quantity: 2 },
    ]);
    const byProduct = Object.fromEntries(body.warnings.map((w) => [w.productId, w]));
    expect(byProduct[partly.id]).toEqual({
      code: 'backorder',
      productId: partly.id,
      requested: 5,
      available: 2,
    });
    expect(byProduct[owed.id]).toEqual({
      code: 'backorder',
      productId: owed.id,
      requested: 2,
      available: 0,
    });
  });

  it('counts a product once, after merging its lines', async () => {
    const body = await quoted(alice, [
      { productId: 'prod_desk', quantity: 2 },
      { productId: 'prod_desk', quantity: 1 },
    ]);
    expect(body.warnings).toEqual([
      { code: 'insufficient_stock', productId: 'prod_desk', requested: 3, available: 2 },
    ]);
  });
});

// ---- errors ------------------------------------------------------------------------------------

describe('errors', () => {
  it('answers 422 customer_email_unknown for an address nobody has, without echoing it', async () => {
    const typed = '  Ghost.Typed@Example.com ';
    const response = await quote({
      email: typed,
      lines: [{ productId: 'prod_sofa', quantity: 1 }],
    });
    expect(response.statusCode).toBe(422);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    expect(response.json()).toMatchObject({ code: 'customer_email_unknown', status: 422 });
    expect(response.body.toLowerCase()).not.toContain('ghost.typed');
  });

  it('answers 422 product_not_purchasable for Laptop and Brian: no price in EUR', async () => {
    const response = await quote({
      email: 'brian@example.com',
      lines: [{ productId: 'prod_laptop', quantity: 1 }],
    });
    expect(response.statusCode).toBe(422);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    expect(response.json()).toMatchObject({
      code: 'product_not_purchasable',
      productId: 'prod_laptop',
      reason: 'no_price_in_currency',
    });
  });

  it('answers 422 product_not_purchasable for Gift wrap and Alice, and for an unknown product', async () => {
    const giftwrap = await quote({
      email: 'alice@example.com',
      lines: [{ productId: 'prod_giftwrap', quantity: 1 }],
    });
    expect(giftwrap.json()).toMatchObject({
      code: 'product_not_purchasable',
      productId: 'prod_giftwrap',
      reason: 'no_price_in_currency',
    });
    const unknown = await quote({
      email: 'alice@example.com',
      lines: [{ productId: 'prod_does_not_exist', quantity: 1 }],
    });
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json()).toMatchObject({
      code: 'product_not_purchasable',
      productId: 'prod_does_not_exist',
      reason: 'unknown_product',
    });
  });

  it('names the first product in id order that cannot be bought, whichever way it fails', async () => {
    // prod_aaa is unknown and prod_laptop has no EUR price; ids decide, not the kind of failure.
    const unknownFirst = await quote({
      email: 'brian@example.com',
      lines: [
        { productId: 'prod_laptop', quantity: 1 },
        { productId: 'prod_aaa', quantity: 1 },
      ],
    });
    expect(unknownFirst.json()).toMatchObject({ productId: 'prod_aaa', reason: 'unknown_product' });
    const noPriceFirst = await quote({
      email: 'brian@example.com',
      lines: [
        { productId: 'prod_zzz', quantity: 1 },
        { productId: 'prod_laptop', quantity: 1 },
      ],
    });
    expect(noPriceFirst.json()).toMatchObject({
      productId: 'prod_laptop',
      reason: 'no_price_in_currency',
    });
  });

  it('answers 400 validation_error naming the line when a merged quantity passes 99', async () => {
    const response = await quote({
      email: 'alice@example.com',
      lines: [
        { productId: 'prod_notebook', quantity: 1 },
        { productId: 'prod_sofa', quantity: 60 },
        { productId: 'prod_sofa', quantity: 40 },
      ],
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    const body = response.json<{ code: string; errors: { path: string; message: string }[] }>();
    expect(body.code).toBe('validation_error');
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]?.path).toBe('lines.2');
    expect(body.errors[0]?.message).toMatch(/99/);
  });

  it('answers 400 validation_error naming the line that introduces the 21st product', async () => {
    const lines = Array.from({ length: 21 }, (_, i) => ({
      productId: `prod_many_${String(i).padStart(2, '0')}`,
      quantity: 1,
    }));
    const response = await quote({ email: 'alice@example.com', lines });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      code: 'validation_error',
      errors: [{ path: 'lines.20' }],
    });
  });

  it.each([
    [
      'quantity 0',
      { email: 'alice@example.com', lines: [{ productId: 'prod_sofa', quantity: 0 }] },
    ],
    ['no lines', { email: 'alice@example.com', lines: [] }],
    ['a malformed email', { email: 'nope', lines: [{ productId: 'prod_sofa', quantity: 1 }] }],
    [
      'an extra member',
      { email: 'alice@example.com', lines: [{ productId: 'prod_sofa', quantity: 1 }], x: 1 },
    ],
  ])('answers 400 validation_error for %s', async (_label, payload) => {
    const response = await quote(payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'validation_error' });
  });

  it('answers the highest-precedence error: 400, then customer, then product', async () => {
    const tooMany = [
      { productId: 'prod_does_not_exist', quantity: 60 },
      { productId: 'prod_does_not_exist', quantity: 60 },
    ];
    // Wrong email, unknown product and a merged quantity of 120: the 400 comes first.
    const first = await quote({ email: 'ghost@example.com', lines: tooMany });
    expect(first.json()).toMatchObject({ code: 'validation_error' });
    // Wrong email and unknown product: the customer comes first.
    const second = await quote({
      email: 'ghost@example.com',
      lines: [{ productId: 'prod_does_not_exist', quantity: 1 }],
    });
    expect(second.json()).toMatchObject({ code: 'customer_email_unknown' });
    // An unpurchasable product and a coupon nobody has: the product is the error; the coupon is
    // only ever reported on a quote that can be priced.
    const third = await quote({
      email: 'brian@example.com',
      lines: [{ productId: 'prod_laptop', quantity: 1 }],
      couponCode: 'NOSUCH',
    });
    expect(third.json()).toMatchObject({ code: 'product_not_purchasable' });
  });

  it('never puts the typed address in a problem body or a log line', async () => {
    const typed = 'leaky.address@example.com';
    ctx.logs.length = 0;
    const responses = [
      await quote({ email: typed, lines: [{ productId: 'prod_sofa', quantity: 1 }] }),
      await quote({ email: typed, lines: [{ productId: 'prod_sofa', quantity: 0 }] }),
      await quote({ email: typed, lines: [] }),
    ];
    expect(responses.map((r) => r.statusCode)).toEqual([422, 400, 400]);
    for (const response of responses) expect(response.body.toLowerCase()).not.toContain(typed);
    expect(ctx.logs.some((line) => line.includes('/api/orders/quote'))).toBe(true);
    expect(ctx.logs.filter((line) => line.toLowerCase().includes(typed))).toEqual([]);
  });
});
