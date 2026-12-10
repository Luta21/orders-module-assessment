import { randomUUID } from 'node:crypto';
import {
  OrderDetailDto,
  ProblemJson,
  QUEUES,
  type AttemptStatus,
  type EventType,
  type PaymentStatus,
} from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import { buildApp } from '../../src/http/app.ts';
import type { CustomerRow, Database, OrderRow, ProductRow } from '../../src/db/types.ts';
import { lockOrder } from '../../src/modules/orders/lock.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss, jobsOf, testBoss } from '../support/boss.ts';
import { closeTestDb, resetDb } from '../support/db.ts';
import { testConfig } from '../support/env.ts';
import {
  makeAttempt,
  makeCustomer,
  makeNotification,
  makeOrder,
  makeProduct,
  makeRefund,
  type AttemptRow,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { waitForLockWait } from '../support/locks.ts';
import { failingBoss, holdTransaction, startAppWithBoss } from '../support/webhook.ts';

// I15, the request half (design section 8, "Refund", and section 7, "Refund requested"):
// `POST /api/orders/:id/refund`. One transaction locks the order, claims the idempotency key, moves a
// paid order to `refund_pending`, inserts the refund for the order's total, queues `refund.process`
// and writes the event. No worker runs in this file, so the job stays queued; what the worker does
// with it is in `refundProcess.test.ts`. The races are made deterministic with a lock the test holds
// on the order row, never a sleep: `pg_stat_activity` shows each request queued behind the holder
// before the next one starts and before the holder lets go.

let ctx: TestApp;
let racers: Kysely<Database>; // a pool of its own for the transaction that holds the order lock
let baseline: Baseline | undefined;
let customer: CustomerRow;
let product: ProductRow;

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
  customer = await makeCustomer(ctx.db);
  product = await makeProduct(ctx.db, { inStock: 10 });
  baseline = undefined;
  ctx.logs.length = 0;
});

// The baseline is taken once the factory rows exist (see invariants.ts), by `paidOrder`.
afterEach(async () => {
  if (baseline) await assertInvariants(ctx.db, baseline);
});

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';

// ---- the rows ----------------------------------------------------------------------------------------

type Story = { order: OrderRow; attempt: AttemptRow };

// A paid order with what the payment transaction leaves behind: the succeeded attempt (after any
// earlier attempts that did not succeed) and the confirmation notification. `attemptAmountMinor`
// makes the attempt's amount differ from the order's total, which the database allows and the real
// flow never does, so a test can tell which of the two a refund was taken from.
async function paidOrder(
  o: {
    quantity?: number;
    expiresInSeconds?: number;
    attemptAmountMinor?: number;
    earlierAttempts?: AttemptStatus[];
    forCustomer?: CustomerRow;
    forProduct?: ProductRow;
  } = {},
): Promise<Story> {
  const buyer = o.forCustomer ?? customer;
  const order = await makeOrder(ctx.db, {
    customer: buyer,
    lines: [{ product: o.forProduct ?? product, quantity: o.quantity ?? 1 }],
    paymentStatus: 'paid',
    expiresInSeconds: o.expiresInSeconds,
  });
  for (const status of o.earlierAttempts ?? []) await makeAttempt(ctx.db, order, { status });
  const attempt = await makeAttempt(ctx.db, order, {
    status: 'succeeded',
    amountMinor: o.attemptAmountMinor,
  });
  await makeNotification(ctx.db, order, { status: 'sent' });
  baseline = await captureBaseline(ctx.db);
  return { order, attempt };
}

// An order that is in the state a refund cannot be requested from, with the rows that state has.
async function orderIn(state: Exclude<PaymentStatus, 'paid'>): Promise<Story> {
  const order = await makeOrder(ctx.db, {
    customer,
    lines: [{ product, quantity: 1 }],
    paymentStatus: state,
  });
  const settled = state === 'refund_pending' || state === 'refunded';
  const attempt = await makeAttempt(ctx.db, order, {
    // An open attempt cannot sit on an order that is not pending (the open-attempt identity).
    status: settled ? 'succeeded' : state === 'expired' ? 'cancelled' : 'initiated',
  });
  if (settled) {
    await makeNotification(ctx.db, order, { status: 'sent' });
    await makeRefund(ctx.db, order, attempt, {
      status: state === 'refunded' ? 'succeeded' : 'requested',
    });
  }
  baseline = await captureBaseline(ctx.db);
  return { order, attempt };
}

