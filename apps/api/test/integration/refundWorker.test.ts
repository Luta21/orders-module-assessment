import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES, StartAttemptResponse, type QueueName } from '@orders/shared';
import type { FastifyInstance } from 'fastify';
import { sql, type Kysely } from 'kysely';
import pino from 'pino';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database, OrderRow, ProductRow } from '../../src/db/types.ts';
import { buildApp } from '../../src/http/app.ts';
import {
  createProducerBoss,
  createWorkerBoss,
  ensureQueues,
  installBossSchema,
} from '../../src/jobs/boss.ts';
import { refundEntry } from '../../src/jobs/handlers/refund.ts';
import { refundDlqEntry } from '../../src/jobs/handlers/refundDeadLetter.ts';
import { registerHandlers, type HandlerContext } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { loadOrderDetail as loadDetail } from '../../src/modules/orders/detail.ts';
import { expireOrder } from '../../src/modules/orders/expire.ts';
import type { RefundProvider } from '../../src/modules/payments/ports.ts';
import { processRefund } from '../../src/modules/refunds/process.ts';
import { redriveRefund } from '../../src/modules/refunds/redrive.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import { resetDb } from '../support/db.ts';
import { TEST_WEBHOOK_SECRET } from '../support/env.ts';
import {
  makeAttempt,
  makeCustomer,
  makeNotification,
  makeOrder,
  makeProduct,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import { postWebhook, signedEvent } from '../support/webhook.ts';

// I15 and I24 through the real library (design section 8, "Refund", and section 10): the refund
// handlers registered on real pg-boss workers over a private database, with a scripted provider, so a
// retry, an exhaustion and a dead-letter hand-off happen the way they do in production, only faster.
// A private database, because a registered consumer takes the jobs of every other file, and pg-boss
// owns the `pgboss` schema of a database. The retry timings are the test overrides of the
// configuration (`JOB_RETRY_*` and `CALL_TIMEOUT_SECONDS` are columns of the queue row that
// `ensureQueues` writes, so they are set where the queues are created, PB-18): three retries a
// second apart, and a provider call cut after one second. No test waits for a fixed time: each polls
// for the state it expects with a deadline.
//
// What the function-level files already own (9.2 to 9.4) is not repeated: the claim guards, the
// races under the order lock, the event shapes, the redrive's guards. This file is about the queue
// around them.

let priv: PrivateDatabase;
let config: Config;
let db: Kysely<Database>;
let producer: PgBoss;

const POLL = { pollingIntervalSeconds: 0.5 };
const API_DIR = path.resolve(import.meta.dirname, '../..');

beforeAll(async () => {
  priv = await createPrivateDatabase('refundwrk');
  config = loadConfig({
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    SIMULATOR_ENABLED: 'true',
    LOG_LEVEL: 'silent',
    SUPERVISE_SECONDS: '1',
    JOB_RETRY_BASE_SECONDS: '1',
    JOB_RETRY_MAX_DELAY_SECONDS: '1',
    JOB_RETRY_LIMIT: '3',
    CALL_TIMEOUT_SECONDS: '1',
  });
  db = createDb(priv.url, { max: 8 });
  await migrateToLatest(db);
  await installBossSchema(priv.url);
  producer = await createProducerBoss(config);
  await ensureQueues(producer, config);
}, 120_000);

afterAll(async () => {
  await producer.stop({ graceful: false, timeout: 1000 });
  await db.destroy();
  await priv.drop();
}, 120_000);

// What a test started and must end whatever happened: workers, applications, a hung provider.
const cleanups: (() => Promise<void> | void)[] = [];
let baseline: Baseline | undefined;
const provider = new ScriptedRefundProvider();

beforeEach(async () => {
  await resetDb(db);
  await sql`delete from pgboss.job`.execute(db);
  provider.reset();
  baseline = undefined;
});

afterEach(async () => {
  // A call left hung would keep its job and its connection.
  provider.release();
  while (cleanups.length > 0) await cleanups.pop()?.();
  if (baseline) await assertInvariants(db, baseline);
});

// ---- helpers -----------------------------------------------------------------------------------------

function captureLog() {
  const lines: string[] = [];
  const log = pino(
    { level: 'trace' },
    {
      write(line: string) {
        lines.push(line);
      },
    },
  );
  return { log, lines };
}

// A real worker on the private database with the two refund entries registered, polling twice a
// second. Stopped by the test's cleanup.
async function startWorker(
  refund: RefundProvider = provider,
  o: { log?: HandlerContext['log'] } = {},
): Promise<PgBoss> {
  const boss = await createWorkerBoss(config);
  cleanups.push(() => boss.stop({ graceful: false, timeout: 1000 }));
  await registerHandlers(
    boss,
    [
      { ...refundEntry, work: POLL },
      { ...refundDlqEntry, work: POLL },
    ],
    { db, config, log: o.log ?? pino({ level: 'silent' }), email: new FakeEmailSender(), refund },
  );
  return boss;
}

// Polls until `check` returns something other than false or undefined. The deadline is generous and
// no assertion depends on how long a retry took.
async function eventually<T>(
  check: () => Promise<T | false | undefined> | T | false | undefined,
  what: string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not reached within ${timeoutMs} ms`);
    await sleep(100);
  }
}

type JobRow = { id: string; state: string; retryCount: number; data: Record<string, unknown> };

async function jobsIn(queue: QueueName): Promise<JobRow[]> {
  const { rows } = await sql<{
    id: string;
    state: string;
    retry_count: number;
    data: Record<string, unknown>;
  }>`
    select id, state::text as state, retry_count, data from pgboss.job
    where name = ${queue} order by created_on, id`.execute(db);
  return rows.map((row) => ({
    id: row.id,
    state: row.state,
    retryCount: row.retry_count,
    data: row.data,
  }));
}

// The one job of the queue, once it is in `state`.
const untilJob = (queue: QueueName, state: string, what = `the ${queue} job to be ${state}`) =>
  eventually(async () => {
    const [job, ...rest] = await jobsIn(queue);
    if (rest.length > 0) throw new Error(`${queue} holds ${rest.length + 1} jobs`);
    return job?.state === state ? job : undefined;
  }, what);

// The order page's data; an order that is not there is a failure of the test, not a value.
async function loadOrderDetail(orderId: string) {
  const detail = await loadDetail(db, orderId);
  if (detail === undefined) throw new Error(`no order ${orderId}`);
  return detail;
}

const refundRow = (id: string) =>
  db.selectFrom('refunds').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const refundsOf = (orderId: string) =>
  db
    .selectFrom('refunds')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();

const orderRow = (id: string) =>
  db.selectFrom('orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const statuses = async (id: string) => {
  const row = await orderRow(id);
  return { payment: row.payment_status, order: row.order_status };
};

const stockOf = async (id: string): Promise<number> =>
  (
    await db
      .selectFrom('products')
      .select('in_stock')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).in_stock;

const eventsOf = (orderId: string) =>
  db
    .selectFrom('order_events')
    .select(['type', 'actor', 'data'])
    .where('order_id', '=', orderId)
    .orderBy('id')
    .execute();

const eventTypes = async (orderId: string) => (await eventsOf(orderId)).map((e) => e.type);

const untilRefund = (id: string, check: (row: Awaited<ReturnType<typeof refundRow>>) => boolean) =>
  eventually(async () => {
    const row = await refundRow(id);
    return check(row) ? row : undefined;
  }, `refund ${id} to reach the expected state`);

// ---- the application ---------------------------------------------------------------------------------

async function startApi(): Promise<FastifyInstance> {
  const api = buildApp({
    config,
    db,
    boss: producer,
    ports: { payment: new SimulatedPaymentProvider() },
    readiness: async () => {},
    lifecycle: { draining: false },
  });
  await api.ready();
  cleanups.push(() => api.close());
  return api;
}

const requestRefund = (api: FastifyInstance, orderId: string, key: string = randomUUID()) =>
  api.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/refund`,
    headers: { 'idempotency-key': key },
  });

