import { randomUUID } from 'node:crypto';
import { ProblemJson, StartAttemptResponse, type PaymentStatus } from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import { sql, type Kysely, type Transaction } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { CustomerRow, Database, OrderRow, ProductRow } from '../../src/db/types.ts';
import { ProviderUnavailable, type PaymentProvider } from '../../src/modules/payments/ports.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss } from '../support/boss.ts';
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
import { waitForLockWait } from '../support/locks.ts';

// I7, first half (design section 8, "Payment", step 1): starting a payment attempt with
// `POST /api/orders/:id/payment-attempts`. The requests go through the real application against a real
// Postgres. The races are made deterministic with a lock the test holds on the order row, never a
// sleep: a transaction owns the order, the request is started and `pg_stat_activity` shows it queued
// behind that lock, and only then does the holder change the order and commit.

let ctx: TestApp;
let racers: Kysely<Database>; // a pool of its own for the transaction that holds the order lock
let baseline: Baseline;
let customer: CustomerRow;
let product: ProductRow;

type CreatePaymentInput = Parameters<PaymentProvider['createPayment']>[0];

// The port the application is built with. It records every call, can hold a call at a gate, and can be
// told to fail. A fresh one is installed for each test.
class ScriptedProvider implements PaymentProvider {
  readonly calls: CreatePaymentInput[] = [];
  readonly entered = Promise.withResolvers<void>();
  gate: Promise<void> | undefined;
  failure: Error | undefined;
  private readonly inner = new SimulatedPaymentProvider();

  async createPayment(input: CreatePaymentInput): Promise<{ providerReference: string }> {
    this.calls.push(input);
    this.entered.resolve();
    await this.gate;
    if (this.failure) throw this.failure;
    return this.inner.createPayment(input);
  }
}

let provider = new ScriptedProvider();
const delegating: PaymentProvider = { createPayment: (input) => provider.createPayment(input) };

beforeAll(async () => {
  ctx = await startTestApp({ ports: { payment: delegating } });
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
  customer = await makeCustomer(ctx.db);
  product = await makeProduct(ctx.db, { inStock: 10 });
  provider = new ScriptedProvider();
  ctx.logs.length = 0;
  baseline = await captureBaseline(ctx.db);
});

afterEach(async () => {
  await assertInvariants(ctx.db, baseline);
});

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';

function pendingOrder(o: { expiresInSeconds?: number } = {}): Promise<OrderRow> {
  return makeOrder(ctx.db, { customer, lines: [{ product, quantity: 1 }], ...o });
}

function start(orderId: string): Promise<LightMyRequestResponse> {
  return ctx.app.inject({ method: 'POST', url: `/api/orders/${orderId}/payment-attempts` });
}

function attemptOf(response: LightMyRequestResponse, status: 200 | 201): StartAttemptResponse {
  expect(response.statusCode, response.body).toBe(status);
  return StartAttemptResponse.parse(response.json());
}

function problemOf(response: LightMyRequestResponse, status: number) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers['content-type']).toBe(PROBLEM_JSON);
  return ProblemJson.parse(response.json());
}

async function databaseNow(): Promise<number> {
  const { rows } = await sql<{ ms: string }>`
    select (extract(epoch from clock_timestamp()) * 1000)::bigint::text as ms`.execute(ctx.db);
  return Number(rows[0]?.ms);
}

