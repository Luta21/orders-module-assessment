import { randomUUID } from 'node:crypto';
import { OrderDetailDto } from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import { sql, type Kysely, type Transaction } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import { attachOrder, claimKey, hashRequest } from '../../src/db/idempotency.ts';
import type { Database } from '../../src/db/types.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss, jobsOf } from '../support/boss.ts';
import { closeTestDb, resetDb, seedDemo } from '../support/db.ts';
import {
  makeAttempt,
  makeCustomer,
  makeNotification,
  makeOrder,
  makeProduct,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { waitForLockWait } from '../support/locks.ts';

// I4 (design section 8, "Create order", step 2): the idempotency key of `POST /api/orders`. The
// requests go through the real application against a real Postgres. The concurrent cases are made
// deterministic with a lock the test holds, never a sleep: a transaction owns the `(scope, key)` row,
// the request is started and `pg_stat_activity` shows it queued behind that row, and only then does
// the owner commit or roll back.

let ctx: TestApp;
let racers: Kysely<Database>; // a pool of its own for the transaction that holds the key
let baseline: Baseline;

beforeAll(async () => {
  ctx = await startTestApp();
  racers = createDb(inject('databaseUrl'), { max: 4 });
});

afterAll(async () => {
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
  baseline = await captureBaseline(ctx.db);
});

afterEach(async () => {
  await assertInvariants(ctx.db, baseline);
});

type CartLineInput = { productId: string; quantity: number };

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';
const ARMCHAIR = [{ productId: 'prod_armchair', quantity: 1 }];

function post(
  payload: unknown,
  key: string | null = randomUUID(),
  app: TestApp['app'] = ctx.app,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: '/api/orders',
    payload: payload as object,
    headers: key === null ? {} : { 'idempotency-key': key },
  });
}

function body(
  email: string,
  lines: CartLineInput[],
  extra: { couponCode?: string; expectedTotalMinor?: number } = {},
) {
  return { email, lines, ...extra };
}

function orderOf(response: LightMyRequestResponse): OrderDetailDto {
  expect(response.statusCode, response.body).toBe(201);
  return OrderDetailDto.parse(response.json());
}

// What a rejected or replayed request must leave alone.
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
    jobs: await count('pgboss.job'),
    stock,
  };
}

async function stockOf(productId: string): Promise<number> {
  const row = await ctx.db
    .selectFrom('products')
    .select('in_stock')
    .where('id', '=', productId)
    .executeTakeFirstOrThrow();
  return row.in_stock;
}

// ---- the header --------------------------------------------------------------------------------

describe('the Idempotency-Key header', () => {
  it('is required: a missing key is 400 idempotency_key_required, and nothing is written', async () => {
    const before = await footprint();
    const response = await post(
      body('alice@example.com', [{ productId: 'prod_sofa', quantity: 1 }]),
      null,
    );
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    expect(response.json()).toMatchObject({ code: 'idempotency_key_required', status: 400 });
    expect(await footprint()).toEqual(before);
  });

  it.each([
    ['not-a-uuid'],
    ['12345'],
    ['00000000-0000-0000-0000-00000000000'], // one character short
    ['zzzzzzzz-zzzz-4zzz-8zzz-zzzzzzzzzzzz'],
    [`${randomUUID()}, ${randomUUID()}`], // two headers joined by the HTTP stack
  ])('rejects %j with 400 validation_error, naming the header and not echoing it', async (key) => {
    const before = await footprint();
    const response = await post(
      body('alice@example.com', [{ productId: 'prod_sofa', quantity: 1 }]),
      key,
    );
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    const problem = response.json<{ code: string; errors: { path: string }[] }>();
    expect(problem.code).toBe('validation_error');
    expect(problem.errors.map((e) => e.path)).toEqual(['headers.idempotency-key']);
    expect(response.body).not.toContain(key);
    expect(await footprint()).toEqual(before);
  });

  it('is checked after the body: a request wrong in both ways reports the body', async () => {
    const response = await post({ email: 'alice@example.com', lines: [] }, null);
    expect(response.statusCode).toBe(400);
    const problem = response.json<{ code: string; errors?: { path: string }[] }>();
    expect(problem.code).toBe('validation_error');
    expect(problem.errors?.map((e) => e.path)).toEqual(['lines']);
  });

  it('accepts a UUID in either case, and treats the two spellings as one key', async () => {
    const key = randomUUID();
    const first = orderOf(await post(body('emma@example.com', ARMCHAIR), key.toUpperCase()));
    const second = orderOf(await post(body('emma@example.com', ARMCHAIR), key));
    expect(second.id).toBe(first.id);
    expect((await footprint()).orders).toBe(1);
  });
});