// A paid order with its succeeded attempt and its sent confirmation: what a payment leaves behind.
// The invariant baseline is taken by the caller once every row exists.
async function paidOrder(o: { quantity?: number } = {}) {
  const customer = await makeCustomer(db);
  const product = await makeProduct(db, { inStock: 10 });
  const quantity = o.quantity ?? 2;
  const stockBefore = await stockOf(product.id);
  const order = await makeOrder(db, {
    customer,
    lines: [{ product, quantity }],
    paymentStatus: 'paid',
  });
  const attempt = await makeAttempt(db, order, { status: 'succeeded' });
  await makeNotification(db, order, { status: 'sent' });
  return { customer, product, order, attempt, stockBefore, quantity };
}

// The refund of a paid order, asked for through the route: 202, and the one refund row it made.
async function askForRefund(api: FastifyInstance, order: OrderRow) {
  const response = await requestRefund(api, order.id);
  expect(response.statusCode, response.body).toBe(202);
  const [refund, ...rest] = await refundsOf(order.id);
  if (refund === undefined || rest.length > 0) throw new Error('expected exactly one refund');
  return refund;
}

// ---- the whole way, a decline, a provider that comes back --------------------------------------------

describe('I15 through the library: a refund that is carried out', () => {
  it('goes the whole way: the request, the worker, the provider once with the refund id, the order refunded and the stock back', async () => {
    const api = await startApi();
    const { order, product, attempt, stockBefore, quantity } = await paidOrder();
    baseline = await captureBaseline(db);
    expect(await stockOf(product.id)).toBe(stockBefore - quantity);
    const { log, lines } = captureLog();
    await startWorker(provider, { log });

    const refund = await askForRefund(api, order);
    const job = await untilJob(QUEUES.refund, 'completed');

    expect(job.retryCount).toBe(0);
    expect(job.data).toEqual({ refundId: refund.id });
    expect(provider.calls).toEqual([
      {
        idempotencyKey: refund.id,
        providerReference: attempt.provider_reference,
        amountMinor: order.total_minor,
        currency: order.currency,
      },
    ]);
    expect(await statuses(order.id)).toEqual({ payment: 'refunded', order: 'refunded' });
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'succeeded',
      unresolved_at: null,
      failure_reason: null,
    });
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(await eventTypes(order.id)).toEqual(['refund_requested', 'refund_succeeded']);
    // The order page shows the refund as settled, with nothing flagged and nothing left to do.
    const detail = await loadOrderDetail(order.id);
    expect(detail.refunds).toMatchObject([{ id: refund.id, status: 'succeeded' }]);
    expect(detail.flags.hasUnresolvedRefund).toBe(false);
    expect(detail.availableActions).toEqual([]);
    // The worker's log names the refund and says nothing of the customer.
    const text = lines.join('\n').toLowerCase();
    expect(text).toContain(refund.id);
    expect(text).not.toContain(
      (
        await db.selectFrom('customers').select('email').executeTakeFirstOrThrow()
      ).email.toLowerCase(),
    );
    // The order is refunded, so another request for it is refused.
    expect((await requestRefund(api, order.id)).statusCode).toBe(409);
  });

  it('a decline is a definite answer: the order is payable again, the job is completed (no retry), and a second request refunds it', async () => {
    const api = await startApi();
    const { order, product, stockBefore, quantity } = await paidOrder();
    baseline = await captureBaseline(db);
    provider.script({ kind: 'declined', reason: 'card_closed' });
    await startWorker();

    const first = await askForRefund(api, order);
    const job = await untilJob(QUEUES.refund, 'completed');

    expect(job.retryCount).toBe(0);
    expect(provider.calls).toHaveLength(1);
    expect(await statuses(order.id)).toEqual({ payment: 'paid', order: 'confirmed' });
    expect(await refundRow(first.id)).toMatchObject({
      status: 'failed',
      failure_reason: 'card_closed',
      unresolved_at: null,
    });
    expect(await stockOf(product.id)).toBe(stockBefore - quantity);
    expect(await eventTypes(order.id)).toEqual(['refund_requested', 'refund_declined']);

    // The customer asks again (a new key); the provider now agrees; the second refund is the one
    // that counts, and the first stays as the history of what happened.
    const response = await requestRefund(api, order.id);
    expect(response.statusCode, response.body).toBe(202);
    await eventually(
      async () => (await statuses(order.id)).payment === 'refunded' || undefined,
      'the second refund to be carried out',
    );
    const refunds = await refundsOf(order.id);
    expect(refunds.map((r) => r.status)).toEqual(['failed', 'succeeded']);
    expect(provider.calls.map((call) => call.idempotencyKey)).toEqual([
      refunds[0]?.id,
      refunds[1]?.id,
    ]);
    expect(await stockOf(product.id)).toBe(stockBefore);
  });

  it('a provider that is down twice and then answers: three calls with the same key, one refund, one restock', async () => {
    const api = await startApi();
    const { order, product, stockBefore } = await paidOrder();
    baseline = await captureBaseline(db);
    provider.script('unavailable', 'unavailable');
    const { log, lines } = captureLog();
    await startWorker(provider, { log });

    const refund = await askForRefund(api, order);
    const job = await untilJob(QUEUES.refund, 'completed');

    expect(job.retryCount).toBe(2);
    expect(provider.calls.map((call) => call.idempotencyKey)).toEqual([
      refund.id,
      refund.id,
      refund.id,
    ]);
    expect(await refundsOf(order.id)).toHaveLength(1);
    expect(await statuses(order.id)).toEqual({ payment: 'refunded', order: 'refunded' });
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(await eventTypes(order.id)).toEqual(['refund_requested', 'refund_succeeded']);
    // The retries were announced by refund id, never by anything of the customer.
    const warnings = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.outcome === 'retry');
    expect(warnings.map((entry) => entry.refundId)).toEqual([refund.id, refund.id]);
    // And by nothing else: the provider's own words (an error message can name anyone) stay out.
    for (const entry of warnings) {
      const extra = Object.keys(entry).filter(
        (key) =>
          !['level', 'time', 'pid', 'hostname', 'msg', 'queue', 'refundId', 'outcome'].includes(
            key,
          ),
      );
      expect(extra).toEqual([]);
    }
  });

  it('a call that never answers is cut at the call timeout, the job is retried and the next call applies: one refund', async () => {
    const api = await startApi();
    const { order, product, stockBefore } = await paidOrder();
    baseline = await captureBaseline(db);
    provider.script('hang');
    await startWorker();

    const refund = await askForRefund(api, order);
    const job = await untilJob(QUEUES.refund, 'completed');

    expect(job.retryCount).toBe(1);
    expect(provider.calls.map((call) => call.idempotencyKey)).toEqual([refund.id, refund.id]);
    expect(await refundsOf(order.id)).toHaveLength(1);
    expect(await statuses(order.id)).toEqual({ payment: 'refunded', order: 'refunded' });
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(await eventTypes(order.id)).toEqual(['refund_requested', 'refund_succeeded']);
  });
});