// ---- the requests ------------------------------------------------------------------------------------

// `key` is the Idempotency-Key header: a fresh UUID by default, none at all for `null`.
function refund(
  orderId: string,
  key: string | null = randomUUID(),
  app: TestApp['app'] = ctx.app,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/refund`,
    headers: key === null ? {} : { 'idempotency-key': key },
  });
}

function accepted(response: LightMyRequestResponse): OrderDetailDto {
  expect(response.statusCode, response.body).toBe(202);
  return OrderDetailDto.parse(response.json());
}

function problemOf(response: LightMyRequestResponse, status: number) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers['content-type']).toBe(PROBLEM_JSON);
  return ProblemJson.parse(response.json());
}

// ---- what a request leaves behind --------------------------------------------------------------------

const count = async (table: string): Promise<number> => {
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from ${sql.table(table)}`.execute(ctx.db);
  return rows[0]?.n ?? 0;
};

// Everything a refused or repeated request must leave alone.
async function footprint() {
  const orders = await ctx.db
    .selectFrom('orders')
    .select(['id', 'payment_status', 'order_status', 'refunded_at'])
    .orderBy('id')
    .execute();
  const stock = await ctx.db
    .selectFrom('products')
    .select(['id', 'in_stock'])
    .orderBy('id')
    .execute();
  const customers = await ctx.db
    .selectFrom('customers')
    .select(['id', 'completed_orders_count', 'abandoned_orders_count'])
    .orderBy('id')
    .execute();
  return {
    refunds: await count('refunds'),
    events: await count('order_events'),
    keys: await count('idempotency_keys'),
    notifications: await count('email_notifications'),
    attempts: await count('payment_attempts'),
    jobs: await count('pgboss.job'),
    orders,
    stock,
    customers,
  };
}

const refundRows = (orderId: string) =>
  ctx.db.selectFrom('refunds').selectAll().where('order_id', '=', orderId).execute();

const eventsOf = (orderId: string, type?: EventType) => {
  const query = ctx.db
    .selectFrom('order_events')
    .select(['type', 'actor', 'data'])
    .where('order_id', '=', orderId);
  return (type === undefined ? query : query.where('type', '=', type)).orderBy('id').execute();
};

const statusesOf = (orderId: string) =>
  ctx.db
    .selectFrom('orders')
    .select(['payment_status', 'order_status', 'refunded_at'])
    .where('id', '=', orderId)
    .executeTakeFirstOrThrow();

// ---- the happy path ----------------------------------------------------------------------------------

