import { OrderListResponse, ProblemJson, type PaymentStatus } from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from 'vitest';
import type { CustomerRow, Database, OrderRow, ProductRow } from '../../src/db/types.ts';
import { loadOrderDetail } from '../../src/modules/orders/detail.ts';
import { listOrders } from '../../src/modules/orders/list.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { closeTestBoss } from '../support/boss.ts';
import { closeTestDb, resetDb } from '../support/db.ts';
import {
  makeAttempt,
  makeCustomer,
  makeNotification,
  makeOrder,
  makeProduct,
  makeRefund,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';

// I17, the list cases (design section 9, `GET /orders`, and section 13): the list is one keyset read
// on `order_number`, newest first, with the customer's name and the line and unit counts in the same
// statement as the rows and the database clock. Orders come from the factories (never from the demo
// seed), one customer and one product per test, so every count is exact. The invariant checker runs
// after every test that built orders; its baseline is taken once the orders exist, before the reads,
// so a read that changed stock or a counter would fail it.

let ctx: TestApp;
let baseline: Baseline | undefined;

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
  baseline = undefined;
});

afterEach(async () => {
  if (baseline) await assertInvariants(ctx.db, baseline);
});

async function checked(): Promise<void> {
  baseline = await captureBaseline(ctx.db);
}

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';

// ---- requests --------------------------------------------------------------------------------------

type Params = Record<string, string | number>;

function listUrl(params: Params = {}): string {
  const query = new URLSearchParams(
    Object.entries(params).map(([key, value]) => [key, String(value)]),
  ).toString();
  return query === '' ? '/api/orders' : `/api/orders?${query}`;
}

function get(params: Params = {}) {
  return ctx.app.inject({ method: 'GET', url: listUrl(params) });
}

async function page(params: Params = {}): Promise<OrderListResponse> {
  const response = await get(params);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers['content-type']).toContain('application/json');
  return OrderListResponse.parse(response.json());
}

function cursorOf(read: OrderListResponse): string {
  if (read.nextCursor === null) throw new Error('expected another page');
  return read.nextCursor;
}

const numbersOf = (...pages: OrderListResponse[]): number[] =>
  pages.flatMap((read) => read.items.map((item) => item.orderNumber));

// Every page from the first to the one with no cursor.
async function walk(params: Params = {}): Promise<OrderListResponse[]> {
  const pages: OrderListResponse[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 300; guard += 1) {
    const read = await page(cursor === undefined ? params : { ...params, cursor });
    pages.push(read);
    if (read.nextCursor === null) return pages;
    cursor = read.nextCursor;
  }
  throw new Error('the cursor never ended');
}

function expectProblem(
  response: LightMyRequestResponse,
  status: number,
  code: string,
): ProblemJson {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers['content-type']).toBe(PROBLEM_JSON);
  const problem = ProblemJson.parse(response.json());
  expect(problem.code).toBe(code);
  return problem;
}

// ---- data ------------------------------------------------------------------------------------------

const ample = (o: Partial<{ name: string }> = {}) =>
  makeProduct(ctx.db, { inStock: 100_000, ...o });

type State = 'pending' | 'overdue' | 'paid' | 'expired' | 'refund_pending' | 'refunded';

const PAYMENT_STATUS_OF: Record<State, PaymentStatus> = {
  pending: 'pending',
  overdue: 'pending',
  paid: 'paid',
  expired: 'expired',
  refund_pending: 'refund_pending',
  refunded: 'refunded',
};

// One order in the given state with the rows that state always has (design section 6): an order that
// was paid has its one succeeded attempt and its one notification, a `refund_pending` one a requested
// refund, a `refunded` one a succeeded refund. `overdue` is a pending order whose deadline passed a
// second ago and whose expiry has not run.
async function orderIn(
  customer: CustomerRow,
  product: ProductRow,
  state: State,
  quantity = 1,
): Promise<OrderRow> {
  const order = await makeOrder(ctx.db, {
    customer,
    lines: [{ product, quantity }],
    paymentStatus: PAYMENT_STATUS_OF[state],
    ...(state === 'overdue' ? { expiresInSeconds: -1 } : {}),
  });
  if (state === 'paid' || state === 'refund_pending' || state === 'refunded') {
    const attempt = await makeAttempt(ctx.db, order, { status: 'succeeded' });
    await makeNotification(ctx.db, order);
    if (state === 'refund_pending') await makeRefund(ctx.db, order, attempt);
    if (state === 'refunded') await makeRefund(ctx.db, order, attempt, { status: 'succeeded' });
  }
  return order;
}

