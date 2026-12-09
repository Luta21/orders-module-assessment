import { QUEUES, StartAttemptResponse } from '@orders/shared';
import type { FastifyInstance } from 'fastify';
import { sql, type Kysely } from 'kysely';
import pino from 'pino';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { CustomerRow, Database, OrderRow, ProductRow } from '../../src/db/types.ts';
import { buildApp } from '../../src/http/app.ts';
import {
  createProducerBoss,
  createWorkerBoss,
  ensureQueues,
  installBossSchema,
} from '../../src/jobs/boss.ts';
import { enqueue } from '../../src/jobs/enqueue.ts';
import { registerHandlers } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import type { DeliveryData } from '../../src/modules/simulator/decisions.ts';
import { deliveryEntry } from '../../src/modules/simulator/delivery.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import { jobsOf } from '../support/boss.ts';
import { resetDb } from '../support/db.ts';
import { makeCustomer, makeOrder, makeProduct } from '../support/factories.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { freePort } from '../support/procs.ts';

// I29, end to end (design section 8, "Payment", steps 2 to 4): the simulated bank's decision travels
// through the queue and a real worker to a real listening API, which applies it. A private database,
// because a registered consumer would take the jobs of every other file, and pg-boss owns the
// `pgboss` schema of a database. The retry timings are the test overrides of the configuration, so a
// retry takes about a second. The delivery job itself (status codes, signatures, the timeout) is
// tested against a stub receiver in delivery.test.ts; here the receiver is the application.

const SECRET = 'payment-flow-test-webhook-secret-00';

let priv: PrivateDatabase;
let config: Config;
let port: number;
let db: Kysely<Database>;
let producer: PgBoss;
let worker: PgBoss;
let api: FastifyInstance | undefined;
let customer: CustomerRow;
let product: ProductRow;

beforeAll(async () => {
  priv = await createPrivateDatabase('payflow');
  port = await freePort();
  config = loadConfig({
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: SECRET,
    WEBHOOK_TARGET_URL: `http://127.0.0.1:${port}/api/webhooks/payments`,
    SIMULATOR_ENABLED: 'true',
    LOG_LEVEL: 'silent',
    SUPERVISE_SECONDS: '1',
    JOB_RETRY_BASE_SECONDS: '1',
    JOB_RETRY_MAX_DELAY_SECONDS: '1',
    JOB_RETRY_LIMIT: '8',
    CALL_TIMEOUT_SECONDS: '1',
  });
  db = createDb(priv.url, { max: 6 });
  await migrateToLatest(db);
  await installBossSchema(priv.url);
  producer = await createProducerBoss(config);
  await ensureQueues(producer, config);
  worker = await createWorkerBoss(config);
  await registerHandlers(
    worker,
    // The shipped entry, polling twice a second so a test does not wait on the default.
    [{ ...deliveryEntry, work: { pollingIntervalSeconds: 0.5 } }],
    {
      db,
      config,
      log: pino({ level: 'silent' }),
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    },
  );
}, 120_000);

beforeEach(async () => {
  await resetDb(db);
  await sql`delete from pgboss.job`.execute(db);
  customer = await makeCustomer(db, { email: 'flow-buyer@example.com' });
  product = await makeProduct(db, { inStock: 10 });
  // A new application for each test: a closed one cannot listen again.
  api = buildApp({
    config,
    db,
    boss: producer,
    ports: { payment: new SimulatedPaymentProvider() },
    readiness: async () => {},
    lifecycle: { draining: false },
  });
  await api.ready();
});

afterEach(async () => {
  await api?.close();
  api = undefined;
});

afterAll(async () => {
  await worker.stop({ graceful: false, timeout: 1000 });
  await producer.stop({ graceful: false, timeout: 1000 });
  await db.destroy();
  await priv.drop();
}, 120_000);