describe('POST /api/orders/:id/refund, a paid order', () => {
  it('moves it to refund_pending, writes one requested refund, one job and one event, and answers 202 with the order', async () => {
    const { order, attempt } = await paidOrder({ quantity: 2 });

    const response = await refund(order.id);
    const body = accepted(response);

    expect(body.id).toBe(order.id);
    expect(body.paymentStatus).toBe('refund_pending');
    expect(body.orderStatus).toBe('confirmed');
    expect(body.availableActions).toEqual([]);
    expect(body.refunds).toHaveLength(1);
    expect(body.refunds[0]).toMatchObject({
      kind: 'order',
      status: 'requested',
      amountMinor: order.total_minor,
      currency: order.currency,
      attemptId: attempt.id,
      failureReason: null,
      unresolvedAt: null,
      completedAt: null,
    });

    // The rows agree with the answer.
    const rows = await refundRows(order.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: body.refunds[0]?.id,
      kind: 'order',
      status: 'requested',
      attempt_id: attempt.id,
      amount_minor: order.total_minor,
      currency: order.currency,
      provider_reference: null,
      failure_reason: null,
      unresolved_at: null,
      completed_at: null,
    });
    expect(await statusesOf(order.id)).toMatchObject({
      payment_status: 'refund_pending',
      order_status: 'confirmed',
      refunded_at: null,
    });
  });

  it('queues exactly one refund.process job whose data is the refund id and nothing else', async () => {
    const { order } = await paidOrder();
    const body = accepted(await refund(order.id));
    const refundId = body.refunds[0]?.id;

    const jobs = await jobsOf(ctx.db, QUEUES.refund);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toEqual({ refundId });
    // Nothing else leaves the system: no email job and no job of any other queue.
    expect(await jobsOf(ctx.db, QUEUES.email)).toHaveLength(0);
    expect(await count('pgboss.job')).toBe(1);
  });

  it('writes one refund_requested event by the customer, with the refund id and the amount only', async () => {
    const { order } = await paidOrder({ quantity: 3 });
    const body = accepted(await refund(order.id));

    const events = await eventsOf(order.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('refund_requested');
    expect(events[0]?.actor).toBe('customer');
    expect(events[0]?.data).toEqual({
      refundId: body.refunds[0]?.id,
      amountMinor: order.total_minor,
      currency: order.currency,
    });
    // The same trail is in the answer.
    expect(body.events.map((event) => event.type)).toEqual(['refund_requested']);
    expect(JSON.stringify(events)).not.toContain(customer.email);
  });

  it('refunds the order total, whatever the attempt was for, in the order currency', async () => {
    const small = await paidOrder({ quantity: 1, attemptAmountMinor: 777 });
    const large = await paidOrder({ quantity: 4, attemptAmountMinor: 999_999 });
    expect(small.order.total_minor).not.toBe(large.order.total_minor);

    const smallBody = accepted(await refund(small.order.id));
    const largeBody = accepted(await refund(large.order.id));

    expect(smallBody.refunds[0]?.amountMinor).toBe(small.order.total_minor);
    expect(largeBody.refunds[0]?.amountMinor).toBe(large.order.total_minor);
    expect(smallBody.refunds[0]?.attemptId).toBe(small.attempt.id);
    expect(largeBody.refunds[0]?.attemptId).toBe(large.attempt.id);
  });

  it('takes the currency from the order, not from a default', async () => {
    const euro = await makeCustomer(ctx.db, { deliveryCountry: 'IE', orderCurrency: 'EUR' });
    const { order } = await paidOrder({ forCustomer: euro });
    expect(order.currency).toBe('EUR');

    const body = accepted(await refund(order.id));
    expect(body.refunds[0]?.currency).toBe('EUR');
    expect((await refundRows(order.id))[0]?.currency).toBe('EUR');
  });

  it('names the succeeded attempt, not an earlier failed or cancelled one', async () => {
    const { order, attempt } = await paidOrder({ earlierAttempts: ['failed', 'cancelled'] });
    const body = accepted(await refund(order.id));
    expect(body.refunds[0]?.attemptId).toBe(attempt.id);
    expect((await refundRows(order.id))[0]?.attempt_id).toBe(attempt.id);
  });

  it('leaves stock, the customer counters, the notification and the attempts alone (C2, C9, C11)', async () => {
    const { order } = await paidOrder({ quantity: 3 });
    const before = await footprint();

    accepted(await refund(order.id));
    const after = await footprint();

    // Restocking happens when the refund succeeds, not when it is asked for; a refund never
    // decrements a counter; no refund email exists.
    expect(after.stock).toEqual(before.stock);
    expect(after.customers).toEqual(before.customers);
    expect(after.notifications).toBe(before.notifications);
    expect(after.attempts).toBe(before.attempts);
    expect(after.refunds).toBe(before.refunds + 1);
    expect(after.events).toBe(before.events + 1);
    expect(after.keys).toBe(before.keys + 1);
    expect(after.jobs).toBe(before.jobs + 1);
  });

  it('refunds a paid order whose deadline has passed: the deadline means nothing once it is paid', async () => {
    const { order } = await paidOrder({ expiresInSeconds: -3600 });
    const body = accepted(await refund(order.id));
    expect(body.paymentStatus).toBe('refund_pending');
    expect(body.refunds).toHaveLength(1);
  });

  it('writes no address to the log', async () => {
    const { order } = await paidOrder();
    accepted(await refund(order.id));
    expect(ctx.logs.length).toBeGreaterThan(0);
    expect(ctx.logs.join('\n')).not.toContain(customer.email);
  });
});