// What a refused or repeated request must leave alone.
async function footprint() {
  const count = async (table: string): Promise<number> => {
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from ${sql.table(table)}`.execute(ctx.db);
    return rows[0]?.n ?? 0;
  };
  const orders = await ctx.db
    .selectFrom('orders')
    .select(['id', 'payment_status', 'order_status', 'expires_at'])
    .orderBy('id')
    .execute();
  const stock = await ctx.db
    .selectFrom('products')
    .select(['id', 'in_stock'])
    .orderBy('id')
    .execute();
  return {
    attempts: await count('payment_attempts'),
    events: await count('order_events'),
    refunds: await count('refunds'),
    notifications: await count('email_notifications'),
    jobs: await count('pgboss.job'),
    orders,
    stock,
  };
}

async function attemptRows(orderId: string) {
  return ctx.db
    .selectFrom('payment_attempts')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('created_at')
    .execute();
}

async function idleInTransaction(): Promise<number> {
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n
    from pg_stat_activity
    where datname = current_database()
      and state = 'idle in transaction'
      and pid <> pg_backend_pid()`.execute(ctx.db);
  return rows[0]?.n ?? 0;
}

// ---- starting an attempt -------------------------------------------------------------------------

describe('starting an attempt on a payable order', () => {
  it('answers 201 with an initiated attempt for the order amount, in the order currency', async () => {
    const order = await pendingOrder();

    const before = await databaseNow();
    const response = await start(order.id);
    const after = await databaseNow();

    const { attempt, serverNow } = attemptOf(response, 201);
    expect(attempt.status).toBe('initiated');
    expect(attempt.amountMinor).toBe(order.total_minor);
    expect(attempt.currency).toBe(order.currency);
    expect(attempt.failureReason).toBeNull();
    expect(attempt.completedAt).toBeNull();
    expect(attempt.providerReference).toMatch(/^sim_pay_[0-9a-f]{24}$/);
    // The server's own clock, bracketed by two reads of the database's clock.
    expect(Date.parse(serverNow)).toBeGreaterThanOrEqual(before - 1);
    expect(Date.parse(serverNow)).toBeLessThanOrEqual(after + 1);

    const rows = await attemptRows(order.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: attempt.id,
      order_id: order.id,
      provider: 'simulator',
      provider_reference: attempt.providerReference,
      status: 'initiated',
      amount_minor: order.total_minor,
      currency: order.currency,
      failure_reason: null,
      completed_at: null,
    });
  });

  it('writes one payment_attempt_started event by the customer, with ids and amounts only', async () => {
    const order = await pendingOrder();
    const { attempt } = attemptOf(await start(order.id), 201);

    const events = await ctx.db
      .selectFrom('order_events')
      .select(['type', 'actor', 'data'])
      .where('order_id', '=', order.id)
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'payment_attempt_started', actor: 'customer' });
    expect(events[0]?.data).toEqual({ attemptId: attempt.id, amountMinor: order.total_minor });
  });

  it('calls the provider once, with the attempt id as its key, for the order amount and currency', async () => {
    const order = await pendingOrder();
    const { attempt } = attemptOf(await start(order.id), 201);

    expect(provider.calls).toEqual([
      { idempotencyKey: attempt.id, amountMinor: order.total_minor, currency: order.currency },
    ]);
  });

  it('leaves the order itself alone: still pending, same deadline, stock and counters unchanged', async () => {
    const order = await pendingOrder();
    const before = await footprint();

    attemptOf(await start(order.id), 201);

    const after = await footprint();
    expect(after.orders).toEqual(before.orders);
    expect(after.stock).toEqual(before.stock);
    expect(after.jobs).toBe(before.jobs);
    expect(after.notifications).toBe(0);
    expect(after.refunds).toBe(0);
  });

  it('is in euros for a euro customer', async () => {
    const euro = await makeCustomer(ctx.db, { orderCurrency: 'EUR', deliveryCountry: 'IE' });
    const order = await makeOrder(ctx.db, { customer: euro, lines: [{ product, quantity: 2 }] });

    const { attempt } = attemptOf(await start(order.id), 201);
    expect(attempt.currency).toBe('EUR');
    expect(attempt.amountMinor).toBe(order.total_minor);
    expect(provider.calls[0]).toMatchObject({ currency: 'EUR', amountMinor: order.total_minor });
  });

  it('answers a second call with 200, the same attempt, and writes nothing', async () => {
    const order = await pendingOrder();
    const first = attemptOf(await start(order.id), 201);
    const before = await footprint();

    const second = attemptOf(await start(order.id), 200);

    expect(second.attempt).toEqual(first.attempt);
    expect(await footprint()).toEqual(before);
    // The open attempt is found before the provider is asked for anything.
    expect(provider.calls).toHaveLength(1);
  });

  it('answers 200 with an open attempt that already exists, and calls the provider no more', async () => {
    const order = await pendingOrder();
    const open = await makeAttempt(ctx.db, order);
    const before = await footprint();

    const { attempt } = attemptOf(await start(order.id), 200);

    expect(attempt.id).toBe(open.id);
    expect(attempt.providerReference).toBe(open.provider_reference);
    expect(await footprint()).toEqual(before);
    expect(provider.calls).toHaveLength(0);
  });

  it('starts a new attempt after a declined one: the order stays payable', async () => {
    const order = await pendingOrder();
    const declined = await makeAttempt(ctx.db, order, {
      status: 'failed',
      failureReason: 'insufficient_funds',
    });

    const { attempt } = attemptOf(await start(order.id), 201);

    expect(attempt.id).not.toBe(declined.id);
    expect(attempt.status).toBe('initiated');
    const rows = await attemptRows(order.id);
    expect(rows.map((row) => row.status).sort()).toEqual(['failed', 'initiated']);
  });

  it('gives one 201, five 200s and one row for six concurrent first calls', async () => {
    const order = await pendingOrder();

    const responses = await Promise.all(Array.from({ length: 6 }, () => start(order.id)));

    const statuses = responses.map((response) => response.statusCode).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 201]);
    const ids = new Set(
      responses.map((response) => StartAttemptResponse.parse(response.json()).attempt.id),
    );
    expect(ids.size).toBe(1);
    const rows = await attemptRows(order.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe([...ids][0]);
    const events = await ctx.db
      .selectFrom('order_events')
      .select('type')
      .where('order_id', '=', order.id)
      .execute();
    expect(events.map((event) => event.type)).toEqual(['payment_attempt_started']);
  });
});

