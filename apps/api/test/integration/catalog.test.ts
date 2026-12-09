import { CustomerDto, ProductDto, type Currency } from '@orders/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss } from '../support/boss.ts';
import { closeTestDb, resetDb, seedDemo } from '../support/db.ts';
import { makeCustomer, makeProduct } from '../support/factories.ts';

// I20, first half (design section 13): customer lookup and the catalogue. Seeded data comes from the
// real loader (`seedDemo`); anything a test needs beyond it is made with the factories.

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
  ctx.logs.length = 0;
});

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';

async function lookup(payload: unknown) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/customers/lookup',
    payload: payload as object,
  });
}

async function products(customerId: string) {
  return ctx.app.inject({
    method: 'GET',
    url: '/api/products',
    query: { customerId },
  });
}

async function productsOf(customerId: string): Promise<z.infer<typeof ProductDto>[]> {
  const response = await products(customerId);
  expect(response.statusCode).toBe(200);
  return z.array(ProductDto).parse(response.json());
}

describe('POST /api/customers/lookup', () => {
  beforeEach(async () => {
    await seedDemo(ctx.db);
  });

  it.each([
    ['alice@example.com', 'cus_alice', 'Alice Morgan', 'GB', 'GBP'],
    ['brian@example.com', 'cus_brian', 'Brian Doyle', 'IE', 'EUR'],
    ['ciara@example.com', 'cus_ciara', 'Ciara Murphy', 'IE', 'GBP'],
    ['david@example.com', 'cus_david', 'David Hughes', 'GB', 'EUR'],
    ['emma@example.com', 'cus_emma', 'Emma Clarke', 'GB', 'GBP'],
  ])(
    'finds %s with id, name, country and currency only',
    async (email, id, name, country, currency) => {
      const response = await lookup({ email });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toMatch(/^application\/json/);
      // `toEqual` is exact: the stored email and the order counters are not in the answer.
      expect(response.json()).toEqual({
        id,
        name,
        deliveryCountry: country,
        orderCurrency: currency,
      });
      expect(CustomerDto.safeParse(response.json()).success).toBe(true);
    },
  );

  it('finds Alice from an address with spaces and capitals', async () => {
    const response = await lookup({ email: '  ALICE@Example.COM ' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: 'cus_alice' });
  });

  it('finds a customer whose stored address has capitals, by its lower-case form', async () => {
    const dana = await makeCustomer(ctx.db, {
      email: 'Dana.Mixed@Example.com',
      name: 'Dana Mixed',
    });
    for (const typed of [
      'dana.mixed@example.com',
      'DANA.MIXED@EXAMPLE.COM',
      ' Dana.Mixed@Example.com ',
    ]) {
      const response = await lookup({ email: typed });
      expect(response.statusCode, typed).toBe(200);
      expect(response.json()).toMatchObject({ id: dana.id, name: 'Dana Mixed' });
    }
  });

  it('answers 404 customer_not_found for an address nobody has, without echoing it', async () => {
    const response = await lookup({ email: 'nobody@example.com' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    expect(response.json()).toMatchObject({ code: 'customer_not_found', status: 404 });
    expect(response.body).not.toContain('nobody@example.com');
  });

  it.each([
    ['a malformed address', { email: 'not-an-email' }],
    ['an empty address', { email: '' }],
    ['a body with no email', {}],
    ['an address that is not a string', { email: 42 }],
    ['a body with an extra member', { email: 'alice@example.com', role: 'admin' }],
  ])('answers 400 validation_error for %s', async (_label, payload) => {
    const response = await lookup(payload);
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    expect(response.json()).toMatchObject({ code: 'validation_error', status: 400 });
  });

  it('answers 400 for a request with no body at all', async () => {
    const response = await ctx.app.inject({ method: 'POST', url: '/api/customers/lookup' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'validation_error' });
  });
});

describe('GET /api/products', () => {
  beforeEach(async () => {
    await seedDemo(ctx.db);
  });

  async function pricesInDatabase(currency: Currency): Promise<Map<string, number>> {
    const column = currency === 'GBP' ? 'price_gbp_minor' : 'price_eur_minor';
    const rows = await ctx.db
      .selectFrom('products')
      .select(['id', `${column} as price`])
      .where(column, 'is not', null)
      .execute();
    return new Map(rows.map((row) => [row.id, row.price as number]));
  }

  it('lists everything but Gift wrap for Alice (GBP), at the prices in the database', async () => {
    const list = await productsOf('cus_alice');
    expect(list).toHaveLength(8);
    expect(list.map((p) => p.id)).not.toContain('prod_giftwrap');

    const expected = await pricesInDatabase('GBP');
    expect(expected.size).toBe(8);
    for (const product of list) {
      expect(product.currency).toBe('GBP');
      expect(product.unitNetMinor).toBe(expected.get(product.id));
    }
    // A few values written out, so the check does not depend on the query it is checking.
    expect(list.find((p) => p.id === 'prod_sofa')?.unitNetMinor).toBe(49900);
    expect(list.find((p) => p.id === 'prod_notebook')?.unitNetMinor).toBe(599);
  });

  it('lists everything but Laptop for Brian (EUR), at the prices in the database', async () => {
    const list = await productsOf('cus_brian');
    expect(list).toHaveLength(8);
    expect(list.map((p) => p.id)).not.toContain('prod_laptop');
    expect(list.map((p) => p.id)).toContain('prod_giftwrap');

    const expected = await pricesInDatabase('EUR');
    expect(expected.size).toBe(8);
    for (const product of list) {
      expect(product.currency).toBe('EUR');
      expect(product.unitNetMinor).toBe(expected.get(product.id));
    }
    expect(list.find((p) => p.id === 'prod_sofa')?.unitNetMinor).toBe(57900);
    expect(list.find((p) => p.id === 'prod_giftwrap')?.unitNetMinor).toBe(399);
  });

  it('lists for Ciara (delivery IE, currency GBP) the same set as Alice, in GBP', async () => {
    const ciara = await productsOf('cus_ciara');
    const alice = await productsOf('cus_alice');
    expect(ciara).toEqual(alice);
    expect(ciara.every((p) => p.currency === 'GBP')).toBe(true);
  });

  it('describes stock: Sofa, Armchair, Notebook, Cable and Monitor', async () => {
    const list = await productsOf('cus_alice');
    const by = (id: string) => list.find((p) => p.id === id);
    expect(by('prod_sofa')).toMatchObject({ availability: 'in_stock', maxQuantity: 5 });
    expect(by('prod_armchair')).toMatchObject({ availability: 'in_stock', maxQuantity: 1 });
    expect(by('prod_notebook')).toMatchObject({ availability: 'in_stock', maxQuantity: 99 });
    expect(by('prod_cable')).toMatchObject({ availability: 'backorder', maxQuantity: 99 });
    expect(by('prod_monitor')).toMatchObject({ availability: 'sold_out', maxQuantity: 0 });
  });

  it('answers one product with exactly the fields of the DTO', async () => {
    const list = await productsOf('cus_alice');
    expect(list.find((p) => p.id === 'prod_sofa')).toEqual({
      id: 'prod_sofa',
      name: 'Sofa',
      shortDescription: 'Three-seater fabric sofa',
      category: 'furniture',
      unitNetMinor: 49900,
      currency: 'GBP',
      availability: 'in_stock',
      maxQuantity: 5,
    });
    expect(list.find((p) => p.id === 'prod_notebook')).toMatchObject({ category: null });
    // A raw column such as `in_stock` or a price of the other currency must not leak.
    const raw = (await products('cus_alice')).json<Record<string, unknown>[]>();
    for (const item of raw) {
      expect(Object.keys(item).sort()).toEqual(Object.keys(ProductDto.shape).sort());
    }
  });

  it('orders by name, then by id', async () => {
    const list = await productsOf('cus_alice');
    expect(list.map((p) => p.name)).toEqual([
      'Armchair',
      'Cable',
      'Desk',
      'Headphones',
      'Laptop',
      'Monitor',
      'Notebook',
      'Sofa',
    ]);

    // The name decides first: this id sorts last, this name sorts first.
    await makeProduct(ctx.db, { id: 'prod_zzz', name: 'Aardvark' });
    const withAardvark = await productsOf('cus_alice');
    expect(withAardvark[0]?.id).toBe('prod_zzz');

    await makeProduct(ctx.db, { id: 'prod_twin_b', name: 'Twin' });
    await makeProduct(ctx.db, { id: 'prod_twin_a', name: 'Twin' });
    const withTwins = await productsOf('cus_alice');
    expect(withTwins.filter((p) => p.name === 'Twin').map((p) => p.id)).toEqual([
      'prod_twin_a',
      'prod_twin_b',
    ]);
  });

  it('answers 400 validation_error when customerId is missing or empty', async () => {
    const missing = await ctx.app.inject({ method: 'GET', url: '/api/products' });
    expect(missing.statusCode).toBe(400);
    expect(missing.headers['content-type']).toBe(PROBLEM_JSON);
    expect(missing.json()).toMatchObject({ code: 'validation_error' });

    const empty = await ctx.app.inject({ method: 'GET', url: '/api/products?customerId=' });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toMatchObject({ code: 'validation_error' });
  });

  it('answers 404 customer_not_found for an unknown customerId', async () => {
    const response = await products('cus_nobody');
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    expect(response.json()).toMatchObject({ code: 'customer_not_found', status: 404 });
  });

  it('answers an empty list when there are no products', async () => {
    await resetDb(ctx.db);
    const customer = await makeCustomer(ctx.db);
    const response = await products(customer.id);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  it('hides a product that has no price in the customer currency, and shows it once it has', async () => {
    const eurOnly = await makeProduct(ctx.db, { priceGbpMinor: null, priceEurMinor: 1234 });
    const alice = await productsOf('cus_alice');
    expect(alice.map((p) => p.id)).not.toContain(eurOnly.id);
    const brian = await productsOf('cus_brian');
    expect(brian.find((p) => p.id === eurOnly.id)).toMatchObject({
      unitNetMinor: 1234,
      currency: 'EUR',
    });
  });
});

describe('no email in a response, a URL or a log line', () => {
  it('keeps every seeded address out of what the API sends and logs', async () => {
    await seedDemo(ctx.db);
    const addresses = (await ctx.db.selectFrom('customers').select('email').execute()).map((row) =>
      row.email.toLowerCase(),
    );
    expect(addresses.length).toBe(5);

    const responses = [
      await lookup({ email: 'alice@example.com' }),
      await lookup({ email: ' BRIAN@example.com' }),
      await lookup({ email: 'nobody@example.com' }),
      await lookup({ email: 'not-an-email@' }),
      await products('cus_alice'),
      await products('cus_nobody'),
    ];

    const sent = responses.map((r) => r.body.toLowerCase());
    const logged = ctx.logs.map((line) => line.toLowerCase());
    // The check would pass on an empty log, so first make sure the requests were logged.
    expect(logged.some((line) => line.includes('/api/customers/lookup'))).toBe(true);
    expect(logged.some((line) => line.includes('/api/products'))).toBe(true);

    for (const address of [...addresses, 'nobody@example.com', 'not-an-email@']) {
      expect(
        sent.filter((text) => text.includes(address)),
        `response with ${address}`,
      ).toEqual([]);
      expect(
        logged.filter((line) => line.includes(address)),
        `log with ${address}`,
      ).toEqual([]);
    }
    // The only response that carries a name is the lookup that found the customer.
    expect(responses[0]?.body).toContain('Alice Morgan');

    // A request URL never carries an address: the products route takes an id.
    const urls = logged.flatMap((line) => {
      const match = /"path":"([^"]*)"/.exec(line);
      return match?.[1] ? [match[1]] : [];
    });
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((url) => url.includes('@'))).toEqual([]);
  });
});