async function pendingOrders(
  customer: CustomerRow,
  product: ProductRow,
  count: number,
): Promise<OrderRow[]> {
  const orders: OrderRow[] = [];
  for (let i = 0; i < count; i += 1) orders.push(await orderIn(customer, product, 'pending'));
  return orders;
}

const newestFirst = (orders: OrderRow[]): number[] =>
  orders.map((order) => order.order_number).sort((a, b) => b - a);

// ---- shape -----------------------------------------------------------------------------------------

describe('a list item', () => {
  it('names the customer and counts lines and units, and carries no email address', async () => {
    const customer = await makeCustomer(ctx.db, {
      name: 'Dana List',
      email: 'dana.list@example.com',
    });
    const chair = await ample({ name: 'Chair' });
    const lamp = await ample({ name: 'Lamp' });
    const order = await makeOrder(ctx.db, {
      customer,
      lines: [
        { product: chair, quantity: 3 },
        { product: lamp, quantity: 2 },
      ],
    });
    await checked();

    const response = await get();
    expect(response.statusCode, response.body).toBe(200);
    // The customer's address is in the database and nowhere in the answer.
    expect(response.body).not.toContain('@');
    const read = OrderListResponse.parse(response.json());

    expect(read.nextCursor).toBeNull();
    expect(read.serverNow).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(read.items).toEqual([
      {
        id: order.id,
        orderNumber: order.order_number,
        orderRef: `ORD-${String(order.order_number)}`,
        customerId: customer.id,
        customerName: 'Dana List',
        currency: 'GBP',
        paymentStatus: 'pending',
        orderStatus: 'pending',
        totalMinor: order.total_minor,
        lineCount: 2,
        unitCount: 5,
        createdAt: order.created_at.toISOString(),
        expiresAt: order.expires_at.toISOString(),
        availableActions: ['pay'],
      },
    ]);
  });

  // The response schema drops a key it does not know, so a leak of the address would be invisible in
  // the HTTP body. The function's own answer is checked key by key.
  it('has exactly the keys of the list item and no address, before the response is serialised', async () => {
    const customer = await makeCustomer(ctx.db, { email: 'key.check@example.com' });
    await orderIn(customer, await ample(), 'pending');
    await checked();

    const result = await listOrders(ctx.db, { limit: 20 });
    expect(result.items).toHaveLength(1);
    expect(Object.keys(result.items[0] ?? {}).sort()).toEqual([
      'availableActions',
      'createdAt',
      'currency',
      'customerId',
      'customerName',
      'expiresAt',
      'id',
      'lineCount',
      'orderNumber',
      'orderRef',
      'orderStatus',
      'paymentStatus',
      'totalMinor',
      'unitCount',
    ]);
    expect(JSON.stringify(result)).not.toContain('@');
  });

  it('counts the lines and units of each order separately', async () => {
    const customer = await makeCustomer(ctx.db);
    const a = await ample();
    const b = await ample();
    const c = await ample();
    const one = await makeOrder(ctx.db, { customer, lines: [{ product: a, quantity: 7 }] });
    const three = await makeOrder(ctx.db, {
      customer,
      lines: [
        { product: a, quantity: 1 },
        { product: b, quantity: 1 },
        { product: c, quantity: 1 },
      ],
    });
    const two = await makeOrder(ctx.db, {
      customer,
      lines: [
        { product: b, quantity: 4 },
        { product: c, quantity: 5 },
      ],
    });
    await checked();

    const read = await page();
    const counts = Object.fromEntries(
      read.items.map((item) => [item.orderNumber, [item.lineCount, item.unitCount]]),
    );
    expect(counts).toEqual({
      [one.order_number]: [1, 7],
      [three.order_number]: [3, 3],
      [two.order_number]: [2, 9],
    });
  });

  it('shows an order in euros with its own currency', async () => {
    const customer = await makeCustomer(ctx.db, { orderCurrency: 'EUR', deliveryCountry: 'IE' });
    await orderIn(customer, await ample(), 'pending');
    await checked();

    const read = await page({ customerId: customer.id });
    expect(read.items.map((item) => item.currency)).toEqual(['EUR']);
  });
});