// Polls until `check` returns something other than false or undefined. The deadline is generous and
// no assertion depends on how long a retry took.
async function eventually<T>(
  check: () => Promise<T | false | undefined> | T | false | undefined,
  timeoutMs = 40_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function jobRow(id: string): Promise<{ state: string; retryCount: number }> {
  const { rows } = await sql<{ state: string; retry_count: number }>`
    select state::text as state, retry_count from pgboss.job where id = ${id}`.execute(db);
  const row = rows[0];
  if (row === undefined) throw new Error(`job ${id} not found`);
  return { state: row.state, retryCount: row.retry_count };
}

const untilCompleted = (id: string) =>
  eventually(async () => {
    const row = await jobRow(id);
    return row.state === 'completed' ? row : undefined;
  });

// An order the customer is paying: made by the factory, its attempt started through the real route.
async function orderBeingPaid(): Promise<{ order: OrderRow; reference: string }> {
  const order = await makeOrder(db, { customer, lines: [{ product, quantity: 2 }] });
  const response = await api!.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/payment-attempts`,
  });
  expect(response.statusCode, response.body).toBe(201);
  return {
    order,
    reference: StartAttemptResponse.parse(response.json()).attempt.providerReference,
  };
}

// The click on "Approve" or "Decline" of the simulated bank. Returns the id of the delivery job.
async function decide(reference: string, decision: 'approve' | 'decline'): Promise<string> {
  const response = await api!.inject({
    method: 'POST',
    url: `/api/simulator/payments/${reference}/decision`,
    payload: { decision },
  });
  expect(response.statusCode, response.body).toBe(202);
  const jobs = await jobsOf(db, QUEUES.webhookDelivery);
  expect(jobs).toHaveLength(1);
  return jobs[0]!.id;
}

const listen = () => api!.listen({ port, host: '127.0.0.1' });

const orderOf = (id: string) =>
  db.selectFrom('orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const customerNow = () =>
  db.selectFrom('customers').selectAll().where('id', '=', customer.id).executeTakeFirstOrThrow();
const eventTypes = async (orderId: string) =>
  (
    await db
      .selectFrom('order_events')
      .select('type')
      .where('order_id', '=', orderId)
      .orderBy('id')
      .execute()
  ).map((row) => row.type);

describe('I29: a decision reaches the application through the queue and a worker', () => {
  it('survives the application being away: the retries get through once it is back, and the order is paid once', async () => {
    const { order, reference } = await orderBeingPaid();
    const jobId = await decide(reference, 'approve');

    // The application is not listening: the first attempts fail and the library counts them.
    await eventually(async () => ((await jobRow(jobId)).retryCount >= 2 ? true : undefined));
    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'pending', paid_at: null });
    expect((await jobRow(jobId)).state).not.toBe('completed');

    // It comes back on the address the worker was told.
    await listen();
    const done = await untilCompleted(jobId);

    expect(done.retryCount).toBeGreaterThanOrEqual(2);
    expect(await orderOf(order.id)).toMatchObject({
      payment_status: 'paid',
      order_status: 'confirmed',
    });
    expect(await eventTypes(order.id)).toEqual(['payment_attempt_started', 'payment_succeeded']);
    expect(await customerNow()).toMatchObject({ completed_orders_count: 1 });
    const notifications = await db
      .selectFrom('email_notifications')
      .selectAll()
      .where('order_id', '=', order.id)
      .execute();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      status: 'queued',
      to_email: 'flow-buyer@example.com',
    });
    expect(await jobsOf(db, QUEUES.email)).toHaveLength(1);
    expect(await db.selectFrom('webhook_events').selectAll().execute()).toHaveLength(1);
  });

  it('is safe to deliver twice: the same event again changes nothing', async () => {
    const { order, reference } = await orderBeingPaid();
    await listen();
    const jobId = await decide(reference, 'approve');
    await untilCompleted(jobId);
    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'paid' });

    // The queue delivers a job at least once: a second copy of the same event, as after a crash
    // between the answer and the completion.
    const [first] = await jobsOf(db, QUEUES.webhookDelivery);
    const secondId = await db
      .transaction()
      .execute((trx) =>
        enqueue(producer, trx, QUEUES.webhookDelivery, first!.data as unknown as DeliveryData),
      );
    await untilCompleted(secondId);

    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'paid' });
    expect(await customerNow()).toMatchObject({ completed_orders_count: 1 });
    expect(await eventTypes(order.id)).toEqual(['payment_attempt_started', 'payment_succeeded']);
    expect(await jobsOf(db, QUEUES.email)).toHaveLength(1);
    expect(await db.selectFrom('webhook_events').selectAll().execute()).toHaveLength(1);
  });

  it('refunds an approval that came after the deadline and leaves the order alone', async () => {
    const { order, reference } = await orderBeingPaid();
    await listen();
    // The deadline passes before the click. The simulated bank does not look at it (call C7), so the
    // approval is accepted, signed and delivered, and the application refuses to apply it.
    await sql`update orders set expires_at = clock_timestamp() - interval '1 second'
      where id = ${order.id}`.execute(db);
    const jobId = await decide(reference, 'approve');
    await untilCompleted(jobId);

    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'pending', paid_at: null });
    const refunds = await db
      .selectFrom('refunds')
      .selectAll()
      .where('order_id', '=', order.id)
      .execute();
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ kind: 'unapplied_payment', status: 'requested' });
    expect(await jobsOf(db, QUEUES.refund)).toHaveLength(1);
    expect(await eventTypes(order.id)).toEqual(['payment_attempt_started', 'payment_not_applied']);
    expect(await customerNow()).toMatchObject({ completed_orders_count: 0 });
    expect(await jobsOf(db, QUEUES.email)).toEqual([]);
  });

  it('delivers a decline: the attempt fails and the order can be paid again', async () => {
    const { order, reference } = await orderBeingPaid();
    await listen();
    const jobId = await decide(reference, 'decline');
    await untilCompleted(jobId);

    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'pending' });
    expect(await eventTypes(order.id)).toEqual(['payment_attempt_started', 'payment_failed']);
    const again = await api!.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/payment-attempts`,
    });
    expect(again.statusCode, again.body).toBe(201);
  });
});
