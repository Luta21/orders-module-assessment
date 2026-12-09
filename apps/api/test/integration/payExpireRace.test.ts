import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ProblemJson,
  QUEUES,
  SimulatorDecisionResponse,
  StartAttemptResponse,
  type AttemptDto,
} from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import type { PgBoss } from 'pg-boss';
import { sql, type Kysely } from 'kysely';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { CustomerRow, Database, OrderRow, ProductRow } from '../../src/db/types.ts';
import { AppError } from '../../src/http/errors.ts';
import { sweepExpired } from '../../src/jobs/handlers/sweep.ts';
import { expireOrder } from '../../src/modules/orders/expire.ts';
import { lockOrder } from '../../src/modules/orders/lock.ts';
import { createOrder } from '../../src/modules/orders/orders.service.ts';
import type { DeliveryData } from '../../src/modules/simulator/decisions.ts';
import { deliverWebhook } from '../../src/modules/simulator/delivery.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss, jobsOf, testBoss } from '../support/boss.ts';
import { closeTestDb, resetDb } from '../support/db.ts';
import { testConfig } from '../support/env.ts';
import { makeCustomer, makeOrder, makeProduct } from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { waitForLockWait } from '../support/locks.ts';
import { fetchInto, holdTransaction, postWebhook, signedEvent } from '../support/webhook.ts';

// I8, I25 and the create-versus-expire overlap of I3 (design section 7, "Payment outcome procedure" and
// "Expire", and section 13): the three ways to touch an unpaid order, which are paying it, starting an
// attempt on it and expiring it, all take the order lock first and read the database clock in a later
// statement, so they agree on one answer under every ordering.
//
// The technique is that of the webhook tests. A holder transaction takes the order lock. The first
// contender is started and the test waits on `pg_stat_activity` until it is queued behind the holder,
// then the second one, then the holder commits. Postgres hands a row lock to its waiters in arrival
// order, so the first contender runs first; every case runs with both queue orders. A race that must
// cross the deadline has the holder move `expires_at` to a second ahead of the database clock before
// the contenders start (they read the order unlocked and find it in time), and the test waits on the
// database's own clock until the deadline has passed before it lets the holder go. Nothing sleeps for a
// fixed time and no test compares the database clock with the host clock.
//
// After every case the invariant checker of design section 13 runs.

let ctx: TestApp;
let racers: Kysely<Database>; // a pool of its own for the transactions a test holds open
let boss: PgBoss;
let baseline: Baseline;
let customer: CustomerRow; // owns the orders that expire
let buyer: CustomerRow; // creates the orders that compete for the stock
let buyer2: CustomerRow;
let product: ProductRow;

const config = testConfig(inject('databaseUrl'), { SIMULATOR_ENABLED: 'true' });

beforeAll(async () => {
  ctx = await startTestApp({ configOverrides: { SIMULATOR_ENABLED: 'true' } });
  racers = createDb(inject('databaseUrl'), { max: 4 });
  boss = await testBoss();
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
  customer = await makeCustomer(ctx.db, { email: 'owner@example.com' });
  buyer = await makeCustomer(ctx.db, { email: 'buyer@example.com' });
  buyer2 = await makeCustomer(ctx.db, { email: 'buyer2@example.com' });
  product = await makeProduct(ctx.db, { inStock: 10 });
  ctx.logs.length = 0;
  baseline = await captureBaseline(ctx.db);
});

afterEach(async () => {
  await assertInvariants(ctx.db, baseline);
});

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';

// ---- helpers: rows, requests ---------------------------------------------------------------------------------------