// ---- a replay ----------------------------------------------------------------------------------

describe('the same key and the same request', () => {
  const lines = [
    { productId: 'prod_sofa', quantity: 1 },
    { productId: 'prod_notebook', quantity: 2 },
  ];

  it('answers 201 with the same order both times, and makes one order, one reservation and one job', async () => {
    const key = randomUUID();
    const first = await post(body('alice@example.com', lines), key);
    const afterFirst = await footprint();
    const second = await post(body('alice@example.com', lines), key);
    const a = orderOf(first);
    const b = orderOf(second);

    expect(b.id).toBe(a.id);
    expect(b.orderNumber).toBe(a.orderNumber);
    expect(b.createdAt).toBe(a.createdAt);
    expect(b.totalMinor).toBe(a.totalMinor);
    // The same order, read again: only the time of the read differs.
    expect({ ...b, serverNow: '' }).toEqual({ ...a, serverNow: '' });
    expect(Date.parse(b.serverNow)).toBeGreaterThanOrEqual(Date.parse(a.serverNow));

    expect(await footprint(), 'the replay wrote nothing').toEqual(afterFirst);
    expect(afterFirst.orders).toBe(1);
    expect(afterFirst.orderEvents).toBe(1);
    expect(afterFirst.idempotencyKeys).toBe(1);
    expect(await jobsOf(ctx.db, 'order.expire')).toHaveLength(1);
    expect(await stockOf('prod_sofa')).toBe(4);
    expect(await stockOf('prod_notebook')).toBe(98);

    const keyRow = await ctx.db
      .selectFrom('idempotency_keys')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(keyRow).toMatchObject({ scope: 'order.create:cus_alice', key, order_id: a.id });
  });

  it('shows the order as it is now: paid, with a refund on offer', async () => {
    const key = randomUUID();
    const created = orderOf(await post(body('alice@example.com', lines), key));
    expect(created.paymentStatus).toBe('pending');
    expect(created.availableActions).toEqual(['pay']);

    // What a settled payment leaves behind, written by hand: the status pair, the time, the attempt
    // that was paid and the confirmation that waits to be sent.
    await ctx.db
      .updateTable('orders')
      .set({ payment_status: 'paid', order_status: 'confirmed', paid_at: sql<string>`now()` })
      .where('id', '=', created.id)
      .execute();
    const row = await ctx.db
      .selectFrom('orders')
      .selectAll()
      .where('id', '=', created.id)
      .executeTakeFirstOrThrow();
    await makeAttempt(ctx.db, row, { status: 'succeeded' });
    await makeNotification(ctx.db, row, { status: 'queued' });
    baseline = await captureBaseline(ctx.db);

    const replay = orderOf(await post(body('alice@example.com', lines), key));
    expect(replay.id).toBe(created.id);
    expect(replay.paymentStatus).toBe('paid');
    expect(replay.orderStatus).toBe('confirmed');
    expect(replay.availableActions).toEqual(['refund']);
    expect(replay.paidAt).not.toBeNull();
    expect(replay.attempts).toHaveLength(1);
    expect(replay.notifications).toHaveLength(1);
    expect((await footprint()).orders).toBe(1);
  });

  it('is a replay however the request is written', async () => {
    const key = randomUUID();
    const created = orderOf(await post(body('alice@example.com', lines), key));
    const variants: [string, unknown][] = [
      ['lines in another order', body('alice@example.com', [...lines].reverse())],
      [
        'lines split across duplicates',
        body('alice@example.com', [
          { productId: 'prod_notebook', quantity: 1 },
          { productId: 'prod_sofa', quantity: 1 },
          { productId: 'prod_notebook', quantity: 1 },
        ]),
      ],
      ['an address in other case, with spaces', body('  ALICE@Example.com ', lines)],
      [
        'an expected total that is wrong',
        body('alice@example.com', lines, { expectedTotalMinor: 1 }),
      ],
      [
        'an expected total that is right',
        body('alice@example.com', lines, { expectedTotalMinor: created.totalMinor }),
      ],
    ];
    const before = await footprint();
    for (const [label, payload] of variants) {
      const replay = await post(payload, key);
      expect(replay.statusCode, `${label}: ${replay.body}`).toBe(201);
      expect(OrderDetailDto.parse(replay.json()).id, label).toBe(created.id);
    }
    expect(await footprint(), 'no replay wrote anything').toEqual(before);
  });

  it('treats a coupon the same however it is typed', async () => {
    const key = randomUUID();
    const created = orderOf(
      await post(body('alice@example.com', lines, { couponCode: 'SAVE10' }), key),
    );
    const replay = orderOf(
      await post(body('alice@example.com', lines, { couponCode: ' save10 ' }), key),
    );
    expect(replay.id).toBe(created.id);
    expect(replay.coupon).toEqual({ code: 'SAVE10', discountBps: 1000, category: null });
    expect((await footprint()).orders).toBe(1);
  });

  it('still answers with the order after the stock ran out, the price moved and the coupon expired', async () => {
    const key = randomUUID();
    const created = orderOf(
      await post(body('alice@example.com', lines, { couponCode: 'SAVE10' }), key),
    );
    await ctx.db.updateTable('products').set({ in_stock: 0, price_gbp_minor: 1 }).execute();
    await ctx.db.updateTable('discount_coupons').set({ expired: true }).execute();
    baseline = await captureBaseline(ctx.db);

    const replay = orderOf(
      await post(body('alice@example.com', lines, { couponCode: 'SAVE10' }), key),
    );
    expect(replay.id).toBe(created.id);
    expect(replay.totalMinor).toBe(created.totalMinor);
    expect(replay.lines.map((l) => l.unitNetMinor)).toEqual(
      created.lines.map((l) => l.unitNetMinor),
    );
  });
});