// ---- exhaustion and recovery -------------------------------------------------------------------------

// An order refund that the provider never answers, through all the retries and the dead-letter hand-off,
// until the handler has flagged it. The worker is left running.
async function exhaustedOrderRefund() {
  const api = await startApi();
  const story = await paidOrder();
  baseline = await captureBaseline(db);
  provider.setDefault('unavailable');
  await startWorker();
  const refund = await askForRefund(api, story.order);
  await untilRefund(refund.id, (row) => row.unresolved_at !== null);
  return { api, refund, ...story };
}

describe('I15 through the library: retries that run out', () => {
  it('flags the refund and leaves the order refund_pending, never paid, with its stock still taken', async () => {
    const { refund, order, product, stockBefore, quantity } = await exhaustedOrderRefund();

    // The original job used all its retries and failed; the library copied it to the dead-letter
    // queue, whose handler flagged the refund and completed.
    const [job] = await jobsIn(QUEUES.refund);
    expect(job).toMatchObject({ state: 'failed', retryCount: 3, data: { refundId: refund.id } });
    const dead = await untilJob(QUEUES.refundDlq, 'completed');
    expect(dead.data).toEqual({ refundId: refund.id });

    expect(provider.calls).toHaveLength(4);
    expect(new Set(provider.calls.map((call) => call.idempotencyKey))).toEqual(
      new Set([refund.id]),
    );
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'requested',
      unresolved_at: expect.anything() as unknown,
      failure_reason: null,
    });
    expect(await statuses(order.id)).toEqual({ payment: 'refund_pending', order: 'confirmed' });
    expect(await stockOf(product.id)).toBe(stockBefore - quantity);
    expect(await eventsOf(order.id)).toEqual([
      expect.objectContaining({ type: 'refund_requested' }),
      {
        type: 'refund_unresolved',
        actor: 'system',
        data: { refundId: refund.id, kind: 'order', reason: 'retries_exhausted' },
      },
    ]);
    const detail = await loadOrderDetail(order.id);
    expect(detail.flags.hasUnresolvedRefund).toBe(true);
    // Nothing else is queued, and no second dead-letter job was made.
    expect(await jobsIn(QUEUES.refundDlq)).toHaveLength(1);
  });

  it('is finished by a re-drive once the provider is back: refunded once, stock restored once, flag cleared', async () => {
    const { refund, order, product, stockBefore } = await exhaustedOrderRefund();
    await untilJob(QUEUES.refundDlq, 'completed');
    const callsBefore = provider.calls.length;

    provider.setDefault('success');
    expect(await redriveRefund({ db, boss: producer }, refund.id)).toBe('redriven');
    await eventually(
      async () => (await refundRow(refund.id)).status === 'succeeded' || undefined,
      'the re-driven refund to be carried out',
    );

    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect(await statuses(order.id)).toEqual({ payment: 'refunded', order: 'refunded' });
    expect(await stockOf(product.id)).toBe(stockBefore);
    // One more call, with the same key as before: the provider's idempotency is what makes it safe.
    expect(provider.calls).toHaveLength(callsBefore + 1);
    expect(provider.calls.at(-1)?.idempotencyKey).toBe(refund.id);
    expect(await eventTypes(order.id)).toEqual([
      'refund_requested',
      'refund_unresolved',
      'refund_redriven',
      'refund_succeeded',
    ]);
    const jobs = await jobsIn(QUEUES.refund);
    expect(jobs.map((job) => job.state).sort()).toEqual(['completed', 'failed']);
    // Done is done: the same re-drive again finds nothing to do.
    expect(await redriveRefund({ db, boss: producer }, refund.id)).toBe('not_redrivable');
    expect(await jobsIn(QUEUES.refund)).toHaveLength(2);
  });

  it('a late success after the refund was flagged still applies: refunded, flag cleared, stock back once', async () => {
    const { refund, order, product, stockBefore } = await exhaustedOrderRefund();
    await untilJob(QUEUES.refundDlq, 'completed');
    // The queue's own job is dead. An answer that was still in flight arrives now.
    provider.setDefault('success');
    const ctx: HandlerContext = {
      db,
      config,
      log: pino({ level: 'silent' }),
      email: new FakeEmailSender(),
      refund: provider,
    };

    expect(await processRefund(ctx, refund.id)).toBe('succeeded');

    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect(await statuses(order.id)).toEqual({ payment: 'refunded', order: 'refunded' });
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(await eventTypes(order.id)).toEqual([
      'refund_requested',
      'refund_unresolved',
      'refund_succeeded',
    ]);
  });
});

