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
import type { Database } from '../../src/db/types.ts';
import { buildApp } from '../../src/http/app.ts';
import {
  createProducerBoss,
  createWorkerBoss,
  ensureQueues,
  installBossSchema,
} from '../../src/jobs/boss.ts';
import { enqueue } from '../../src/jobs/enqueue.ts';
import { emailEntry } from '../../src/jobs/handlers/emailConfirmation.ts';
import { emailDlqEntry } from '../../src/jobs/handlers/emailDeadLetter.ts';
import { registerHandlers } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import type { EmailMessage, EmailSender } from '../../src/modules/notifications/ports.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import { resetDb } from '../support/db.ts';
import { TEST_WEBHOOK_SECRET } from '../support/env.ts';
import {
  makeAttempt,
  makeCustomer,
  makeNotification,
  makeOrder,
  makeProduct,
  type NotificationRow,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { postWebhook, signedEvent } from '../support/webhook.ts';

// I14 (the second half), I12, I23 and I13 (design section 13), through the real library: the email
// handlers registered on real pg-boss workers over a private database, with a fake sender, so a retry,
// an exhaustion and a dead-letter hand-off happen the way they do in production, only faster. A
// private database, because a registered consumer takes the jobs of every other file, and pg-boss owns
// the `pgboss` schema of a database. The retry timings are the test overrides of the configuration:
// four attempts (one and three retries) a second apart. No test waits for a fixed time: each polls for
// the state it expects with a deadline.
//
// The SMTP call cut by its timeout (a hung server) is proven in smtpSender.test.ts and is not repeated.
//
// I13 (outbox atomicity), where each clause is proven:
//   - a `send()` that resolves null aborts the payment transaction ...... payment.test.ts, "the outbox
//     is atomic" (the producer nulls)
//   - a `send()` that throws aborts it ................................. the same (the producer throws)
//   - a forced failure at commit leaves no job ........................ payment.test.ts, "keeps no job
//     when the commit itself fails"
//   - a failure forced after the notification row AND the job were written (the event insert is the
//     last write of the payment) leaves no notification, no job, no order change and no dedupe row ..
//     this file, I13

let priv: PrivateDatabase;
let config: Config;
let db: Kysely<Database>;
let producer: PgBoss;

const POLL = { pollingIntervalSeconds: 0.5 };

beforeAll(async () => {
  priv = await createPrivateDatabase('emailwrk');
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

// What a test started and must end whatever happened: workers, applications, a hung sender.
const cleanups: (() => Promise<void> | void)[] = [];
let baseline: Baseline | undefined;

beforeEach(async () => {
  await resetDb(db);
  await sql`delete from pgboss.job`.execute(db);
  baseline = undefined;
});

afterEach(async () => {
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

// A real worker on the private database with the two email entries registered, polling twice a
// second. Stopped by the test's cleanup.
async function startWorker(
  email: EmailSender,
  o: { concurrency?: number; log?: ReturnType<typeof captureLog>['log'] } = {},
): Promise<PgBoss> {
  const boss = await createWorkerBoss(config);
  cleanups.push(() => boss.stop({ graceful: false, timeout: 1000 }));
  const work = {
    ...POLL,
    ...(o.concurrency === undefined ? {} : { localConcurrency: o.concurrency }),
  };
  await registerHandlers(
    boss,
    [
      { ...emailEntry, work },
      { ...emailDlqEntry, work: POLL },
    ],
    {
      db,
      config,
      log: o.log ?? pino({ level: 'silent' }),
      email,
      refund: new ScriptedRefundProvider(),
    },
  );
  return boss;
}

// A sender that takes `delayMs` to answer, so two workers really are busy at the same time.
function slowSender(delayMs: number): EmailSender & { inner: FakeEmailSender } {
  const inner = new FakeEmailSender();
  return {
    inner,
    async send(message: EmailMessage) {
      await sleep(delayMs);
      await inner.send(message);
    },
  };
}

// What a nodemailer refusal looks like.
const smtpError = (responseCode: number, reply: string): Error =>
  Object.assign(new Error(`Command failed: ${reply}`), {
    code: 'EENVELOPE',
    response: reply,
    responseCode,
  });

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

// Rejects with a plain message when `promise` does not settle in time, so a mutation that stops
// the thing from ever happening fails the test where it stands instead of hanging the file.
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: not reached within ${String(ms)} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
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

const jobState = async (id: string): Promise<JobRow> => {
  const { rows } = await sql<{ id: string; state: string; retry_count: number }>`
    select id, state::text as state, retry_count from pgboss.job where id = ${id}`.execute(db);
  const row = rows[0];
  if (row === undefined) throw new Error(`job ${id} not found`);
  return { id: row.id, state: row.state, retryCount: row.retry_count, data: {} };
};

const untilJob = (id: string, wanted: string) =>
  eventually(async () => {
    const row = await jobState(id);
    return row.state === wanted ? row : undefined;
  }, `job ${id} to be ${wanted}`);

const confirmationData = (n: NotificationRow) => ({ notificationId: n.id, orderId: n.order_id });

const sendJob = (queue: QueueName, data: object): Promise<string> =>
  db.transaction().execute((trx) => enqueue(producer, trx, queue, data));

// A paid order with its succeeded attempt and its queued confirmation: what the payment transaction
// leaves behind. The invariant baseline is taken by the caller once every row exists.
async function paidOrderWithNotification(
  o: {
    customer?: Awaited<ReturnType<typeof makeCustomer>>;
    product?: Awaited<ReturnType<typeof makeProduct>>;
    status?: 'queued' | 'sent';
  } = {},
) {
  const customer = o.customer ?? (await makeCustomer(db));
  const product = o.product ?? (await makeProduct(db, { inStock: 500 }));
  const order = await makeOrder(db, {
    customer,
    lines: [{ product, quantity: 1 }],
    paymentStatus: 'paid',
  });
  await makeAttempt(db, order, { status: 'succeeded' });
  const notification = await makeNotification(db, order, { status: o.status ?? 'queued' });
  return { order, notification };
}

const notificationRow = (id: string) =>
  db.selectFrom('email_notifications').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const eventsOf = (orderId: string) =>
  db
    .selectFrom('order_events')
    .select(['type', 'actor', 'data'])
    .where('order_id', '=', orderId)
    .orderBy('id')
    .execute();

const orderStatuses = async (id: string) => {
  const row = await db
    .selectFrom('orders')
    .select(['payment_status', 'order_status'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return { payment: row.payment_status, order: row.order_status };
};

// ---- I14 through the library ---------------------------------------------------------------------------

describe('I14 (through the library): retries, exhaustion and the dead-letter hand-off', () => {
  it('fails twice with a temporary error, is retried by the queue and sends: one message, attempts 3', async () => {
    const { order, notification } = await paidOrderWithNotification();
    baseline = await captureBaseline(db);
    const statusesBefore = await orderStatuses(order.id);
    const email = new FakeEmailSender();
    email.failNext(2, smtpError(421, '421 4.3.2 service not available'));
    const { log, lines } = captureLog();
    await startWorker(email, { log });

    const jobId = await sendJob(QUEUES.email, confirmationData(notification));
    const job = await untilJob(jobId, 'completed');

    expect(job.retryCount).toBe(2);
    expect(email.calls).toBe(3);
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]?.messageId).toBe(`<order-confirmation-${order.id}@orders.local>`);
    expect(email.sent[0]?.to).toBe(notification.to_email);
    const row = await notificationRow(notification.id);
    expect(row).toMatchObject({ status: 'sent', attempts: 3 });
    // the last failure stays on the row as the history of what went wrong
    expect(row.last_error).toMatchObject({ class: 'EENVELOPE', smtpCode: 421 });
    expect((await eventsOf(order.id)).map((e) => e.type)).toEqual(['email_sent']);
    expect(await orderStatuses(order.id)).toEqual(statusesBefore);
    // the worker's log names the notification and says nothing of the address or the reply
    const text = lines.join('\n').toLowerCase();
    expect(text).toContain(notification.id);
    expect(text).not.toContain(notification.to_email.toLowerCase());
    expect(text).not.toContain('service not available');
  });

  it('a temporary failure that never ends exhausts the retries, reaches the dead-letter handler and marks the notification dead', async () => {
    const { order, notification } = await paidOrderWithNotification();
    baseline = await captureBaseline(db);
    const statusesBefore = await orderStatuses(order.id);
    const email = new FakeEmailSender();
    email.failAlways(smtpError(451, '451 4.3.0 try again later'));
    await startWorker(email);

    const data = confirmationData(notification);
    const jobId = await sendJob(QUEUES.email, data);
    await untilJob(jobId, 'failed');
    // the library hands the exhausted job to the dead-letter queue, whose handler marks the row
    const dead = await eventually(async () => {
      const row = await notificationRow(notification.id);
      return row.status === 'dead' ? row : undefined;
    }, 'the notification to be dead');

    // one attempt and three retries: the budget of the test configuration
    expect(email.calls).toBe(4);
    expect(email.sent).toEqual([]);
    expect(dead.attempts).toBe(4);
    expect(dead.last_error).toMatchObject({ class: 'EENVELOPE', smtpCode: 451 });
    expect(dead.sent_at).toBeNull();
    const events = await eventsOf(order.id);
    expect(events).toEqual([
      {
        type: 'email_dead',
        actor: 'system',
        data: { notificationId: notification.id, reason: 'retries_exhausted' },
      },
    ]);
    expect(await orderStatuses(order.id)).toEqual(statusesBefore);
    // the dead-letter queue got a copy of the original job's data (PB-8) and its job completed
    const dlq = await eventually(async () => {
      const jobs = await jobsIn(QUEUES.emailDlq);
      return jobs.length === 1 && jobs[0]?.state === 'completed' ? jobs : undefined;
    }, 'the dead-letter job to complete');
    expect(dlq[0]?.data).toEqual(data);
    expect((await jobState(jobId)).retryCount).toBe(3);
  });

  it('a permanent refusal marks the notification dead at once: the job completes, nothing is retried, nothing reaches the dead-letter queue', async () => {
    const { order, notification } = await paidOrderWithNotification();
    baseline = await captureBaseline(db);
    const email = new FakeEmailSender();
    email.failNext(1, smtpError(550, '550 5.1.1 mailbox unavailable'));
    await startWorker(email);

    const jobId = await sendJob(QUEUES.email, confirmationData(notification));
    const job = await untilJob(jobId, 'completed');

    expect(job.retryCount).toBe(0);
    expect(email.calls).toBe(1);
    expect(await notificationRow(notification.id)).toMatchObject({ status: 'dead', attempts: 1 });
    expect((await eventsOf(order.id)).map((e) => e.data)).toEqual([
      { notificationId: notification.id, reason: 'permanent' },
    ]);
    expect(await jobsIn(QUEUES.emailDlq)).toEqual([]);
  });

  it('a redelivered job for a notification that is already sent completes without sending', async () => {
    const { order, notification } = await paidOrderWithNotification({ status: 'sent' });
    baseline = await captureBaseline(db);
    const rowBefore = await notificationRow(notification.id);
    const email = new FakeEmailSender();
    await startWorker(email);

    const jobId = await sendJob(QUEUES.email, confirmationData(notification));
    await untilJob(jobId, 'completed');

    expect(email.calls).toBe(0);
    expect(await notificationRow(notification.id)).toEqual(rowBefore);
    expect(await eventsOf(order.id)).toEqual([]);
  });

  it('a late dead-letter delivery for a sent notification completes and changes nothing', async () => {
    const { order, notification } = await paidOrderWithNotification({ status: 'sent' });
    baseline = await captureBaseline(db);
    const rowBefore = await notificationRow(notification.id);
    await startWorker(new FakeEmailSender());

    const jobId = await sendJob(QUEUES.emailDlq, confirmationData(notification));
    await untilJob(jobId, 'completed');

    expect(await notificationRow(notification.id)).toEqual(rowBefore);
    expect(await eventsOf(order.id)).toEqual([]);
  });

  it('a job that is not a confirmation job is completed once, not retried, and touches nothing', async () => {
    const { order, notification } = await paidOrderWithNotification();
    baseline = await captureBaseline(db);
    const email = new FakeEmailSender();
    const { log, lines } = captureLog();
    await startWorker(email, { log });

    const jobId = await sendJob(QUEUES.email, {
      notificationId: 'not-a-uuid',
      secret: 'secret-ish',
    });
    const job = await untilJob(jobId, 'completed');

    expect(job.retryCount).toBe(0);
    expect(email.calls).toBe(0);
    expect(await notificationRow(notification.id)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(await eventsOf(order.id)).toEqual([]);
    const text = lines.join('\n');
    expect(text).toContain(jobId);
    expect(text).not.toContain('secret-ish');
    expect(text).not.toContain('not-a-uuid');
  });
});

// ---- I12: two workers ---------------------------------------------------------------------------------

describe('I12: two workers', () => {
  it('50 notifications and 50 jobs: each is sent exactly once, no job is worked by both, and both workers took part', async () => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db, { inStock: 500 });
    const notifications: NotificationRow[] = [];
    for (let i = 0; i < 50; i += 1) {
      notifications.push((await paidOrderWithNotification({ customer, product })).notification);
    }
    baseline = await captureBaseline(db);

    const a = slowSender(60);
    const b = slowSender(60);
    await startWorker(a, { concurrency: 3 });
    await startWorker(b, { concurrency: 3 });
    await db.transaction().execute(async (trx) => {
      for (const notification of notifications) {
        await enqueue(producer, trx, QUEUES.email, confirmationData(notification));
      }
    });

    await eventually(async () => {
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from email_notifications where status = 'sent'`.execute(db);
      return rows[0]?.n === 50 ? true : undefined;
    }, 'all 50 notifications to be sent');
    await eventually(async () => {
      const jobs = await jobsIn(QUEUES.email);
      return jobs.length === 50 && jobs.every((job) => job.state === 'completed')
        ? true
        : undefined;
    }, 'all 50 jobs to complete');

    const idsA = a.inner.sent.map((m) => m.messageId);
    const idsB = b.inner.sent.map((m) => m.messageId);
    // both workers worked, and what they sent does not overlap
    expect(idsA.length).toBeGreaterThan(0);
    expect(idsB.length).toBeGreaterThan(0);
    expect(idsA.filter((id) => idsB.includes(id))).toEqual([]);
    expect(new Set([...idsA, ...idsB]).size).toBe(50);
    expect(a.inner.calls + b.inner.calls).toBe(50);

    const rows = await db.selectFrom('email_notifications').selectAll().execute();
    expect(rows).toHaveLength(50);
    for (const row of rows) {
      expect(row.status).toBe('sent');
      expect(row.attempts).toBe(1);
      expect(row.message_id).toBe(`<order-confirmation-${row.order_id}@orders.local>`);
    }
    const { rows: counted } = await sql<{ n: number }>`
      select count(*)::int as n from order_events where type = 'email_sent'`.execute(db);
    expect(counted[0]?.n).toBe(50);
  });

  it('two jobs for one notification worked by two workers at once: both may send (the documented limit), only one write and one event happen', async () => {
    const { order, notification } = await paidOrderWithNotification();
    baseline = await captureBaseline(db);
    const a = new FakeEmailSender();
    const b = new FakeEmailSender();
    const holdA = a.hangUntilReleased();
    const holdB = b.hangUntilReleased();
    cleanups.push(() => {
      holdA.release();
      holdB.release();
    });
    await startWorker(a);
    await startWorker(b);

    const first = await sendJob(QUEUES.email, confirmationData(notification));
    const second = await sendJob(QUEUES.email, confirmationData(notification));
    // each worker holds one of the jobs inside the send: both read a queued row before either wrote
    await within(
      Promise.all([holdA.entered, holdB.entered]),
      20_000,
      'both workers to reach their sender',
    );
    expect(await notificationRow(notification.id)).toMatchObject({ status: 'queued', attempts: 0 });
    holdA.release();
    holdB.release();
    await untilJob(first, 'completed');
    await untilJob(second, 'completed');

    // two copies left (at-least-once), and they are the same message
    expect(a.calls + b.calls).toBe(2);
    const ids = [...a.sent, ...b.sent].map((m) => m.messageId);
    expect(ids).toEqual([
      `<order-confirmation-${order.id}@orders.local>`,
      `<order-confirmation-${order.id}@orders.local>`,
    ]);
    // but the notification was written once and the trail says so once
    expect(await notificationRow(notification.id)).toMatchObject({ status: 'sent', attempts: 1 });
    expect((await eventsOf(order.id)).map((e) => e.type)).toEqual(['email_sent']);
  });
});

// ---- the application, for I23 and I13 ---------------------------------------------------------------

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

// An order the customer is paying: made by the factory, its attempt started through the real route.
async function orderBeingPaid(api: FastifyInstance) {
  const customer = await makeCustomer(db, { email: 'buyer@example.com' });
  const product = await makeProduct(db, { inStock: 10 });
  const order = await makeOrder(db, { customer, lines: [{ product, quantity: 2 }] });
  const response = await api.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/payment-attempts`,
  });
  expect(response.statusCode, response.body).toBe(201);
  const { attempt } = StartAttemptResponse.parse(response.json());
  return { order, attempt, customer };
}

const paymentEvent = (attempt: {
  providerReference: string;
  amountMinor: number;
  currency: 'GBP' | 'EUR';
}) =>
  signedEvent({
    providerReference: attempt.providerReference,
    amountMinor: attempt.amountMinor,
    currency: attempt.currency,
  });

// ---- I23: email never delays payment ----------------------------------------------------------------

describe('I23: a sender that hangs forever does not delay or change the payment', () => {
  it('the payment request is answered while the worker is stuck in the send, and the email goes out once the sender is released', async () => {
    const api = await startApi();
    const { order, attempt } = await orderBeingPaid(api);
    baseline = await captureBaseline(db);
    const email = new FakeEmailSender();
    const hold = email.hangUntilReleased();
    // always let the call go: a worker left inside a send would keep its job and its connection
    cleanups.push(() => hold.release());
    await startWorker(email);

    // The request has a deadline of its own, so a payment that waited for the sender fails here with
    // a plain message instead of hanging the file.
    const answered = await Promise.race([
      postWebhook(api, paymentEvent(attempt)),
      sleep(5_000).then(() => 'the payment request waited for the sender'),
    ]);
    if (typeof answered === 'string') throw new Error(answered);
    expect(answered.statusCode, answered.body).toBe(200);
    expect(answered.json<{ result: string }>().result).toBe('applied');
    expect(await orderStatuses(order.id)).toEqual({ payment: 'paid', order: 'confirmed' });

    // Only now: the worker takes the job and is stuck inside the send. The request cannot have waited
    // for it, because the sender had not even been called when the answer came (or, if the worker was
    // faster, it is still held).
    await within(hold.entered, 20_000, 'the worker to reach the sender');
    expect(
      await notificationRow(
        (await db.selectFrom('email_notifications').select('id').executeTakeFirstOrThrow()).id,
      ),
    ).toMatchObject({ status: 'queued', attempts: 0 });
    const [job] = await jobsIn(QUEUES.email);
    expect(job?.state).toBe('active');
    expect(await orderStatuses(order.id)).toEqual({ payment: 'paid', order: 'confirmed' });

    hold.release();
    const sent = await eventually(async () => {
      const row = await db.selectFrom('email_notifications').selectAll().executeTakeFirstOrThrow();
      return row.status === 'sent' ? row : undefined;
    }, 'the notification to be sent after the release');
    expect(sent).toMatchObject({ attempts: 1, to_email: 'buyer@example.com' });
    expect(email.sent).toHaveLength(1);
    expect(await orderStatuses(order.id)).toEqual({ payment: 'paid', order: 'confirmed' });
  });

  it('a sender that always fails does not change the payment either: the order stays paid while the email is retried and then dead', async () => {
    const api = await startApi();
    const { order, attempt } = await orderBeingPaid(api);
    baseline = await captureBaseline(db);
    const email = new FakeEmailSender();
    email.failAlways(smtpError(451, '451 4.3.0 try again later'));
    await startWorker(email);

    const answered = await postWebhook(api, paymentEvent(attempt));
    expect(answered.statusCode, answered.body).toBe(200);

    await eventually(async () => {
      const row = await db.selectFrom('email_notifications').selectAll().executeTakeFirstOrThrow();
      return row.status === 'dead' ? row : undefined;
    }, 'the notification to be dead');
    // the order is what the payment made it, whatever happened to the email
    expect(await orderStatuses(order.id)).toEqual({ payment: 'paid', order: 'confirmed' });
    const attempts = await db.selectFrom('payment_attempts').select('status').execute();
    expect(attempts.map((row) => row.status)).toEqual(['succeeded']);
    expect((await eventsOf(order.id)).map((e) => e.type)).toEqual([
      'payment_attempt_started',
      'payment_succeeded',
      'email_dead',
    ]);
  });
});

// ---- I13: the job and the payment stand or fall together --------------------------------------------

describe('I13: outbox atomicity, the part not covered by payment.test.ts', () => {
  it('a failure after the notification row and the job were written rolls back the payment, the row, the job and the dedupe row', async () => {
    const api = await startApi();
    const { order, attempt, customer } = await orderBeingPaid(api);
    baseline = await captureBaseline(db);
    const event = paymentEvent(attempt);

    // The event of a successful payment is the last write of the transaction, after the order, the
    // attempt, the customer, the notification and the job. A trigger that refuses it fails the
    // payment at the latest possible point before the commit.
    await sql`
      create function refuse_success_event() returns trigger language plpgsql as $$
      begin
        if new.type = 'payment_succeeded' then
          raise exception 'success event refused';
        end if;
        return new;
      end $$`.execute(db);
    await sql`
      create trigger refuse_success_event before insert on order_events
      for each row execute function refuse_success_event()`.execute(db);
    try {
      const failed = await postWebhook(api, event);
      expect(failed.statusCode, failed.body).toBe(500);
      expect(failed.json<{ code: string }>().code).toBe('internal_error');

      expect(
        await db
          .selectFrom('orders')
          .select(['payment_status', 'order_status', 'paid_at'])
          .where('id', '=', order.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        payment_status: 'pending',
        order_status: 'pending',
        paid_at: null,
      });
      expect(
        (await db.selectFrom('payment_attempts').select('status').execute()).map((r) => r.status),
      ).toEqual(['initiated']);
      expect(await db.selectFrom('email_notifications').selectAll().execute()).toEqual([]);
      expect(await db.selectFrom('webhook_events').selectAll().execute()).toEqual([]);
      expect(
        (
          await db
            .selectFrom('customers')
            .select('completed_orders_count')
            .where('id', '=', customer.id)
            .executeTakeFirstOrThrow()
        ).completed_orders_count,
      ).toBe(0);
      // a job written outside the payment's transaction would still be here, in any state
      expect(await jobsIn(QUEUES.email)).toEqual([]);
      expect((await eventsOf(order.id)).map((e) => e.type)).toEqual(['payment_attempt_started']);
    } finally {
      await sql`drop trigger refuse_success_event on order_events`.execute(db);
      await sql`drop function refuse_success_event()`.execute(db);
    }

    // Nothing of the failed try is left: the same event, delivered again, applies, with one job.
    const again = await postWebhook(api, event);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json<{ result: string }>().result).toBe('applied');
    expect(await jobsIn(QUEUES.email)).toHaveLength(1);
    expect(await db.selectFrom('email_notifications').selectAll().execute()).toHaveLength(1);
  });
});