// ---- a different request under the same key -----------------------------------------------------

describe('the same key and a different request', () => {
  const lines = [
    { productId: 'prod_sofa', quantity: 1 },
    { productId: 'prod_notebook', quantity: 2 },
  ];

  it.each([
    [
      'a different quantity',
      body('alice@example.com', [
        { productId: 'prod_sofa', quantity: 1 },
        { productId: 'prod_notebook', quantity: 3 },
      ]),
    ],
    [
      'a different product',
      body('alice@example.com', [
        { productId: 'prod_sofa', quantity: 1 },
        { productId: 'prod_headphones', quantity: 2 },
      ]),
    ],
    [
      'an extra line',
      body('alice@example.com', [...lines, { productId: 'prod_headphones', quantity: 1 }]),
    ],
    ['a coupon added', body('alice@example.com', lines, { couponCode: 'SAVE10' })],
  ])('is 422 idempotency_key_reuse for %s, and writes nothing', async (_label, payload) => {
    const key = randomUUID();
    orderOf(await post(body('alice@example.com', lines), key));
    const before = await footprint();
    const response = await post(payload, key);
    expect(response.statusCode, response.body).toBe(422);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    expect(response.json()).toMatchObject({ code: 'idempotency_key_reuse', status: 422 });
    expect(await footprint()).toEqual(before);
  });

  it('is 422 for a different coupon, and for a coupon removed', async () => {
    const key = randomUUID();
    orderOf(await post(body('alice@example.com', lines, { couponCode: 'SAVE10' }), key));
    const before = await footprint();
    for (const payload of [
      body('alice@example.com', lines, { couponCode: 'FURN15' }),
      body('alice@example.com', lines),
    ]) {
      const response = await post(payload, key);
      expect(response.statusCode, response.body).toBe(422);
      expect(response.json<{ code: string }>().code).toBe('idempotency_key_reuse');
    }
    expect(await footprint()).toEqual(before);
  });

  it('keeps one customer from reaching the order of another with a shared key', async () => {
    const key = randomUUID();
    const alice = orderOf(
      await post(body('alice@example.com', [{ productId: 'prod_notebook', quantity: 1 }]), key),
    );
    const brian = orderOf(
      await post(body('brian@example.com', [{ productId: 'prod_notebook', quantity: 1 }]), key),
    );
    expect(brian.id).not.toBe(alice.id);
    expect(brian.customerId).toBe('cus_brian');
    expect(alice.customerId).toBe('cus_alice');
    const keys = await ctx.db
      .selectFrom('idempotency_keys')
      .select(['scope', 'key', 'order_id'])
      .orderBy('scope')
      .execute();
    expect(keys).toEqual([
      { scope: 'order.create:cus_alice', key, order_id: alice.id },
      { scope: 'order.create:cus_brian', key, order_id: brian.id },
    ]);
  });

  it('lets a key be used again after an attempt that failed, with the same or another request', async () => {
    const key = randomUUID();
    const monitor = [{ productId: 'prod_monitor', quantity: 1 }];
    const failed = await post(body('brian@example.com', monitor), key);
    expect(failed.statusCode).toBe(409);
    expect((await footprint()).idempotencyKeys).toBe(0);
    const other = orderOf(
      await post(body('brian@example.com', [{ productId: 'prod_desk', quantity: 1 }]), key),
    );
    expect(other.lines.map((l) => l.productId)).toEqual(['prod_desk']);
  });
});