// ---- the matrix of orders that cannot be paid ------------------------------------------------------

describe('an order that cannot be paid', () => {
  // A consistent order in each non-pending state: the paid family has its succeeded attempt and its
  // confirmation row, a refund pending has its refund, so the invariant checker has nothing to flag.
  async function orderIn(paymentStatus: PaymentStatus): Promise<OrderRow> {
    const order = await makeOrder(ctx.db, {
      customer,
      lines: [{ product, quantity: 1 }],
      paymentStatus,
    });
    if (paymentStatus === 'expired') {
      await makeAttempt(ctx.db, order, { status: 'cancelled' });
    } else if (paymentStatus !== 'pending') {
      const paid = await makeAttempt(ctx.db, order, { status: 'succeeded' });
      await makeNotification(ctx.db, order, { status: 'sent' });
      if (paymentStatus === 'refund_pending') await makeRefund(ctx.db, order, paid);
      if (paymentStatus === 'refunded')
        await makeRefund(ctx.db, order, paid, { status: 'succeeded' });
    }
    // Statuses set directly do not move the counters, so the baseline is taken after them.
    baseline = await captureBaseline(ctx.db);
    return order;
  }

  it.each(['paid', 'expired', 'refund_pending', 'refunded'] as const)(
    'is refused with 409 payment_not_allowed when it is %s, and nothing is written or called',
    async (paymentStatus) => {
      const order = await orderIn(paymentStatus);
      const before = await footprint();

      const problem = problemOf(await start(order.id), 409);

      expect(problem).toMatchObject({ code: 'payment_not_allowed', paymentStatus });
      expect(await footprint()).toEqual(before);
      expect(provider.calls).toHaveLength(0);
    },
  );

  it('is refused when it is still pending but its deadline has passed', async () => {
    const order = await pendingOrder({ expiresInSeconds: -5 });
    const before = await footprint();

    const problem = problemOf(await start(order.id), 409);

    expect(problem).toMatchObject({ code: 'payment_not_allowed', paymentStatus: 'pending' });
    expect(await footprint()).toEqual(before);
    expect(provider.calls).toHaveLength(0);
  });

  it('is refused when its deadline has passed even though it has an open attempt', async () => {
    const order = await pendingOrder({ expiresInSeconds: -5 });
    await makeAttempt(ctx.db, order);
    const before = await footprint();

    problemOf(await start(order.id), 409);

    expect(await footprint()).toEqual(before);
  });

  it('answers 404 order_not_found for an order that does not exist', async () => {
    const before = await footprint();

    const problem = problemOf(await start(randomUUID()), 404);

    expect(problem.code).toBe('order_not_found');
    expect(await footprint()).toEqual(before);
    expect(provider.calls).toHaveLength(0);
  });

  it('answers 400 validation_error for an id that is not a UUID', async () => {
    const problem = problemOf(await start('not-a-uuid'), 400);

    expect(problem.code).toBe('validation_error');
    expect(provider.calls).toHaveLength(0);
  });
});

// ---- the port rule ---------------------------------------------------------------------------------

describe('the call to the payment provider', () => {
  it('is made with no transaction open and nothing written yet, and the attempt is created after it', async () => {
    const order = await pendingOrder();
    const gate = Promise.withResolvers<void>();
    provider.gate = gate.promise;

    const request = start(order.id);
    await provider.entered.promise; // the request is now inside the provider call

    // While the call is in flight: no connection sits in a transaction, and no attempt exists.
    expect(await idleInTransaction()).toBe(0);
    expect(await attemptRows(order.id)).toHaveLength(0);

    gate.resolve();
    const { attempt } = attemptOf(await request, 201);
    expect(await attemptRows(order.id)).toHaveLength(1);
    expect(attempt.status).toBe('initiated');
  });

  it('does not hold the order lock while it is in flight', async () => {
    const order = await pendingOrder();
    const gate = Promise.withResolvers<void>();
    provider.gate = gate.promise;

    const request = start(order.id);
    await provider.entered.promise;

    // Another transaction can lock the order at once: nothing of the request holds it.
    await racers.transaction().execute(async (trx) => {
      await sql`set local lock_timeout = '1s'`.execute(trx);
      const locked = await trx
        .selectFrom('orders')
        .select('id')
        .where('id', '=', order.id)
        .forUpdate()
        .executeTakeFirst();
      expect(locked?.id).toBe(order.id);
    });

    gate.resolve();
    attemptOf(await request, 201);
  });

  it('answers 503 with retry-after when the provider is unavailable, writing no attempt', async () => {
    const order = await pendingOrder();
    provider.failure = new ProviderUnavailable('the provider did not answer');
    const before = await footprint();

    const response = await start(order.id);

    const problem = problemOf(response, 503);
    expect(problem.code).toBe('service_unavailable');
    expect(response.headers['retry-after']).toBe('5');
    expect(await footprint()).toEqual(before);
    expect(JSON.stringify(response.json())).not.toContain('did not answer');

    // The order is still payable: the same request succeeds once the provider is back.
    provider = new ScriptedProvider();
    attemptOf(await start(order.id), 201);
  });

  it('answers 500 for any other provider failure, writing no attempt and showing nothing of it', async () => {
    const order = await pendingOrder();
    provider.failure = new Error('secret provider detail');
    const before = await footprint();

    const response = await start(order.id);

    const problem = problemOf(response, 500);
    expect(problem.code).toBe('internal_error');
    expect(response.body).not.toContain('secret provider detail');
    expect(await footprint()).toEqual(before);
  });
});