// ---- order and paging --------------------------------------------------------------------------------

describe('order and paging', () => {
  it('lists the newest order first', async () => {
    const customer = await makeCustomer(ctx.db);
    const orders = await pendingOrders(customer, await ample(), 6);
    await checked();

    const read = await page();
    expect(numbersOf(read)).toEqual(newestFirst(orders));
    expect(read.nextCursor).toBeNull();
  });

  it.each([1, 2, 7, 20, 100, 'the default'] as const)(
    'visits every order exactly once with %s per page',
    async (size) => {
      const customer = await makeCustomer(ctx.db);
      const orders = await pendingOrders(customer, await ample(), 25);
      await checked();

      const limit = size === 'the default' ? 20 : size;
      const pages = await walk(size === 'the default' ? {} : { limit });

      expect(numbersOf(...pages)).toEqual(newestFirst(orders));
      pages.forEach((read, index) => {
        const last = index === pages.length - 1;
        // Every page but the last is full and points on; the last is never empty and ends.
        if (last) {
          expect(read.nextCursor).toBeNull();
          expect(read.items.length).toBeGreaterThan(0);
        } else {
          expect(read.items).toHaveLength(limit);
          expect(read.nextCursor).toBe(String(read.items.at(-1)?.orderNumber));
        }
        expect(read.items.length).toBeLessThanOrEqual(limit);
      });
      expect(pages).toHaveLength(Math.ceil(25 / limit));
    },
  );

  it.each([
    { orders: 0, limit: 10, sizes: [0] },
    { orders: 1, limit: 10, sizes: [1] },
    { orders: 10, limit: 10, sizes: [10] },
    { orders: 11, limit: 10, sizes: [10, 1] },
    { orders: 20, limit: 10, sizes: [10, 10] },
    { orders: 21, limit: 10, sizes: [10, 10, 1] },
  ])(
    'a full last page ends the list: $orders orders at $limit per page make pages of $sizes',
    async ({ orders, limit, sizes }) => {
      const customer = await makeCustomer(ctx.db);
      await pendingOrders(customer, await ample(), orders);
      await checked();

      const pages = await walk({ limit });
      expect(pages.map((read) => read.items.length)).toEqual(sizes);
      expect(pages.at(-1)?.nextCursor).toBeNull();
      expect(pages.slice(0, -1).every((read) => read.nextCursor !== null)).toBe(true);
    },
  );

  it.each(['1', '100'])('accepts a limit of %s', async (limit) => {
    await orderIn(await makeCustomer(ctx.db), await ample(), 'pending');
    await checked();
    const read = await page({ limit });
    expect(read.items).toHaveLength(1);
  });

  it.each(['0', '101', 'abc', '1.5', '', '-1', '1e3'])(
    'rejects a limit of %j with 400 validation_error',
    async (limit) => {
      expectProblem(await get({ limit }), 400, 'validation_error');
    },
  );

  it('rejects a query parameter it does not know, and a repeated one', async () => {
    expectProblem(await get({ sort: 'asc' }), 400, 'validation_error');
    expectProblem(
      await ctx.app.inject({ method: 'GET', url: '/api/orders?limit=5&limit=6' }),
      400,
      'validation_error',
    );
  });
});

// ---- the cursor --------------------------------------------------------------------------------------