// ---- two workers --------------------------------------------------------------------------------------

describe('I15 through the library: two workers on one queue', () => {
  it('carry out twenty refunds, each once, each with its own key, stock restored once for each', async () => {
    const api = await startApi();
    const stories = [];
    for (let i = 0; i < 20; i += 1) stories.push(await paidOrder({ quantity: 1 }));
    baseline = await captureBaseline(db);
    // Each call takes a quarter of a second, so both workers are busy at the same time.
    const slow = (inner: ScriptedRefundProvider): RefundProvider => ({
      async refund(input) {
        await sleep(250);
        return inner.refund(input);
      },
    });
    const a = new ScriptedRefundProvider();
    const b = new ScriptedRefundProvider();
    await startWorker(slow(a));
    await startWorker(slow(b));

    const refunds = [];
    for (const story of stories) refunds.push(await askForRefund(api, story.order));
    await eventually(async () => {
      const done = await db
        .selectFrom('refunds')
        .select('id')
        .where('status', '=', 'succeeded')
        .execute();
      return done.length === 20 || undefined;
    }, 'all twenty refunds to be carried out');

    const seen = [...a.calls, ...b.calls].map((call) => call.idempotencyKey);
    expect(seen.sort()).toEqual(refunds.map((refund) => refund.id).sort());
    // Both workers took part.
    expect(a.calls.length).toBeGreaterThan(0);
    expect(b.calls.length).toBeGreaterThan(0);
    for (const story of stories) {
      expect(await stockOf(story.product.id)).toBe(story.stockBefore);
      expect(await statuses(story.order.id)).toEqual({ payment: 'refunded', order: 'refunded' });
    }
    const jobs = await jobsIn(QUEUES.refund);
    expect(jobs).toHaveLength(20);
    expect(jobs.every((job) => job.state === 'completed' && job.retryCount === 0)).toBe(true);
  }, 90_000);
});