// ---- connections -------------------------------------------------------------------------------------

// A request holds one connection for its whole transaction. If it reached for a second one from the
// pool while it still held the first (a read or a write through `db` instead of `trx`), then enough
// requests at once would each wait for a connection that only another of them can free: the pool
// starves and every request hangs. A pool of one makes that mistake certain on the first request, and
// a short connection timeout turns the wait into a failed request (a 500) instead of a hang.
describe('POST /api/orders/:id/refund, connections', () => {
  it('needs one database connection per request, for the request and for its replay', async () => {
    const { order } = await paidOrder();
    const url = inject('databaseUrl');
    const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 1500 });
    pool.on('error', () => {});
    const single = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
    const solo = buildApp({
      config: testConfig(url, { LOG_LEVEL: 'info' }),
      db: single,
      boss: await testBoss(),
      ports: { payment: new SimulatedPaymentProvider() },
      readiness: async () => {},
      lifecycle: { draining: false },
      logStream: { write: () => {} },
    });
    await solo.ready();
    const key = randomUUID();
    try {
      const first = await refund(order.id, key, solo);
      expect(first.statusCode, first.body).toBe(202);
      const replay = await refund(order.id, key, solo);
      expect(replay.statusCode, replay.body).toBe(202);
      expect(OrderDetailDto.parse(replay.json()).refunds).toHaveLength(1);
    } finally {
      await solo.close();
      await single.destroy();
    }
  });
});

// ---- only from paid ----------------------------------------------------------------------------------

describe('POST /api/orders/:id/refund, a request that is not allowed', () => {
  it.each(['pending', 'expired', 'refund_pending', 'refunded'] as const)(
    'answers 409 refund_not_allowed for a %s order and leaves nothing behind',
    async (state) => {
      const { order } = await orderIn(state);
      const before = await footprint();

      const problem = problemOf(await refund(order.id), 409);

      // The problem names the status the order is in, so the page can refetch and show it.
      expect(problem).toMatchObject({ code: 'refund_not_allowed', paymentStatus: state });
      expect(await footprint()).toEqual(before);
    },
  );

  it('rolls the key back with the request, so the same key works once the state allows it', async () => {
    // A refund is under way for this order: a second request is refused.
    const { order, attempt } = await orderIn('refund_pending');
    const key = randomUUID();
    const first = problemOf(await refund(order.id, key), 409);
    expect(first.code).toBe('refund_not_allowed');
    expect(await count('idempotency_keys')).toBe(0);

    // The provider declines: the refund failed and the order is payable again.
    await ctx.db
      .updateTable('refunds')
      .set({
        status: 'failed',
        failure_reason: 'declined_by_simulator',
        completed_at: sql<string>`now()`,
      })
      .where('order_id', '=', order.id)
      .execute();
    await ctx.db
      .updateTable('orders')
      .set({ payment_status: 'paid', order_status: 'confirmed' })
      .where('id', '=', order.id)
      .execute();

    // The very same key is now a first request and succeeds, with a new refund.
    const body = accepted(await refund(order.id, key));
    expect(body.paymentStatus).toBe('refund_pending');
    const rows = await refundRows(order.id);
    expect(rows.map((row) => row.status).sort()).toEqual(['failed', 'requested']);
    expect(rows.every((row) => row.attempt_id === attempt.id)).toBe(true);
    expect(await count('idempotency_keys')).toBe(1);
  });

  it('answers 404 order_not_found for an order that does not exist, and writes nothing', async () => {
    await paidOrder();
    const before = await footprint();
    const problem = problemOf(await refund(randomUUID()), 404);
    expect(problem.code).toBe('order_not_found');
    expect(await footprint()).toEqual(before);
  });

  it('answers 400 validation_error for an id that is not a UUID, and does not echo it', async () => {
    const response = await refund('abc');
    const problem = problemOf(response, 400);
    expect(problem.code).toBe('validation_error');
    expect(response.body).not.toContain('abc');
    expect(await count('idempotency_keys')).toBe(0);
  });

  it('checks the id before the key: a bad id with no key is the id error', async () => {
    const problem = problemOf(await refund('abc', null), 400);
    expect(problem.code).toBe('validation_error');
  });

  it('answers 400 idempotency_key_required when there is no key, and writes nothing', async () => {
    const { order } = await paidOrder();
    const before = await footprint();
    const problem = problemOf(await refund(order.id, null), 400);
    expect(problem.code).toBe('idempotency_key_required');
    expect(await footprint()).toEqual(before);
    expect((await statusesOf(order.id)).payment_status).toBe('paid');
  });

  it('answers 400 validation_error for a key that is not a UUID, naming the header and never its value', async () => {
    const { order } = await paidOrder();
    const before = await footprint();
    const response = await refund(order.id, 'not-a-uuid-at-all');
    const problem = problemOf(response, 400);
    expect(problem.code).toBe('validation_error');
    expect(response.body).toContain('headers.idempotency-key');
    expect(response.body).not.toContain('not-a-uuid-at-all');
    expect(await footprint()).toEqual(before);
  });
});