describe('the cursor', () => {
  it('continues exactly after the last order the previous page showed', async () => {
    const customer = await makeCustomer(ctx.db);
    const orders = await pendingOrders(customer, await ample(), 6);
    await checked();
    const expected = newestFirst(orders);

    const first = await page({ limit: 2 });
    expect(numbersOf(first)).toEqual(expected.slice(0, 2));
    expect(first.nextCursor).toBe(String(expected[1]));

    const second = await page({ limit: 2, cursor: cursorOf(first) });
    expect(numbersOf(second)).toEqual(expected.slice(2, 4));

    // The cursor is a bound, not a page number: any order number works, and the order itself is
    // excluded.
    const lowest = expected.at(-1);
    expect(numbersOf(await page({ cursor: String(lowest) }))).toEqual([]);
    expect(numbersOf(await page({ cursor: String((lowest ?? 0) + 1) }))).toEqual([lowest]);
  });

  it('gives an empty last page for the lowest cursor, and the newest page for the highest', async () => {
    const customer = await makeCustomer(ctx.db);
    const orders = await pendingOrders(customer, await ample(), 3);
    await checked();

    const none = await page({ cursor: '1' });
    expect(none.items).toEqual([]);
    expect(none.nextCursor).toBeNull();

    const everything = await page({ cursor: '2147483647' });
    expect(numbersOf(everything)).toEqual(newestFirst(orders));
    expect(everything.nextCursor).toBeNull();
  });

  it('reads a cursor written with leading zeros as the number it spells', async () => {
    const customer = await makeCustomer(ctx.db);
    const orders = await pendingOrders(customer, await ample(), 3);
    await checked();
    const sorted = newestFirst(orders);
    const cursor = String(sorted[1]).padStart(10, '0');
    expect(numbersOf(await page({ cursor }))).toEqual(sorted.slice(2));
  });

  // Ten digits pass the digits-only pattern, but `order_number` is an int4: a value past it must be
  // refused at the boundary, never reach the database as a failed cast (a 500).
  it.each([
    '0',
    '0000000000',
    '9999999999',
    '2147483648',
    '12345678901',
    'abc',
    'zz-probe-zz',
    '-1',
    '1.5',
    '',
    ' 7',
  ])('rejects the cursor %j with 400 validation_error', async (cursor) => {
    const response = await get({ cursor });
    expectProblem(response, 400, 'validation_error');
    // A problem never repeats what the client sent.
    if (cursor.length >= 5) expect(response.body).not.toContain(cursor);
  });
});

// ---- filters -----------------------------------------------------------------------------------------