// ---- I24: a payment that could not be applied ---------------------------------------------------------

// An order that expired while its customer was paying, and the late signed success of the bank: the
// attempt is `succeeded_unapplied`, an `unapplied_payment` refund of the event's amount is queued, and
// the order stays expired. The worker is not started.
async function lateSuccessfulPayment() {
  const api = await startApi();
  const customer = await makeCustomer(db);
  const product: ProductRow = await makeProduct(db, { inStock: 10 });
  const order = await makeOrder(db, { customer, lines: [{ product, quantity: 2 }] });
  const started = await api.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/payment-attempts`,
  });
  expect(started.statusCode, started.body).toBe(201);
  const { attempt } = StartAttemptResponse.parse(started.json());
  baseline = await captureBaseline(db);
  await sql`update orders set expires_at = clock_timestamp() - interval '1 second'
    where id = ${order.id}`.execute(db);
  expect(await expireOrder(db, order.id)).toBe('expired');
  const posted = await postWebhook(
    api,
    signedEvent({
      providerReference: attempt.providerReference,
      amountMinor: attempt.amountMinor,
      currency: attempt.currency,
    }),
  );
  expect(posted.statusCode, posted.body).toBe(200);
  expect(posted.json<{ result: string }>().result).toBe('not_applied');
  const [refund, ...rest] = await refundsOf(order.id);
  if (refund === undefined || rest.length > 0) throw new Error('expected exactly one refund');
  expect(refund).toMatchObject({
    kind: 'unapplied_payment',
    status: 'requested',
    attempt_id: attempt.id,
    amount_minor: attempt.amountMinor,
  });
  return { api, customer, product, order, attempt, refund };
}

describe('I24 through the library: the refund of a payment that could not be applied', () => {
  it('is carried out once, and the order stays expired with its stock and counters untouched', async () => {
    const { order, product, attempt, refund, customer } = await lateSuccessfulPayment();
    const orderBefore = await orderRow(order.id);
    const stockBefore = await stockOf(product.id);
    const customerBefore = await db
      .selectFrom('customers')
      .selectAll()
      .where('id', '=', customer.id)
      .executeTakeFirstOrThrow();
    expect(stockBefore).toBe(10);
    await startWorker();

    const job = await untilJob(QUEUES.refund, 'completed');

    expect(job.retryCount).toBe(0);
    expect(provider.calls).toEqual([
      {
        idempotencyKey: refund.id,
        providerReference: attempt.providerReference,
        amountMinor: attempt.amountMinor,
        currency: attempt.currency,
      },
    ]);
    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(
      await db
        .selectFrom('customers')
        .selectAll()
        .where('id', '=', customer.id)
        .executeTakeFirstOrThrow(),
    ).toEqual(customerBefore);
    expect(await eventTypes(order.id)).toEqual([
      'payment_attempt_started',
      'order_expired',
      'payment_not_applied',
      'refund_succeeded',
    ]);
  });

  it('keeps asking until the retries run out: the refund stays requested, flagged by a refund_unresolved event, the order untouched; a re-drive then completes it once', async () => {
    const { order, product, refund } = await lateSuccessfulPayment();
    const orderBefore = await orderRow(order.id);
    provider.setDefault('unavailable');
    await startWorker();

    await untilRefund(refund.id, (row) => row.unresolved_at !== null);

    expect(provider.calls).toHaveLength(4);
    expect(new Set(provider.calls.map((call) => call.idempotencyKey))).toEqual(
      new Set([refund.id]),
    );
    expect(await refundRow(refund.id)).toMatchObject({ status: 'requested' });
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await stockOf(product.id)).toBe(10);
    const unresolved = (await eventsOf(order.id)).filter((e) => e.type === 'refund_unresolved');
    expect(unresolved).toEqual([
      {
        type: 'refund_unresolved',
        actor: 'system',
        data: { refundId: refund.id, kind: 'unapplied_payment', reason: 'retries_exhausted' },
      },
    ]);
    expect((await loadOrderDetail(order.id)).flags.hasUnresolvedRefund).toBe(true);

    provider.setDefault('success');
    expect(await redriveRefund({ db, boss: producer }, refund.id)).toBe('redriven');
    await untilRefund(refund.id, (row) => row.status === 'succeeded');

    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await stockOf(product.id)).toBe(10);
    expect(provider.calls).toHaveLength(5);
  });

  it('a decline is flagged at once with reason declined, the job is completed, and a re-drive after the provider agrees completes it once', async () => {
    const { order, product, refund } = await lateSuccessfulPayment();
    const orderBefore = await orderRow(order.id);
    provider.script({ kind: 'declined', reason: 'card_closed' });
    await startWorker();

    await untilRefund(refund.id, (row) => row.status === 'failed');
    const job = await untilJob(QUEUES.refund, 'completed');

    expect(job.retryCount).toBe(0);
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'failed',
      failure_reason: 'card_closed',
      unresolved_at: expect.anything() as unknown,
    });
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect((await eventsOf(order.id)).filter((e) => e.type === 'refund_unresolved')).toEqual([
      {
        type: 'refund_unresolved',
        actor: 'system',
        data: { refundId: refund.id, kind: 'unapplied_payment', reason: 'declined' },
      },
    ]);
    // No dead-letter job: a definite answer is not an exhausted budget.
    expect(await jobsIn(QUEUES.refundDlq)).toEqual([]);

    expect(await redriveRefund({ db, boss: producer }, refund.id)).toBe('redriven');
    await untilRefund(refund.id, (row) => row.status === 'succeeded');

    expect(await refundRow(refund.id)).toMatchObject({
      status: 'succeeded',
      failure_reason: null,
      unresolved_at: null,
    });
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await stockOf(product.id)).toBe(10);
    expect(provider.calls.map((call) => call.idempotencyKey)).toEqual([refund.id, refund.id]);
  });
});

// ---- a worker that stops, and one that is killed -------------------------------------------------------

describe('I15 through the library: a worker that does not finish its refund', () => {
  it('a worker stopped while the provider call is hung leaves the job to be recovered: the refund is applied once, with the same key', async () => {
    const api = await startApi();
    const { order, product, stockBefore } = await paidOrder();
    baseline = await captureBaseline(db);
    provider.script('hang');
    const first = await createWorkerBoss(config);
    cleanups.push(() => first.stop({ graceful: false, timeout: 1000 }).catch(() => undefined));
    await registerHandlers(first, [{ ...refundEntry, work: POLL }], {
      db,
      config,
      log: pino({ level: 'silent' }),
      email: new FakeEmailSender(),
      refund: provider,
    });
    const refund = await askForRefund(api, order);
    await eventually(() => provider.calls.length === 1 || undefined, 'the call to be made');

    // Stopped inside the call, and not allowed to wait for it.
    await first.stop({ graceful: true, timeout: 500 });
    // The library has handed the job back for another try: it is not left `active` for a worker that
    // is no longer there.
    expect((await jobsIn(QUEUES.refund)).map((job) => job.state)).toEqual(['retry']);
    expect(await refundRow(refund.id)).toMatchObject({ status: 'requested' });
    expect(await statuses(order.id)).toEqual({ payment: 'refund_pending', order: 'confirmed' });
    expect(await stockOf(product.id)).toBe(stockBefore - 2);
    provider.release();

    await startWorker();
    await untilRefund(refund.id, (row) => row.status === 'succeeded');

    expect(await statuses(order.id)).toEqual({ payment: 'refunded', order: 'refunded' });
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(new Set(provider.calls.map((call) => call.idempotencyKey))).toEqual(
      new Set([refund.id]),
    );
    expect(await refundsOf(order.id)).toHaveLength(1);
    expect(await eventTypes(order.id)).toEqual(['refund_requested', 'refund_succeeded']);
  });

  it('a worker killed inside the provider call has its job recovered by another: the refund is applied once, with the same key', async () => {
    const api = await startApi();
    const { order, product, stockBefore } = await paidOrder();
    baseline = await captureBaseline(db);
    // A killed worker's job is put back when the queue's expiry runs out (the refund queue has no
    // heartbeat), 120 s in production. The queue is given a short one for this test, before the job
    // exists, because a job copies its queue's expiry when it is created. It is put back after.
    await producer.updateQueue(QUEUES.refund, { expireInSeconds: 4 });
    cleanups.push(() => producer.updateQueue(QUEUES.refund, { expireInSeconds: 120 }));

    const child = startStuckWorker();
    cleanups.push(() => void child.kill('SIGKILL'));
    await child.waitFor(/worker started/, 30_000);
    const refund = await askForRefund(api, order);
    // The child is inside the provider call and will never leave it.
    await child.waitFor(new RegExp(`provider called ${refund.id}`), 30_000);
    const [job] = await jobsIn(QUEUES.refund);
    expect(job?.state).toBe('active');

    // The crash: no chance to hand the job back.
    expect(await child.kill('SIGKILL')).toBe(137);
    expect((await jobsIn(QUEUES.refund))[0]?.state).toBe('active');
    expect(await refundRow(refund.id)).toMatchObject({ status: 'requested' });
    expect(await statuses(order.id)).toEqual({ payment: 'refund_pending', order: 'confirmed' });

    // Another worker supervises, finds the dead worker's job, puts it back, and carries it out.
    await startWorker();
    await untilRefund(refund.id, (row) => row.status === 'succeeded');

    expect(await statuses(order.id)).toEqual({ payment: 'refunded', order: 'refunded' });
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(provider.calls.map((call) => call.idempotencyKey)).toEqual([refund.id]);
    const done = await untilJob(QUEUES.refund, 'completed');
    expect(done.retryCount).toBe(1);
    expect(await eventTypes(order.id)).toEqual(['refund_requested', 'refund_succeeded']);
  }, 120_000);
});

// A worker process of its own, in the state a crash needs: the real refund handler and the real
// library, with a provider that announces each call and never answers it. It is an inline module, so
// no file is added to the product: it imports the product's own code.
function startStuckWorker() {
  const src = path.join(API_DIR, 'src');
  const code = `
    import pino from 'pino';
    const { loadConfig } = await import(${JSON.stringify(`${src}/config/index.ts`)});
    const { createDb } = await import(${JSON.stringify(`${src}/db/client.ts`)});
    const { createWorkerBoss } = await import(${JSON.stringify(`${src}/jobs/boss.ts`)});
    const { registerHandlers } = await import(${JSON.stringify(`${src}/jobs/registry.ts`)});
    const { refundEntry } = await import(${JSON.stringify(`${src}/jobs/handlers/refund.ts`)});
    const config = loadConfig(process.env);
    const db = createDb(config.databaseUrl, { max: 3 });
    const boss = await createWorkerBoss(config);
    await registerHandlers(boss, [{ ...refundEntry, work: { pollingIntervalSeconds: 0.5 } }], {
      db,
      config,
      log: pino({ level: 'silent' }),
      email: { send: async () => {} },
      refund: {
        refund: (input) => {
          console.log('provider called ' + input.idempotencyKey);
          return new Promise(() => {});
        },
      },
    });
    console.log('worker started');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    cwd: API_DIR,
    env: {
      PATH: process.env.PATH ?? '',
      DATABASE_URL: priv.url,
      PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      SUPERVISE_SECONDS: '1',
      LOG_LEVEL: 'silent',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const watchers = new Set<() => void>();
  const onData = (chunk: Buffer) => {
    output += chunk.toString('utf8');
    for (const watcher of [...watchers]) watcher();
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const exited = new Promise<number>((resolve) => {
    child.once('exit', (code, signal) => {
      resolve(code ?? 128 + (signal === 'SIGKILL' ? 9 : 15));
    });
  });
  let hasExited = false;
  void exited.then(() => {
    hasExited = true;
    for (const watcher of [...watchers]) watcher();
  });
  return {
    waitFor(pattern: RegExp, timeoutMs: number) {
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          watchers.delete(check);
          reject(new Error(`no output matching ${pattern} within ${timeoutMs} ms:\n${output}`));
        }, timeoutMs);
        const check = () => {
          const line = output.split('\n').find((candidate) => pattern.test(candidate));
          if (line !== undefined) {
            clearTimeout(timer);
            watchers.delete(check);
            resolve(line);
          } else if (hasExited) {
            clearTimeout(timer);
            watchers.delete(check);
            reject(new Error(`the process exited before ${pattern} appeared:\n${output}`));
          }
        };
        watchers.add(check);
        check();
      });
    },
    async kill(signal: NodeJS.Signals) {
      if (!hasExited) child.kill(signal);
      return exited;
    },
  };
}