// ---- idempotency -------------------------------------------------------------------------------------

describe('POST /api/orders/:id/refund, the Idempotency-Key', () => {
  it('answers a repeat of the same key with 202 and the same refund, and writes nothing a second time', async () => {
    const { order } = await paidOrder();
    const key = randomUUID();

    const first = accepted(await refund(order.id, key));
    const afterFirst = await footprint();
    const second = accepted(await refund(order.id, key));

    expect(second.refunds).toHaveLength(1);
    expect(second.refunds[0]?.id).toBe(first.refunds[0]?.id);
    expect(second.paymentStatus).toBe('refund_pending');
    expect(await footprint()).toEqual(afterFirst);
    expect(await refundRows(order.id)).toHaveLength(1);
    expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(1);
    expect(await eventsOf(order.id, 'refund_requested')).toHaveLength(1);
  });

  it('treats one key written in two cases as one key', async () => {
    const { order } = await paidOrder();
    const key = randomUUID();
    const first = accepted(await refund(order.id, key));
    const second = accepted(await refund(order.id, key.toUpperCase()));
    expect(second.refunds[0]?.id).toBe(first.refunds[0]?.id);
    expect(await count('idempotency_keys')).toBe(1);
  });

  it('answers a repeat after the refund has succeeded with 202 and the order as it is now', async () => {
    const { order } = await paidOrder();
    const key = randomUUID();
    const first = accepted(await refund(order.id, key));

    // What the worker does when the provider succeeds: refund succeeded, order refunded, stock back.
    await ctx.db
      .updateTable('refunds')
      .set({
        status: 'succeeded',
        provider_reference: 'sim_ref_000000000000000000000000',
        completed_at: sql<string>`now()`,
      })
      .where('order_id', '=', order.id)
      .execute();
    await ctx.db
      .updateTable('orders')
      .set({
        payment_status: 'refunded',
        order_status: 'refunded',
        refunded_at: sql<string>`now()`,
      })
      .where('id', '=', order.id)
      .execute();
    await ctx.db
      .updateTable('products')
      .set({ in_stock: sql<number>`in_stock + 1` })
      .where('id', '=', product.id)
      .execute();

    const replay = accepted(await refund(order.id, key));
    expect(replay.paymentStatus).toBe('refunded');
    expect(replay.orderStatus).toBe('refunded');
    expect(replay.refunds).toHaveLength(1);
    expect(replay.refunds[0]).toMatchObject({ id: first.refunds[0]?.id, status: 'succeeded' });
    expect(await refundRows(order.id)).toHaveLength(1);
  });

  it('keeps a key per order: the same key for another order is a request of its own', async () => {
    const a = await paidOrder();
    const b = await paidOrder();
    const key = randomUUID();

    const first = accepted(await refund(a.order.id, key));
    const second = accepted(await refund(b.order.id, key));

    expect(first.id).toBe(a.order.id);
    expect(second.id).toBe(b.order.id);
    expect(first.refunds[0]?.id).not.toBe(second.refunds[0]?.id);
    expect(await count('refunds')).toBe(2);
    expect(await count('idempotency_keys')).toBe(2);
  });

  it('stores the key against its order', async () => {
    const { order } = await paidOrder();
    const key = randomUUID();
    accepted(await refund(order.id, key));
    const rows = await ctx.db.selectFrom('idempotency_keys').selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      scope: `order.refund:${order.id}`,
      key,
      order_id: order.id,
    });
  });
});