describe('filters', () => {
  // Customer A has one order in every state; customer B has a pending and a paid one. They are
  // interleaved, so a filter that is ignored lets another customer's or status's order through.
  async function scenario() {
    const a = await makeCustomer(ctx.db, { name: 'Ada Filter' });
    const b = await makeCustomer(ctx.db, { name: 'Ben Filter' });
    const product = await ample();
    const orders = {
      aPending: await orderIn(a, product, 'pending'),
      bPending: await orderIn(b, product, 'pending'),
      aPaid: await orderIn(a, product, 'paid'),
      bPaid: await orderIn(b, product, 'paid'),
      aExpired: await orderIn(a, product, 'expired'),
      aRefundPending: await orderIn(a, product, 'refund_pending'),
      aRefunded: await orderIn(a, product, 'refunded'),
    };
    await checked();
    return { a, b, orders };
  }

  it('by customer alone', async () => {
    const { a, b, orders } = await scenario();
    expect(numbersOf(await page({ customerId: a.id }))).toEqual(
      newestFirst([
        orders.aPending,
        orders.aPaid,
        orders.aExpired,
        orders.aRefundPending,
        orders.aRefunded,
      ]),
    );
    expect(numbersOf(await page({ customerId: b.id }))).toEqual(
      newestFirst([orders.bPending, orders.bPaid]),
    );
  });

  it('by payment status alone, for every status', async () => {
    const { orders } = await scenario();
    const expected: Record<PaymentStatus, OrderRow[]> = {
      pending: [orders.aPending, orders.bPending],
      paid: [orders.aPaid, orders.bPaid],
      expired: [orders.aExpired],
      refund_pending: [orders.aRefundPending],
      refunded: [orders.aRefunded],
    };
    for (const [status, rows] of Object.entries(expected)) {
      const read = await page({ paymentStatus: status });
      expect(numbersOf(read), status).toEqual(newestFirst(rows));
      expect(new Set(read.items.map((item) => item.paymentStatus))).toEqual(new Set([status]));
    }
  });

  it('by order status alone, for every status', async () => {
    const { orders } = await scenario();
    const expected = {
      pending: [orders.aPending, orders.bPending],
      confirmed: [orders.aPaid, orders.bPaid, orders.aRefundPending],
      cancelled: [orders.aExpired],
      refunded: [orders.aRefunded],
    };
    for (const [status, rows] of Object.entries(expected)) {
      const read = await page({ orderStatus: status });
      expect(numbersOf(read), status).toEqual(newestFirst(rows));
      expect(new Set(read.items.map((item) => item.orderStatus))).toEqual(new Set([status]));
    }
  });

  it('by all three together, which narrow each other', async () => {
    const { a, b, orders } = await scenario();
    expect(
      numbersOf(await page({ customerId: a.id, paymentStatus: 'paid', orderStatus: 'confirmed' })),
    ).toEqual([orders.aPaid.order_number]);
    expect(
      numbersOf(
        await page({ customerId: a.id, paymentStatus: 'refund_pending', orderStatus: 'confirmed' }),
      ),
    ).toEqual([orders.aRefundPending.order_number]);
    // The two statuses are a pair the table allows only together: a mismatch is an empty list, not an error.
    const none = await page({ customerId: a.id, paymentStatus: 'paid', orderStatus: 'pending' });
    expect(none.items).toEqual([]);
    // The customer filter is part of it: B has a paid order too, and it is not A's.
    expect(
      numbersOf(await page({ customerId: b.id, paymentStatus: 'paid', orderStatus: 'confirmed' })),
    ).toEqual([orders.bPaid.order_number]);
  });

  it('keeps its filters across the pages of a walk', async () => {
    const { a, orders } = await scenario();
    const pages = await walk({ customerId: a.id, limit: 2 });
    expect(pages.map((read) => read.items.length)).toEqual([2, 2, 1]);
    expect(numbersOf(...pages)).toEqual(
      newestFirst([
        orders.aPending,
        orders.aPaid,
        orders.aExpired,
        orders.aRefundPending,
        orders.aRefunded,
      ]),
    );
  });

  it('answers an empty list, not an error, for a known customer with no orders', async () => {
    const lonely = await makeCustomer(ctx.db);
    await scenario();

    const response = await get({ customerId: lonely.id });
    expect(response.statusCode, response.body).toBe(200);
    const read = OrderListResponse.parse(response.json());
    expect(read.items).toEqual([]);
    expect(read.nextCursor).toBeNull();
    expect(read.serverNow).toMatch(/Z$/);
  });

  it('answers 404 customer_not_found for a customer that does not exist, without repeating the id', async () => {
    await scenario();
    const response = await get({ customerId: 'cus_probe_nobody' });
    expectProblem(response, 404, 'customer_not_found');
    expect(response.body).not.toContain('cus_probe_nobody');
  });

  it.each([
    ['paymentStatus', 'nope'],
    ['paymentStatus', 'PAID'],
    ['orderStatus', 'nope'],
    ['orderStatus', 'expired'],
    ['customerId', ''],
  ])('rejects %s=%j with 400 validation_error', async (name, value) => {
    expectProblem(await get({ [name]: value }), 400, 'validation_error');
  });

  it('continues below the cursor under the new filter when the filter changes between pages', async () => {
    const { a, b } = await scenario();
    const first = await page({ customerId: a.id, limit: 2 });
    const cursor = cursorOf(first);

    const bOrders = await ctx.db
      .selectFrom('orders')
      .select('order_number')
      .where('customer_id', '=', b.id)
      .where('order_number', '<', Number(cursor))
      .orderBy('order_number', 'desc')
      .execute();
    const read = await page({ customerId: b.id, cursor });
    expect(numbersOf(read)).toEqual(bOrders.map((row) => row.order_number));
    expect(read.items.length).toBeGreaterThan(0);
  });
});

// ---- the data moves while a client pages -----------------------------------------------------------