// ---- between the check and the insert ----------------------------------------------------------

describe('an order that changes while the request waits for its lock', () => {
  // A transaction takes the order lock; the request is started and, once it has passed its first
  // check and queued behind that lock (shown by `pg_stat_activity`), the holder changes the order and
  // commits. The request then reads the order and the clock after it holds the lock.
  async function withOrderLocked(
    order: OrderRow,
    change: (trx: Transaction<Database>) => Promise<void>,
  ): Promise<LightMyRequestResponse> {
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = racers.transaction().execute(async (trx) => {
      await trx.selectFrom('orders').select('id').where('id', '=', order.id).forUpdate().execute();
      locked.resolve();
      await release.promise;
      await change(trx);
    });
    holder.catch((error: unknown) => locked.reject(error));
    await locked.promise;

    const request = start(order.id);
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

  it('refuses an order whose deadline passes while it waits: 409, and no attempt', async () => {
    const order = await pendingOrder();

    // The deadline moves to the database's clock at the moment of the change, which is after the
    // request began its own transaction, so only a clock read after the lock can see it has passed.
    const response = await withOrderLocked(order, async (trx) => {
      await sql`update orders set expires_at = clock_timestamp() where id = ${order.id}`.execute(
        trx,
      );
    });

    const problem = problemOf(response, 409);
    expect(problem).toMatchObject({ code: 'payment_not_allowed', paymentStatus: 'pending' });
    expect(await attemptRows(order.id)).toHaveLength(0);
    const events = await ctx.db
      .selectFrom('order_events')
      .select('type')
      .where('order_id', '=', order.id)
      .execute();
    expect(events).toEqual([]);
  });

  it('refuses an order that expires while it waits: 409 with the new status, and no attempt', async () => {
    const order = await pendingOrder();

    const response = await withOrderLocked(order, async (trx) => {
      // What the expiry does, by hand: the status pair, the units back, the abandoned counter.
      await trx
        .updateTable('orders')
        .set({
          payment_status: 'expired',
          order_status: 'cancelled',
          expired_at: sql<string>`now()`,
        })
        .where('id', '=', order.id)
        .execute();
      await trx
        .updateTable('products')
        .set({ in_stock: sql<number>`in_stock + 1` })
        .where('id', '=', product.id)
        .execute();
      await trx
        .updateTable('customers')
        .set({ abandoned_orders_count: sql<number>`abandoned_orders_count + 1` })
        .where('id', '=', customer.id)
        .execute();
    });

    const problem = problemOf(response, 409);
    expect(problem).toMatchObject({ code: 'payment_not_allowed', paymentStatus: 'expired' });
    expect(await attemptRows(order.id)).toHaveLength(0);
  });

  it('returns the open attempt that appeared while it waited: 200, and no second attempt', async () => {
    const order = await pendingOrder();
    let appeared: string | undefined;

    const response = await withOrderLocked(order, async (trx) => {
      appeared = (await makeAttempt(trx, order)).id;
    });

    const { attempt } = attemptOf(response, 200);
    expect(attempt.id).toBe(appeared);
    expect(await attemptRows(order.id)).toHaveLength(1);
    const events = await ctx.db
      .selectFrom('order_events')
      .select('type')
      .where('order_id', '=', order.id)
      .execute();
    expect(events).toEqual([]);
  });

  it('starts the attempt when nothing changed while it waited: 201', async () => {
    const order = await pendingOrder();

    const response = await withOrderLocked(order, async () => {});

    attemptOf(response, 201);
    expect(await attemptRows(order.id)).toHaveLength(1);
  });
});