const orderOf = (id: string) =>
  ctx.db.selectFrom('orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const attemptsOf = (orderId: string) =>
  ctx.db
    .selectFrom('payment_attempts')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
const eventsOf = (orderId: string) =>
  ctx.db
    .selectFrom('order_events')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('id')
    .execute();
const eventTypesOf = async (orderId: string) => (await eventsOf(orderId)).map((row) => row.type);
const notificationsOf = (orderId: string) =>
  ctx.db.selectFrom('email_notifications').selectAll().where('order_id', '=', orderId).execute();
const refundsOf = (orderId: string) =>
  ctx.db.selectFrom('refunds').selectAll().where('order_id', '=', orderId).execute();
const customerOf = (id: string = customer.id) =>
  ctx.db.selectFrom('customers').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const stockOf = async (id: string = product.id) =>
  (
    await ctx.db
      .selectFrom('products')
      .select('in_stock')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).in_stock;

const backdate = (orderId: string) =>
  sql`update orders set expires_at = clock_timestamp() - interval '1 second' where id = ${orderId}`.execute(
    ctx.db,
  );

async function startPayment(order: OrderRow): Promise<AttemptDto> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/payment-attempts`,
  });
  expect(response.statusCode, response.body).toBe(201);
  return StartAttemptResponse.parse(response.json()).attempt;
}

const startAttemptRequest = (orderId: string) =>
  ctx.app.inject({ method: 'POST', url: `/api/orders/${orderId}/payment-attempts` });

async function payableOrder(o: { expiresInSeconds?: number } = {}) {
  const order = await makeOrder(ctx.db, { customer, lines: [{ product, quantity: 2 }], ...o });
  return { order, attempt: await startPayment(order) };
}

const eventFor = (attempt: AttemptDto) =>
  signedEvent({
    providerReference: attempt.providerReference,
    amountMinor: attempt.amountMinor,
    currency: attempt.currency,
  });

function resultOf(response: LightMyRequestResponse): string {
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ result: string }>().result;
}

function problemOf(response: LightMyRequestResponse, status: number) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers['content-type']).toBe(PROBLEM_JSON);
  return ProblemJson.parse(response.json());
}

// ---- helpers: the race ---------------------------------------------------------------------------------------------------

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

// Runs `run` and reports how it ended, so a contender that fails can never become an unhandled
// rejection while the test is still setting up the other one.
const settle = <T>(run: () => Promise<T>): Promise<Settled<T>> =>
  run().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

function unwrap<T>(settled: Settled<T>): T {
  if (settled.ok) return settled.value;
  throw settled.error instanceof Error ? settled.error : new Error(String(settled.error));
}

async function untilPast(deadline: string): Promise<void> {
  // The host clock only guards against a wait that never ends; the decision is the database's.
  const giveUp = Date.now() + 10_000;
  for (;;) {
    const { rows } = await sql<{ past: boolean }>`
      select clock_timestamp() > ${deadline}::timestamptz as past`.execute(ctx.db);
    if (rows[0]?.past) return;
    if (Date.now() > giveUp) throw new Error('the deadline did not pass');
    await sleep(25);
  }
}

type HoldOptions = {
  /** Move `expires_at` to this many seconds ahead of the database clock while holding the lock. */
  crossDeadlineIn?: number;
  /** Wait until that deadline has passed before the lock is given up. Default true. */
  waitForDeadline?: boolean;
};

// Holds the order lock, starts `first`, waits until it is queued behind the lock, starts `second`,
// waits until it is queued too, and gives the lock up (after the deadline, if asked). Returns how each
// ended, in the order they were started.
async function queued<A, B>(
  orderId: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
  o: HoldOptions = {},
): Promise<[Settled<A>, Settled<B>]> {
  let deadline: string | undefined;
  const held = await holdTransaction(racers, async (trx) => {
    await lockOrder(trx, orderId);
    if (o.crossDeadlineIn !== undefined) {
      const { rows } = await sql<{ d: string }>`
        update orders set expires_at = clock_timestamp() + make_interval(secs => ${o.crossDeadlineIn})
        where id = ${orderId}
        returning expires_at::text as d`.execute(trx);
      deadline = rows[0]?.d;
    }
  });
  let a: Promise<Settled<A>> | undefined;
  let b: Promise<Settled<B>> | undefined;
  try {
    a = settle(first);
    await waitForLockWait(ctx.db, { minWaiters: 1 });
    b = settle(second);
    await waitForLockWait(ctx.db, { minWaiters: 2 });
    if (deadline !== undefined && o.waitForDeadline !== false) await untilPast(deadline);
  } finally {
    await held.release('commit');
    await Promise.all([a, b]);
  }
  if (a === undefined || b === undefined) throw new Error('the contenders were not both started');
  return [await a, await b];
}

// The two queue orders of every race.
const QUEUE_ORDERS = ['payment first', 'expiry first'] as const;
type QueueOrder = (typeof QUEUE_ORDERS)[number];

// `queued` with the contenders named by what they are, in the queue order a case asks for.
async function race<P, E>(
  which: QueueOrder,
  orderId: string,
  payment: () => Promise<P>,
  expiry: () => Promise<E>,
  o: HoldOptions = {},
): Promise<{ payment: P; expiry: E }> {
  if (which === 'payment first') {
    const [p, e] = await queued(orderId, payment, expiry, o);
    return { payment: unwrap(p), expiry: unwrap(e) };
  }
  const [e, p] = await queued(orderId, expiry, payment, o);
  return { payment: unwrap(p), expiry: unwrap(e) };
}

// ---- I8: a payment against the expiry --------------------------------------------------------------------------------

describe('I8: a signed payment and the expiry of the same order', () => {
  it.each(QUEUE_ORDERS)(
    'in time, the order is paid whichever is first in the queue (%s)',
    async (which) => {
      const { order, attempt } = await payableOrder({ expiresInSeconds: 60 });
      const event = eventFor(attempt);

      const { payment, expiry } = await race(
        which,
        order.id,
        () => postWebhook(ctx.app, event),
        () => expireOrder(ctx.db, order.id),
      );

      expect(resultOf(payment)).toBe('applied');
      expect(expiry).toBe('noop');
      expect(await orderOf(order.id)).toMatchObject({
        payment_status: 'paid',
        order_status: 'confirmed',
        expired_at: null,
      });
      expect((await orderOf(order.id)).paid_at).not.toBeNull();
      expect((await attemptsOf(order.id)).map((row) => row.status)).toEqual(['succeeded']);
      expect(await eventTypesOf(order.id)).toEqual([
        'payment_attempt_started',
        'payment_succeeded',
      ]);
      expect(await refundsOf(order.id)).toEqual([]);
      expect(await jobsOf(ctx.db, QUEUES.refund)).toEqual([]);
      expect(await notificationsOf(order.id)).toHaveLength(1);
      expect(await jobsOf(ctx.db, QUEUES.email)).toHaveLength(1);
      expect(await customerOf()).toMatchObject({
        completed_orders_count: 1,
        abandoned_orders_count: 0,
      });
      expect(await stockOf()).toBe(8); // the two units stay with the paid order
    },
  );

  it.each(QUEUE_ORDERS)(
    'is never applied when the wait crosses the deadline, whichever is first in the queue (%s)',
    async (which) => {
      // An hour to run: both requests read the order unlocked and find it in time. The holder moves the
      // deadline to a second ahead and the test waits for it to pass before the lock is given up, so
      // each contender wins the lock after the deadline.
      const { order, attempt } = await payableOrder({ expiresInSeconds: 3_600 });
      const event = eventFor(attempt);

      const { payment, expiry } = await race(
        which,
        order.id,
        () => postWebhook(ctx.app, event),
        () => expireOrder(ctx.db, order.id),
        { crossDeadlineIn: 1 },
      );

      // Whoever was first, the answer is the same: the money is not applied and is queued for refund,
      // and the order is expired, never paid.
      expect(resultOf(payment)).toBe('not_applied');
      expect(expiry).toBe('expired');
      expect(await orderOf(order.id)).toMatchObject({
        payment_status: 'expired',
        order_status: 'cancelled',
        paid_at: null,
      });
      expect((await orderOf(order.id)).expired_at).not.toBeNull();

      // Not `cancelled` (what expiry alone would leave) and not `succeeded`: the bank took the money.
      expect((await attemptsOf(order.id)).map((row) => row.status)).toEqual([
        'succeeded_unapplied',
      ]);

      const refunds = await refundsOf(order.id);
      expect(refunds).toHaveLength(1);
      expect(refunds[0]).toMatchObject({
        kind: 'unapplied_payment',
        status: 'requested',
        attempt_id: attempt.id,
        amount_minor: attempt.amountMinor,
        currency: attempt.currency,
      });
      const refundJobs = await jobsOf(ctx.db, QUEUES.refund);
      expect(refundJobs).toHaveLength(1);
      expect(refundJobs[0]?.data).toEqual({ refundId: refunds[0]?.id });

      // The trail shows who went first: the queue order was real.
      const events = await eventsOf(order.id);
      const types = events.map((row) => row.type);
      const notApplied = events.find((row) => row.type === 'payment_not_applied');
      const expired = events.find((row) => row.type === 'order_expired');
      if (which === 'payment first') {
        expect(types).toEqual(['payment_attempt_started', 'payment_not_applied', 'order_expired']);
        // The attempt was already closed by the payment, so expiry had none to cancel.
        expect(expired?.data).toEqual({});
      } else {
        expect(types).toEqual(['payment_attempt_started', 'order_expired', 'payment_not_applied']);
        // Expiry cancelled the open attempt, and the payment then closed it for good.
        expect(expired?.data).toEqual({ cancelledAttemptId: attempt.id });
      }
      expect(notApplied?.data).toEqual({
        reason: 'expired',
        attemptId: attempt.id,
        refundId: refunds[0]?.id,
        eventId: event.eventId,
        amountMinor: attempt.amountMinor,
        currency: attempt.currency,
      });

      // The units went back once, the abandoned count went up once, and nothing was counted as paid.
      expect(await stockOf()).toBe(10);
      expect(await customerOf()).toMatchObject({
        completed_orders_count: 0,
        abandoned_orders_count: 1,
      });
      expect(await notificationsOf(order.id)).toEqual([]);
      expect(await jobsOf(ctx.db, QUEUES.email)).toEqual([]);
    },
  );

  it('answers not_applied for a payment that arrives after the expiry has cancelled its attempt', async () => {
    const { order, attempt } = await payableOrder();
    await backdate(order.id);
    expect(await expireOrder(ctx.db, order.id)).toBe('expired');
    expect((await attemptsOf(order.id)).map((row) => row.status)).toEqual(['cancelled']);
    const event = eventFor(attempt);

    expect(resultOf(await postWebhook(ctx.app, event))).toBe('not_applied');

    expect(await orderOf(order.id)).toMatchObject({
      payment_status: 'expired',
      order_status: 'cancelled',
      paid_at: null,
    });
    expect((await attemptsOf(order.id)).map((row) => row.status)).toEqual(['succeeded_unapplied']);
    const refunds = await refundsOf(order.id);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      kind: 'unapplied_payment',
      status: 'requested',
      attempt_id: attempt.id,
      amount_minor: attempt.amountMinor,
    });
    expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(1);
    expect(await eventTypesOf(order.id)).toEqual([
      'payment_attempt_started',
      'order_expired',
      'payment_not_applied',
    ]);
    expect((await eventsOf(order.id))[2]?.data).toMatchObject({ reason: 'expired' });
    // Expired once, counted once, released once.
    expect(await customerOf()).toMatchObject({ abandoned_orders_count: 1 });
    expect(await stockOf()).toBe(10);
  });

  it('leaves an order that was paid in time alone, for expireOrder and for the sweeper', async () => {
    const { order, attempt } = await payableOrder();
    expect(resultOf(await postWebhook(ctx.app, eventFor(attempt)))).toBe('applied');
    // Only the status protects a paid order now: its deadline is behind it.
    await backdate(order.id);
    // A pending order that is overdue too, so the sweep has real work to tell apart.
    const stale = await makeOrder(ctx.db, {
      customer,
      lines: [{ product, quantity: 1 }],
      expiresInSeconds: -5,
    });
    const before = await orderOf(order.id);

    expect(await expireOrder(ctx.db, order.id)).toBe('noop');
    expect(await sweepExpired(ctx.db)).toEqual({ expired: 1, noop: 0, failed: 0, batches: 1 });

    expect(await orderOf(order.id)).toEqual(before);
    expect(await orderOf(stale.id)).toMatchObject({ payment_status: 'expired' });
    expect((await attemptsOf(order.id)).map((row) => row.status)).toEqual(['succeeded']);
    expect(await eventTypesOf(order.id)).toEqual(['payment_attempt_started', 'payment_succeeded']);
    expect(await customerOf()).toMatchObject({
      completed_orders_count: 1,
      abandoned_orders_count: 1, // the stale order only
    });
    expect(await refundsOf(order.id)).toEqual([]);
  });
});

// ---- I25: starting an attempt against the expiry ---------------------------------------------------------------------

describe('I25: a payment attempt and the expiry of the same order', () => {
  it.each(QUEUE_ORDERS)(
    'is refused when the wait crosses the deadline, whichever is first in the queue (%s)',
    async (which) => {
      // No attempt yet. The attempt request reads the order unlocked and finds it in time, calls the
      // provider, and then waits for the lock with the expiry.
      const order = await makeOrder(ctx.db, {
        customer,
        lines: [{ product, quantity: 2 }],
        expiresInSeconds: 3_600,
      });

      const { payment: start, expiry } = await race(
        which,
        order.id,
        () => startAttemptRequest(order.id),
        () => expireOrder(ctx.db, order.id),
        { crossDeadlineIn: 1 },
      );

      expect(problemOf(start, 409).code).toBe('payment_not_allowed');
      expect(expiry).toBe('expired');
      expect(await orderOf(order.id)).toMatchObject({
        payment_status: 'expired',
        order_status: 'cancelled',
      });
      // No attempt was ever written, so none is open on the expired order.
      expect(await attemptsOf(order.id)).toEqual([]);
      expect(await eventTypesOf(order.id)).toEqual(['order_expired']);
      expect(await stockOf()).toBe(10);
      expect(await customerOf()).toMatchObject({ abandoned_orders_count: 1 });
    },
  );

  it('cancels an attempt that was started in time and committed after the deadline', async () => {
    // The attempt request wins the lock while the order is still in time, and its insert is slowed
    // until the deadline has passed (a trigger that waits on the database's own clock). The expiry,
    // queued behind it, then runs overdue and must cancel the attempt that has just appeared.
    const order = await makeOrder(ctx.db, {
      customer,
      lines: [{ product, quantity: 2 }],
      expiresInSeconds: 3_600,
    });
    const name = `slow_attempt_${randomUUID().replaceAll('-', '')}`;
    await sql`
      create function ${sql.id(name)}() returns trigger language plpgsql as $$
      begin
        perform pg_sleep(greatest(0, extract(epoch from (
          select expires_at - clock_timestamp() from orders where id = new.order_id))) + 0.1);
        return new;
      end $$`.execute(ctx.db);
    await sql`
      create trigger ${sql.id(name)} before insert on payment_attempts
      for each row execute function ${sql.id(name)}()`.execute(ctx.db);
    let start: LightMyRequestResponse;
    let expiry: 'expired' | 'noop';
    try {
      // Three seconds: the attempt request reads the clock right after the holder lets go, long before
      // the deadline, whatever the speed of the machine.
      const [s, e] = await queued(
        order.id,
        () => startAttemptRequest(order.id),
        () => expireOrder(ctx.db, order.id),
        { crossDeadlineIn: 3, waitForDeadline: false },
      );
      start = unwrap(s);
      expiry = unwrap(e);
    } finally {
      await sql`drop trigger ${sql.id(name)} on payment_attempts`.execute(ctx.db);
      await sql`drop function ${sql.id(name)}()`.execute(ctx.db);
    }

    expect(start.statusCode, start.body).toBe(201);
    const started = StartAttemptResponse.parse(start.json()).attempt;
    expect(expiry).toBe('expired');
    expect(await orderOf(order.id)).toMatchObject({
      payment_status: 'expired',
      order_status: 'cancelled',
    });
    // `[open-attempt]`: the attempt that was started is closed by the expiry that followed it.
    const attempts = await attemptsOf(order.id);
    expect(attempts.map((row) => [row.id, row.status])).toEqual([[started.id, 'cancelled']]);
    expect(attempts[0]?.completed_at).not.toBeNull();
    expect(await eventTypesOf(order.id)).toEqual(['payment_attempt_started', 'order_expired']);
    expect((await eventsOf(order.id))[1]?.data).toEqual({ cancelledAttemptId: started.id });
    expect(await stockOf()).toBe(10);
    expect(await customerOf()).toMatchObject({ abandoned_orders_count: 1 });
  });
});

// ---- the simulator after the expiry --------------------------------------------------------------------------------------

describe('the simulated bank after the order has expired', () => {
  const decide = (ref: string) =>
    ctx.app.inject({
      method: 'POST',
      url: `/api/simulator/payments/${ref}/decision`,
      payload: { decision: 'approve' },
    });

  it('refuses a decision on the attempt that expiry cancelled, and queues no delivery', async () => {
    const { order, attempt } = await payableOrder();
    await backdate(order.id);
    expect(await expireOrder(ctx.db, order.id)).toBe('expired');

    expect(problemOf(await decide(attempt.providerReference), 409).code).toBe('attempt_closed');

    expect(await jobsOf(ctx.db, QUEUES.webhookDelivery)).toEqual([]);
    expect(await ctx.db.selectFrom('simulator_decisions').selectAll().execute()).toEqual([]);
    expect((await attemptsOf(order.id)).map((row) => row.status)).toEqual(['cancelled']);
  });

  it('accepts a decision on an open attempt of an overdue order, and its payment is then not applied', async () => {
    // Call C7: the order is overdue but nobody has expired it yet, so the attempt is still open and
    // the bank may answer. The webhook then finds the deadline passed and queues the refund.
    const { order, attempt } = await payableOrder();
    await backdate(order.id);

    const accepted = await decide(attempt.providerReference);
    expect(accepted.statusCode, accepted.body).toBe(202);
    SimulatorDecisionResponse.parse(accepted.json());
    const [job] = await jobsOf(ctx.db, QUEUES.webhookDelivery);
    expect(job).toBeDefined();
    await deliverWebhook(
      { data: job?.data as DeliveryData },
      { config, log: pino({ level: 'silent' }), fetch: fetchInto(ctx.app) },
    );

    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'pending', paid_at: null });
    expect((await attemptsOf(order.id)).map((row) => row.status)).toEqual(['succeeded_unapplied']);
    expect(await refundsOf(order.id)).toHaveLength(1);
    expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(1);

    // The sweeper then expires the order, and it leaves the attempt that holds the money alone.
    expect(await expireOrder(ctx.db, order.id)).toBe('expired');
    expect((await attemptsOf(order.id)).map((row) => row.status)).toEqual(['succeeded_unapplied']);
    expect(await refundsOf(order.id)).toHaveLength(1);
    expect(await eventTypesOf(order.id)).toEqual([
      'payment_attempt_started',
      'payment_not_applied',
      'order_expired',
    ]);
    expect((await eventsOf(order.id))[2]?.data).toEqual({});
  });
});

// ---- I3: creating an order against an expiry --------------------------------------------------------------------------

// The last unit of a product is held by an unpaid order whose deadline has passed, and another customer
// wants it. There is no lock queue to build here: `reserveStock` is `UPDATE products ... WHERE in_stock >= q`,
// and under READ COMMITTED the database tests that condition against the committed row first. While the
// expiry has not committed the row says 0, nothing matches, no row lock is tried and the create is
// refused at once; once the expiry has committed it says 1 and the create succeeds. So the product row
// is never a place where the two meet, and the answer depends on whether the expiry has committed. The
// tests stop the expiry at three known points and show each answer, then run the three together.
describe('I3: an order is created while an overdue order gives its stock back', () => {
  let scarce: ProductRow;
  let overdue: OrderRow;

  // The last unit of `scarce` is held by an unpaid order whose deadline has passed. The baseline is
  // taken with that order in place (the checker takes its effect back out).
  beforeEach(async () => {
    scarce = await makeProduct(ctx.db, { inStock: 1 });
    baseline = await captureBaseline(ctx.db);
    overdue = await makeOrder(ctx.db, {
      customer,
      lines: [{ product: scarce, quantity: 1 }],
      expiresInSeconds: -5,
    });
    expect(await stockOf(scarce.id)).toBe(0);
  });

  type Created = Awaited<ReturnType<typeof createOrder>>;
  const create = (who: CustomerRow, lines: ProductRow[], key: string = randomUUID()) =>
    createOrder(
      { db: ctx.db, boss, config },
      {
        idempotencyKey: key,
        body: { email: who.email, lines: lines.map((p) => ({ productId: p.id, quantity: 1 })) },
      },
    );

  const ordersCount = async () => (await ctx.db.selectFrom('orders').select('id').execute()).length;
  const keysCount = async () =>
    (await ctx.db.selectFrom('idempotency_keys').select('key').execute()).length;

  // What each session that is waiting on a lock is running.
  async function waitingQueries(): Promise<string[]> {
    const { rows } = await sql<{ query: string }>`
      select query from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`.execute(
      ctx.db,
    );
    return rows.map((row) => row.query);
  }

  // The create finds the unit still held, so it is refused, and it leaves nothing behind: no order, no
  // key, no stock taken. Returns the problem so a case can look at it.
  async function refusedWhileHeld(key: string): Promise<AppError> {
    const orders = await ordersCount();
    const keys = await keysCount();
    const outcome = await settle(() => create(buyer, [scarce], key));
    if (outcome.ok) throw new Error('the create should have been refused while the unit is held');
    expect(outcome.error).toBeInstanceOf(AppError);
    const refused = outcome.error as AppError;
    expect(refused.code).toBe('insufficient_stock');
    expect(await ordersCount()).toBe(orders);
    expect(await keysCount()).toBe(keys);
    expect(await stockOf(scarce.id)).toBe(0);
    return refused;
  }

  // After the expiry has committed, the same request (same key) is the first one to find the unit.
  async function succeedsAfterRelease(key: string): Promise<Created> {
    expect(await orderOf(overdue.id)).toMatchObject({ payment_status: 'expired' });
    expect(await stockOf(scarce.id)).toBe(1);
    const created = await create(buyer, [scarce], key);
    expect(created.status).toBe(201);
    expect(await orderOf(created.order.id)).toMatchObject({ payment_status: 'pending' });
    expect(await stockOf(scarce.id)).toBe(0);
    expect(await customerOf()).toMatchObject({ abandoned_orders_count: 1 });
    expect(await ordersCount()).toBe(2); // the expired one and the new one
    return created;
  }

  it('case 1: the expiry is stopped before its first write: the create is refused, and its retry succeeds', async () => {
    const key = randomUUID();
    // A holder has the overdue order's lock, so the expiry has not changed anything yet.
    const held = await holdTransaction(racers, async (trx) => {
      await lockOrder(trx, overdue.id);
    });
    let expiry: Promise<Settled<'expired' | 'noop'>> | undefined;
    try {
      expiry = settle(() => expireOrder(ctx.db, overdue.id));
      await waitForLockWait(ctx.db, { minWaiters: 1 });
      await refusedWhileHeld(key);
    } finally {
      await held.release('commit');
      await expiry;
    }

    expect(unwrap(await expiry)).toBe('expired');
    await succeedsAfterRelease(key);
  });

  it('case 2: the expiry has released the unit but not committed: the create is refused, and its retry succeeds', async () => {
    const key = randomUUID();
    // A holder has the owner's customer row, which the expiry updates after it has put the unit back,
    // so it stops there with the unit released and uncommitted.
    const held = await holdTransaction(racers, async (trx) => {
      await trx
        .selectFrom('customers')
        .select('id')
        .where('id', '=', customer.id)
        .forUpdate()
        .execute();
    });
    let expiry: Promise<Settled<'expired' | 'noop'>> | undefined;
    try {
      expiry = settle(() => expireOrder(ctx.db, overdue.id));
      await waitForLockWait(ctx.db, { minWaiters: 1 });
      // The expiry is where the test says it is: waiting to count the order as abandoned, which comes
      // after the products were updated.
      expect((await waitingQueries()).join('\n')).toMatch(/update "customers"/);
      // And the committed stock is still 0: the unit it put back is not visible to anyone yet.
      await refusedWhileHeld(key);
    } finally {
      await held.release('commit');
      await expiry;
    }

    expect(unwrap(await expiry)).toBe('expired');
    await succeedsAfterRelease(key);
  });

  it('case 3: the expiry has committed: the create succeeds at once', async () => {
    expect(await expireOrder(ctx.db, overdue.id)).toBe('expired');
    await succeedsAfterRelease(randomUUID());
  });

  it('case 4: two creates that take two products in opposite order never deadlock with the expiry', async () => {
    // Five rounds, each with an overdue order that holds two products and two creates for the pair in
    // opposite line order, started together with the expiry in a different order every round. Every
    // call must finish (a deadlock is a failure, and so is a hang), the identities must hold, and the
    // units must have gone back exactly once.
    const within = async <T>(ms: number, work: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    for (let round = 0; round < 5; round++) {
      const a = await makeProduct(ctx.db, { inStock: 1 });
      const b = await makeProduct(ctx.db, { inStock: 1 });
      baseline = await captureBaseline(ctx.db);
      const x = await makeOrder(ctx.db, {
        customer,
        lines: [
          { product: a, quantity: 1 },
          { product: b, quantity: 1 },
        ],
        expiresInSeconds: -5,
      });
      const starts = [
        () => settle(() => expireOrder(ctx.db, x.id)),
        () => settle(() => create(buyer, [a, b])),
        () => settle(() => create(buyer2, [b, a])),
      ];
      // A different rotation each round, so each of the three goes first in some round.
      const rotated = [...starts.slice(round % 3), ...starts.slice(0, round % 3)];
      const settled = await within(10_000, Promise.all(rotated.map((start) => start())));

      let created = 0;
      for (const outcome of settled) {
        if (outcome.ok) {
          // An answer that is an object is a created order; the expiry answers with a word.
          if (typeof outcome.value === 'object') created++;
          continue;
        }
        // The only refusal the design allows is a stock shortage. A deadlock (40P01) or any other error is a failure.
        expect(outcome.error).toBeInstanceOf(AppError);
        expect((outcome.error as AppError).code).toBe('insufficient_stock');
      }
      expect(await orderOf(x.id)).toMatchObject({ payment_status: 'expired' });
      // One unit of each product exists in the whole round, so at most one create can have it.
      expect(created).toBeLessThanOrEqual(1);
      await assertInvariants(ctx.db, baseline);
      // If both were refused, the units are back and a fresh create takes them: they went back once.
      if (created === 0) expect((await create(buyer, [a, b])).status).toBe(201);
      expect(await stockOf(a.id)).toBe(0);
      expect(await stockOf(b.id)).toBe(0);
      await assertInvariants(ctx.db, baseline);
    }
  }, 60_000);
});