describe('paging while orders are created', () => {
  it('neither repeats nor drops an order when newer ones arrive between reads', async () => {
    const customer = await makeCustomer(ctx.db);
    const product = await ample();
    const original = await pendingOrders(customer, product, 6);
    await checked();

    const first = await page({ limit: 2 });
    const newer1 = await orderIn(customer, product, 'pending');
    const second = await page({ limit: 2, cursor: cursorOf(first) });
    const newer2 = await orderIn(customer, product, 'pending');
    const newer3 = await orderIn(customer, product, 'pending');
    const third = await page({ limit: 2, cursor: cursorOf(second) });

    // Order numbers only grow, so a new order is always above every cursor: the three pages are the
    // six orders that existed when the first was read, each once, none of the new ones.
    expect(numbersOf(first, second, third)).toEqual(newestFirst(original));
    expect(third.nextCursor).toBeNull();

    // A fresh walk starts at the new orders.
    expect(numbersOf(...(await walk({ limit: 4 })))).toEqual(
      newestFirst([...original, newer1, newer2, newer3]),
    );
  });
});

// ---- availableActions --------------------------------------------------------------------------------

describe('availableActions', () => {
  it('offers pay while time is left, refund once paid, and nothing else, as the detail does', async () => {
    const customer = await makeCustomer(ctx.db);
    const product = await ample();
    const expected: Record<State, string[]> = {
      pending: ['pay'],
      // The deadline passed a second ago and the expiry has not run: `pay` would only be refused.
      overdue: [],
      paid: ['refund'],
      expired: [],
      refund_pending: [],
      refunded: [],
    };
    const orders = new Map<State, OrderRow>();
    for (const state of Object.keys(expected) as State[]) {
      orders.set(state, await orderIn(customer, product, state));
    }
    await checked();

    const read = await page();
    expect(read.items).toHaveLength(6);
    for (const [state, actions] of Object.entries(expected) as [State, string[]][]) {
      const order = orders.get(state);
      const item = read.items.find((candidate) => candidate.orderNumber === order?.order_number);
      expect(item?.availableActions, state).toEqual(actions);
      // The list and the detail agree for every state (the detail has the same clock rule).
      const detail = order ? await loadOrderDetail(ctx.db, order.id) : undefined;
      expect(detail?.availableActions, `${state} in the detail`).toEqual(actions);
    }
  });

  // `now()` is frozen at the start of a transaction, so inside one that has waited it is in the past.
  // The deadline is 100 ms after the start and the database sleeps for 300 ms: only a clock read by the
  // statement itself sees the deadline gone. Only the database's own clock is compared with itself.
  it('judges the deadline by the clock read in the statement, not by the start of a transaction', async () => {
    const customer = await makeCustomer(ctx.db);
    const order = await orderIn(customer, await ample(), 'pending');
    await checked();

    await ctx.db.transaction().execute(async (trx) => {
      await sql`update orders set expires_at = now() + interval '100 milliseconds'
        where id = ${order.id}`.execute(trx);
      await sql`select pg_sleep(0.3)`.execute(trx);
      const before = await clockOf(trx);
      const result = await listOrders(trx, { customerId: customer.id, limit: 20 });
      const after = await clockOf(trx);

      expect(result.items[0]?.availableActions).toEqual([]);
      const serverNow = Date.parse(result.serverNow);
      expect(serverNow).toBeGreaterThanOrEqual(before);
      expect(serverNow).toBeLessThanOrEqual(after);
    });
  });

  it('reads the clock of its own statement for a page with no rows, too', async () => {
    const customer = await makeCustomer(ctx.db);
    await ctx.db.transaction().execute(async (trx) => {
      await sql`select now()`.execute(trx); // the transaction's start is fixed here
      await sql`select pg_sleep(0.3)`.execute(trx);
      const before = await clockOf(trx);
      const result = await listOrders(trx, { customerId: customer.id, limit: 20 });
      const after = await clockOf(trx);

      expect(result.items).toEqual([]);
      const serverNow = Date.parse(result.serverNow);
      expect(serverNow).toBeGreaterThanOrEqual(before);
      expect(serverNow).toBeLessThanOrEqual(after);
    });
  });

  // The host's clock is never consulted: with `Date` set a century ahead, an order the database says
  // has time left is still payable, and with it set a century back, one that is overdue still is not.
  // (Only `Date` is faked; timers and the driver run on the real ones.)
  it('never judges by the host clock', async () => {
    const customer = await makeCustomer(ctx.db);
    const product = await ample();
    const inTime = await orderIn(customer, product, 'pending');
    const overdue = await orderIn(customer, product, 'overdue');
    await checked();

    const actionsOf = (read: OrderListResponse, order: OrderRow) =>
      read.items.find((item) => item.orderNumber === order.order_number)?.availableActions;

    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2100-01-01T00:00:00.000Z'));
      const future = await page();
      expect(actionsOf(future, inTime)).toEqual(['pay']);

      vi.setSystemTime(new Date('1990-01-01T00:00:00.000Z'));
      const past = await page();
      expect(actionsOf(past, overdue)).toEqual([]);
      expect(actionsOf(past, inTime)).toEqual(['pay']);
      // `serverNow` is the database's, so it is this year's whatever the host says.
      expect(Date.parse(past.serverNow)).toBeGreaterThan(Date.parse('2020-01-01T00:00:00.000Z'));
      expect(Date.parse(past.serverNow)).toBeLessThan(Date.parse('2090-01-01T00:00:00.000Z'));
    } finally {
      vi.useRealTimers();
    }
  });
});