// ---- a committed key with no order --------------------------------------------------------------

describe('a key that names no order', () => {
  it('is an internal error, never a second order', async () => {
    const key = randomUUID();
    await ctx.db
      .insertInto('idempotency_keys')
      .values({
        scope: 'order.create:cus_emma',
        key,
        request_hash: hashRequest({
          customerId: 'cus_emma',
          lines: [['prod_armchair', 1]],
          coupon: null,
        }),
      })
      .execute();
    const before = await footprint();
    const response = await post(body('emma@example.com', ARMCHAIR), key);
    expect(response.statusCode).toBe(500);
    expect(response.headers['content-type']).toBe(PROBLEM_JSON);
    const problem = response.json<Record<string, unknown>>();
    expect(problem.code).toBe('internal_error');
    expect(problem).not.toHaveProperty('detail');
    expect(await footprint()).toEqual(before);
  });
});

// ---- two requests with one key at once (deterministic) ------------------------------------------

class Rollback extends Error {}

// A transaction of its own inserts the `(scope, key)` row and holds it. The request is started, and
// the test waits until `pg_stat_activity` shows it queued behind that row. Only then does the holder
// `finish` (commit, or throw `Rollback`). The holder is released even when the wait fails, so a broken
// run cannot leave a lock behind for the rest of the file.
async function raceForKey(
  key: string,
  hash: string,
  finish: (trx: Transaction<Database>) => Promise<void>,
  start: () => Promise<LightMyRequestResponse>,
): Promise<LightMyRequestResponse> {
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = racers
    .transaction()
    .execute(async (trx) => {
      await trx
        .insertInto('idempotency_keys')
        .values({ scope: 'order.create:cus_emma', key, request_hash: hash })
        .execute();
      locked.resolve();
      await release.promise;
      await finish(trx);
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  holder.catch((error: unknown) => locked.reject(error));
  await locked.promise;

  const request = start();
  let waitFailure: Error | undefined;
  try {
    await waitForLockWait(ctx.db, { minWaiters: 1 });
  } catch (error) {
    waitFailure = error instanceof Error ? error : new Error(String(error));
  }
  release.resolve();
  const [held, response] = await Promise.allSettled([holder, request]);
  if (waitFailure !== undefined) throw waitFailure;
  if (held.status === 'rejected') throw held.reason as Error;
  if (response.status === 'rejected') throw response.reason as Error;
  return response.value;
}

const EMMA_HASH = hashRequest({
  customerId: 'cus_emma',
  lines: [['prod_armchair', 1]],
  coupon: null,
});

describe('two requests with the same key at the same time', () => {
  it('waits for the first to commit, then answers with its order and makes no second one', async () => {
    const key = randomUUID();
    const armchair = await ctx.db
      .selectFrom('products')
      .selectAll()
      .where('id', '=', 'prod_armchair')
      .executeTakeFirstOrThrow();
    const emma = await ctx.db
      .selectFrom('customers')
      .selectAll()
      .where('id', '=', 'cus_emma')
      .executeTakeFirstOrThrow();
    let heldOrderId = '';

    const response = await raceForKey(
      key,
      EMMA_HASH,
      async (trx) => {
        const order = await makeOrder(ctx.db, {
          customer: emma,
          lines: [{ product: armchair, quantity: 1 }],
        });
        heldOrderId = order.id;
        await attachOrder(trx, 'order.create:cus_emma', key, order.id);
      },
      () => post(body('emma@example.com', ARMCHAIR), key),
    );

    const replay = orderOf(response);
    expect(replay.id).toBe(heldOrderId);
    const orders = await ctx.db.selectFrom('orders').select('id').execute();
    expect(orders.map((o) => o.id)).toEqual([heldOrderId]);
    expect((await footprint()).idempotencyKeys).toBe(1);
    // The request made no job and no reservation of its own: the stock is the holder's one unit.
    expect(await jobsOf(ctx.db, 'order.expire')).toHaveLength(0);
    expect(await stockOf('prod_armchair')).toBe(0);
  });

  it('creates the order itself when the first transaction rolls back', async () => {
    const key = randomUUID();
    const response = await raceForKey(
      key,
      EMMA_HASH,
      () => Promise.reject(new Rollback('the first attempt failed')),
      () => post(body('emma@example.com', ARMCHAIR), key),
    );

    const created = orderOf(response);
    const orders = await ctx.db.selectFrom('orders').select('id').execute();
    expect(orders.map((o) => o.id)).toEqual([created.id]);
    const keys = await ctx.db.selectFrom('idempotency_keys').selectAll().execute();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ key, order_id: created.id, request_hash: EMMA_HASH });
    expect(await jobsOf(ctx.db, 'order.expire')).toHaveLength(1);
    expect(await stockOf('prod_armchair')).toBe(0);
  });

  it('ends with one order when two identical requests are simply sent together', async () => {
    const key = randomUUID();
    const [a, b] = await Promise.all([
      post(body('emma@example.com', ARMCHAIR), key),
      post(body('emma@example.com', ARMCHAIR), key),
    ]);
    const first = orderOf(a);
    const second = orderOf(b);
    expect(second.id).toBe(first.id);
    const after = await footprint();
    expect([after.orders, after.idempotencyKeys, after.orderEvents, after.jobs]).toEqual([
      1, 1, 1, 1,
    ]);
    expect(await stockOf('prod_armchair')).toBe(0);
  });

  it('ends with one order when ten identical requests are sent together', async () => {
    const key = randomUUID();
    const lines = [{ productId: 'prod_notebook', quantity: 2 }];
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => post(body('emma@example.com', lines), key)),
    );
    const ids = new Set(responses.map((r) => orderOf(r).id));
    expect(ids.size).toBe(1);
    const after = await footprint();
    expect([after.orders, after.idempotencyKeys, after.jobs]).toEqual([1, 1, 1]);
    expect(await stockOf('prod_notebook')).toBe(98);
  });
});