// ---- two at once -------------------------------------------------------------------------------------

// Holds the order lock, starts the requests one at a time (each is seen queued behind the holder
// before the next starts, so the queue order is the order given), and lets the holder go. The holder
// is ended in every case, so a failed assertion cannot leave the lock held for the next test.
async function behindOrderLock(
  orderId: string,
  requests: Array<() => Promise<LightMyRequestResponse>>,
): Promise<LightMyRequestResponse[]> {
  const held = await holdTransaction(racers, async (trx) => {
    await lockOrder(trx, orderId);
  });
  const pending: Array<Promise<LightMyRequestResponse>> = [];
  try {
    for (const [index, send] of requests.entries()) {
      pending.push(send());
      await waitForLockWait(racers, { minWaiters: index + 1 });
    }
  } finally {
    await held.release('rollback');
  }
  return Promise.all(pending);
}

describe('POST /api/orders/:id/refund, two requests at once', () => {
  const KEY_A = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
  const KEY_B = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';

  it.each([
    ['A then B', [KEY_A, KEY_B]],
    ['B then A', [KEY_B, KEY_A]],
  ] as const)(
    'with two different keys queued %s, gives 202 to the first in the queue and 409 to the other',
    async (_label, queue) => {
      const { order } = await paidOrder();

      const responses = await behindOrderLock(
        order.id,
        queue.map((key) => () => refund(order.id, key)),
      );

      expect(responses.map((response) => response.statusCode)).toEqual([202, 409]);
      const [, loser] = responses;
      expect(problemOf(loser as LightMyRequestResponse, 409)).toMatchObject({
        code: 'refund_not_allowed',
        paymentStatus: 'refund_pending',
      });
      expect(await refundRows(order.id)).toHaveLength(1);
      expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(1);
      expect(await eventsOf(order.id, 'refund_requested')).toHaveLength(1);
      // The loser's key was rolled back with its request; only the winner's is stored.
      const stored = await ctx.db.selectFrom('idempotency_keys').select('key').execute();
      expect(stored.map((row) => row.key)).toEqual([queue[0]]);
    },
  );

  it('with the same key, gives both 202 and the same refund', async () => {
    const { order } = await paidOrder();
    const key = randomUUID();
    const responses = await behindOrderLock(order.id, [
      () => refund(order.id, key),
      () => refund(order.id, key),
    ]);
    const bodies = responses.map(accepted);
    expect(bodies[1]?.refunds[0]?.id).toBe(bodies[0]?.refunds[0]?.id);
    expect(await refundRows(order.id)).toHaveLength(1);
    expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(1);
  });

  it('with ten identical requests, gives ten 202s and one refund, one job and one event', async () => {
    const { order } = await paidOrder();
    const key = randomUUID();

    const responses = await Promise.all(Array.from({ length: 10 }, () => refund(order.id, key)));

    const bodies = responses.map(accepted);
    expect(new Set(bodies.map((body) => body.refunds[0]?.id)).size).toBe(1);
    expect(await refundRows(order.id)).toHaveLength(1);
    expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(1);
    expect(await eventsOf(order.id, 'refund_requested')).toHaveLength(1);
    expect(await count('idempotency_keys')).toBe(1);
  });

  it('with ten different keys, gives exactly one 202 and nine 409s', async () => {
    const { order } = await paidOrder();

    const responses = await Promise.all(Array.from({ length: 10 }, () => refund(order.id)));

    const codes = responses.map((response) => response.statusCode).sort();
    expect(codes).toEqual([202, 409, 409, 409, 409, 409, 409, 409, 409, 409]);
    expect(await refundRows(order.id)).toHaveLength(1);
    expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(1);
    expect(await count('idempotency_keys')).toBe(1);
  });

  // The index that holds the rule when the service is not the one writing.
  it.each([
    ['a refund that is requested', 'requested'],
    ['a refund that succeeded', 'succeeded'],
  ] as const)(
    'refuses a second order refund next to %s, even from an insert that bypasses the service',
    async (_label, status) => {
      const { order, attempt } = await paidOrder();
      await makeRefund(ctx.db, order, attempt, { status });
      await expect(makeRefund(ctx.db, order, attempt)).rejects.toMatchObject({ code: '23505' });
      expect(await refundRows(order.id)).toHaveLength(1);
    },
  );

  it('lets a second order refund in next to one that failed', async () => {
    const { order, attempt } = await paidOrder();
    await makeRefund(ctx.db, order, attempt, {
      status: 'failed',
      failureReason: 'declined_by_simulator',
    });
    await expect(makeRefund(ctx.db, order, attempt)).resolves.toMatchObject({
      status: 'requested',
    });
  });
});