// The database's clock in milliseconds, read inside the given transaction.
async function clockOf(db: Kysely<Database>): Promise<number> {
  const { rows } = await sql<{ t: Date }>`select clock_timestamp() as t`.execute(db);
  return (rows[0]?.t ?? new Date(Number.NaN)).getTime();
}

// ---- no side effects ---------------------------------------------------------------------------------

// Everything a read must leave alone: the order tables, the keys, the jobs, every product's stock and
// every customer's counters.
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
  const counters = await ctx.db
    .selectFrom('customers')
    .select(['id', 'completed_orders_count', 'abandoned_orders_count'])
    .orderBy('id')
    .execute();
  const statuses = await ctx.db
    .selectFrom('orders')
    .select(['id', 'payment_status', 'order_status', 'expires_at'])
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
    counters,
    statuses,
  };
}

describe('a read writes nothing', () => {
  it('leaves rows, events, jobs, stock and counters as they were after any series of reads', async () => {
    const customer = await makeCustomer(ctx.db);
    const product = await ample();
    for (const state of [
      'pending',
      'overdue',
      'paid',
      'expired',
      'refund_pending',
      'refunded',
    ] as const) {
      await orderIn(customer, product, state);
    }
    const lonely = await makeCustomer(ctx.db);
    await checked();
    const before = await footprint();

    await walk({ limit: 2 });
    await page({ customerId: customer.id, paymentStatus: 'paid' });
    await page({ orderStatus: 'cancelled', limit: 100 });
    await page({ customerId: lonely.id });
    expectProblem(await get({ customerId: 'cus_probe_nobody' }), 404, 'customer_not_found');
    expectProblem(await get({ cursor: '9999999999' }), 400, 'validation_error');
    expectProblem(await get({ limit: 0 }), 400, 'validation_error');

    expect(await footprint()).toEqual(before);
  });
});

// ---- statements --------------------------------------------------------------------------------------

describe('how many statements a page costs', () => {
  it('reads a page of 100 orders with one statement, two when a customer is named', async () => {
    const customer = await makeCustomer(ctx.db);
    const product = await ample();
    const orders = await pendingOrders(customer, product, 101);
    await checked();

    const pool = new pg.Pool({ connectionString: inject('databaseUrl'), max: 2 });
    let statements = 0;
    const counting = new Kysely<Database>({
      dialect: new PostgresDialect({ pool }),
      log: (event) => {
        if (event.level === 'query') statements += 1;
      },
    });
    try {
      const first = await listOrders(counting, { limit: 100 });
      expect(statements).toBe(1);
      expect(first.items).toHaveLength(100);
      expect(first.nextCursor).toBe(String(first.items.at(-1)?.orderNumber));

      statements = 0;
      const named = await listOrders(counting, { customerId: customer.id, limit: 100 });
      expect(statements).toBe(2); // the customer check and the page
      expect(named.items).toHaveLength(100);

      statements = 0;
      const second = await listOrders(counting, { limit: 100, cursor: cursorOf(first) });
      expect(statements).toBe(1);
      expect(second.items).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
      expect(numbersOf(first, second)).toEqual(newestFirst(orders));
    } finally {
      await counting.destroy();
    }
  });
});