// ---- the helpers, one transaction at a time ------------------------------------------------------

describe('claimKey and attachOrder, directly', () => {
  const scope = 'order.create:cus_direct';

  async function twoOrders() {
    const customer = await makeCustomer(ctx.db, { id: 'cus_direct' });
    const product = await makeProduct(ctx.db);
    const lines = [{ product, quantity: 1 }];
    const first = await makeOrder(ctx.db, { customer, lines });
    const second = await makeOrder(ctx.db, { customer, lines });
    baseline = await captureBaseline(ctx.db);
    return { first, second };
  }

  async function storedOrderId(key: string): Promise<string | null | undefined> {
    const row = await ctx.db
      .selectFrom('idempotency_keys')
      .select('order_id')
      .where('scope', '=', scope)
      .where('key', '=', key)
      .executeTakeFirst();
    return row?.order_id;
  }

  it('claims a free key as new, and a key that is held as a replay or a mismatch', async () => {
    const { first } = await twoOrders();
    const key = randomUUID();
    await ctx.db.transaction().execute(async (trx) => {
      expect(await claimKey(trx, scope, key, 'hash-a')).toEqual({ kind: 'new' });
      await attachOrder(trx, scope, key, first.id);
    });
    await ctx.db.transaction().execute(async (trx) => {
      expect(await claimKey(trx, scope, key, 'hash-a')).toEqual({
        kind: 'replay',
        orderId: first.id,
      });
      expect(await claimKey(trx, scope, key, 'hash-b')).toEqual({ kind: 'mismatch' });
      // The same key in another scope is another key.
      expect(await claimKey(trx, 'order.create:cus_other', key, 'hash-a')).toEqual({ kind: 'new' });
      // That last claim is not attached to an order; take it back out.
      await trx
        .deleteFrom('idempotency_keys')
        .where('scope', '=', 'order.create:cus_other')
        .execute();
    });
    expect(await storedOrderId(key)).toBe(first.id);
  });

  it('attaches an order once and refuses a second, or one for a key nobody claimed', async () => {
    const { first, second } = await twoOrders();
    const key = randomUUID();
    await ctx.db.transaction().execute(async (trx) => {
      await claimKey(trx, scope, key, 'hash-a');
      await attachOrder(trx, scope, key, first.id);
    });

    await expect(
      ctx.db.transaction().execute((trx) => attachOrder(trx, scope, key, second.id)),
    ).rejects.toThrow(/attached 0/);
    expect(await storedOrderId(key), 'the first order is still the one named').toBe(first.id);

    await expect(
      ctx.db.transaction().execute((trx) => attachOrder(trx, scope, randomUUID(), first.id)),
    ).rejects.toThrow(/attached 0/);
  });

  it('refuses a committed key that names no order, however the request is written', async () => {
    const key = randomUUID();
    await ctx.db
      .insertInto('idempotency_keys')
      .values({ scope, key, request_hash: 'hash-a' })
      .execute();
    await expect(
      ctx.db.transaction().execute((trx) => claimKey(trx, scope, key, 'hash-a')),
    ).rejects.toThrow(/names no order/);
    // A different request under that key is still reported as a different request.
    await ctx.db.transaction().execute(async (trx) => {
      expect(await claimKey(trx, scope, key, 'hash-b')).toEqual({ kind: 'mismatch' });
    });
  });

  it('rolls the claim back with its transaction, so the key is free again', async () => {
    const key = randomUUID();
    await expect(
      ctx.db.transaction().execute(async (trx) => {
        expect(await claimKey(trx, scope, key, 'hash-a')).toEqual({ kind: 'new' });
        throw new Error('the order could not be created');
      }),
    ).rejects.toThrow('the order could not be created');
    expect(await storedOrderId(key)).toBeUndefined();
    await ctx.db.transaction().execute(async (trx) => {
      expect(await claimKey(trx, scope, key, 'hash-b')).toEqual({ kind: 'new' });
      await trx.deleteFrom('idempotency_keys').where('key', '=', key).execute();
    });
  });
});