// ---- atomicity ---------------------------------------------------------------------------------------

describe('POST /api/orders/:id/refund, atomicity', () => {
  it.each(['null', 'throw'] as const)(
    'leaves nothing behind when the job producer %s, and the same key works afterwards',
    async (mode) => {
      const { order } = await paidOrder();
      const before = await footprint();
      const key = randomUUID();

      const broken = await startAppWithBoss(await failingBoss(QUEUES.refund, mode));
      try {
        const response = await refund(order.id, key, broken.app);
        expect(problemOf(response, 500).code).toBe('internal_error');
      } finally {
        await broken.stop();
      }

      // The order is paid, and there is no refund, event, key or job.
      expect(await footprint()).toEqual(before);
      expect((await statusesOf(order.id)).payment_status).toBe('paid');

      // A healthy producer and the same key: a first request.
      const body = accepted(await refund(order.id, key));
      expect(body.paymentStatus).toBe('refund_pending');
      expect(await refundRows(order.id)).toHaveLength(1);
    },
  );

  it('rolls everything back, the job included, when the last write fails', async () => {
    const { order } = await paidOrder();
    const before = await footprint();
    const key = randomUUID();

    // The event is the last write of the request: refuse it, and the order change, the refund, the
    // job (a row of the pg-boss schema, written in the same transaction) and the key must all go.
    await sql`
      create function refuse_refund_event() returns trigger language plpgsql as $$
      begin
        raise exception 'the refund event was refused';
      end $$`.execute(ctx.db);
    await sql`
      create trigger refuse_refund_event before insert on order_events
      for each row when (new.type = 'refund_requested')
      execute function refuse_refund_event()`.execute(ctx.db);
    try {
      expect(problemOf(await refund(order.id, key), 500).code).toBe('internal_error');
      expect(await footprint()).toEqual(before);
      expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(0);
    } finally {
      await sql`drop trigger if exists refuse_refund_event on order_events`.execute(ctx.db);
      await sql`drop function if exists refuse_refund_event()`.execute(ctx.db);
    }

    // With the trigger gone the same key is a first request.
    accepted(await refund(order.id, key));
    expect(await refundRows(order.id)).toHaveLength(1);
  });
});
