import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import pino from 'pino';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/types.ts';
import { createProducerBoss, ensureQueues, installBossSchema } from '../../src/jobs/boss.ts';
import { enqueue } from '../../src/jobs/enqueue.ts';
import { sendConfirmationEmail } from '../../src/jobs/handlers/emailConfirmation.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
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
import type { Mailpit } from '../support/mailpit.ts';
import { startMailpit } from '../support/mailpit.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { spawnProcess, type SpawnedProcess } from '../support/procs.ts';

// I16 (design section 13): a worker that dies with an email job in flight does not lose the email,
// and the email is not sent twice unless the crash fell between the send and the write that records
// it. The recovery is the library's (a killed worker stops refreshing its job's heartbeat, and a
// supervising worker puts the job back), so the proof is end to end, with no seam in production
// code: the first worker is the real `src/worker.ts`, stuck inside the SMTP dialogue of a server
// that accepts the connection and never answers, killed with SIGKILL; the second is the real
// `src/worker.ts` pointed at a real Mailpit. The heartbeat of the email queue is lowered to its
// minimum (10 s) in the private database, and both workers supervise every second, so the file does
// not take the 30 s heartbeat and the minute of the default monitor pass (PB-10).
//
// The crash after the send, which is the documented at-least-once limit, cannot be hit by timing a
// kill: the instant between the SMTP reply and the `sent` write is microseconds wide. It is made
// deterministic instead: a trigger refuses the `sent` write, so the first call throws after the
// message has left, and the second call (what the library's retry is) sends the same message again
// under the same Message-ID.

let priv: PrivateDatabase;
let config: Config;
let db: Kysely<Database>;
let producer: PgBoss;
let mailpit: Mailpit;

const WORKER = path.resolve(import.meta.dirname, '../../src/worker.ts');

// The Message-ID of design section 8, written out here and not taken from the code under test: one
// per order, so a message sent twice is recognisable as the same message.
const messageIdFor = (orderId: string): string => `<order-confirmation-${orderId}@orders.local>`;

beforeAll(async () => {
  priv = await createPrivateDatabase('emailcrash');
  // The retry timings are test overrides: the recovered job waits one second, not half a minute,
  // before a worker may take it (the recovery counts as a retry).
  config = loadConfig({
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    LOG_LEVEL: 'silent',
    SUPERVISE_SECONDS: '1',
    JOB_RETRY_BASE_SECONDS: '1',
    JOB_RETRY_MAX_DELAY_SECONDS: '1',
    JOB_RETRY_LIMIT: '3',
  });
  db = createDb(priv.url, { max: 6 });
  await migrateToLatest(db);
  await installBossSchema(priv.url);
  producer = await createProducerBoss(config);
  await ensureQueues(producer, config);
  // The library's minimum heartbeat. updateQueue is how a changed option reaches an existing queue.
  await producer.updateQueue(QUEUES.email, { heartbeatSeconds: 10 });
  mailpit = await startMailpit();
}, 180_000);

afterAll(async () => {
  await mailpit.stop();
  await producer.stop({ graceful: false, timeout: 1000 });
  await db.destroy();
  await priv.drop();
}, 120_000);

// What a test started and must end whatever happened: the worker processes and the hold server.
const cleanups: (() => Promise<void> | void)[] = [];
let baseline: Baseline | undefined;

beforeEach(async () => {
  await resetDb(db);
  await sql`delete from pgboss.job`.execute(db);
  await mailpit.setChaos({});
  await mailpit.clear();
  baseline = undefined;
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  if (baseline) await assertInvariants(db, baseline);
});

// ---- helpers -----------------------------------------------------------------------------------------

async function eventually<T>(
  check: () => Promise<T | false | undefined> | T | false | undefined,
  what: string,
  timeoutMs = 40_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not reached within ${timeoutMs} ms`);
    await sleep(200);
  }
}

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

// An SMTP server that accepts the connection and never says a word: the client is inside the
// dialogue, waiting for the greeting, and no message has left.
async function startHoldServer() {
  const sockets = new Set<net.Socket>();
  const connected = Promise.withResolvers<void>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    connected.resolve();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port was assigned');
  const hold = {
    port: address.port,
    connected: connected.promise,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  cleanups.push(() => hold.close());
  return hold;
}

// The real worker entrypoint on the private database, sending to the SMTP server given. Ended by the
// test's cleanup: SIGTERM, and the helper kills a process that has not stopped after 30 s.
async function startWorker(smtp: { host: string; port: number }): Promise<SpawnedProcess> {
  const proc = await spawnProcess(WORKER, {
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    SUPERVISE_SECONDS: '1',
    SMTP_HOST: smtp.host,
    SMTP_PORT: String(smtp.port),
    LOG_LEVEL: 'info',
  });
  cleanups.push(() => void proc.stop('SIGTERM'));
  await proc.waitForLog(/worker started/, 20_000);
  return proc;
}

// A paid order with its succeeded attempt and its confirmation notification: what the payment
// transaction leaves behind. The invariant baseline is taken once every row exists.
async function paidOrderWithNotification(status: 'queued' | 'sent' = 'queued') {
  const customer = await makeCustomer(db);
  const product = await makeProduct(db, { inStock: 500 });
  const order = await makeOrder(db, {
    customer,
    lines: [{ product, quantity: 1 }],
    paymentStatus: 'paid',
  });
  await makeAttempt(db, order, { status: 'succeeded' });
  const notification = await makeNotification(db, order, { status });
  baseline = await captureBaseline(db);
  return { customer, order, notification };
}

const confirmationData = (n: NotificationRow) => ({ notificationId: n.id, orderId: n.order_id });

const sendJob = (data: object): Promise<string> =>
  db.transaction().execute((trx) => enqueue(producer, trx, QUEUES.email, data));

const notificationRow = (id: string) =>
  db.selectFrom('email_notifications').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const eventsOf = (orderId: string) =>
  db
    .selectFrom('order_events')
    .select(['type', 'actor', 'data'])
    .where('order_id', '=', orderId)
    .orderBy('id')
    .execute();

async function jobRow(id: string) {
  const { rows } = await sql<{ state: string; retry_count: number }>`
    select state::text as state, retry_count from pgboss.job where id = ${id}`.execute(db);
  const row = rows[0];
  if (row === undefined) throw new Error(`job ${id} not found`);
  return { state: row.state, retryCount: row.retry_count };
}

// ---- I16 ----------------------------------------------------------------------------------------------

describe('I16: a worker killed with an email job in flight', () => {
  it('its job is recovered by another worker and the email is sent once, with the same Message-ID', async () => {
    const { customer, order, notification } = await paidOrderWithNotification();
    const jobId = await sendJob(confirmationData(notification));

    // Worker 1 takes the job and is inside the SMTP dialogue: the test waits for the connection
    // to arrive at the server that never answers, not for a time.
    const hold = await startHoldServer();
    const worker1 = await startWorker({ host: '127.0.0.1', port: hold.port });
    await within(hold.connected, 30_000, 'worker 1 to reach the SMTP server');

    // The crash. SIGKILL gives the process no chance to hand the job back, and the exit code says
    // it died of the signal (128 + 9).
    expect(await worker1.stop('SIGKILL')).toBe(137);
    await hold.close();

    // Nothing was sent and nothing was recorded: the row is as the payment left it, and the job is
    // still `active`, held by a worker that no longer exists, until its heartbeat runs out.
    expect(await notificationRow(notification.id)).toMatchObject({
      status: 'queued',
      attempts: 0,
      sent_at: null,
    });
    expect((await jobRow(jobId)).state).toBe('active');
    expect(await mailpit.messages()).toEqual([]);

    // Worker 2 supervises; it finds the dead worker's job, puts it back, and sends it.
    await startWorker({ host: mailpit.smtpHost, port: mailpit.smtpPort });
    await eventually(
      async () => (await notificationRow(notification.id)).status === 'sent' || undefined,
      'the recovered notification to be sent',
    );

    // Exactly one message, under the id the order derives, to the address stored on the notification.
    const messageId = messageIdFor(order.id);
    const found = await mailpit.byMessageId(messageId);
    expect(found).toHaveLength(1);
    expect(found[0]?.To.map((to) => to.Address)).toEqual([customer.email]);
    expect(await mailpit.messages()).toHaveLength(1);

    // The killed attempt recorded no outcome, so the one attempt on record is the one that sent.
    const row = await notificationRow(notification.id);
    expect(row.attempts).toBe(1);
    expect(row.message_id).toBe(messageId);
    expect(row.last_error).toBeNull();
    expect((await eventsOf(order.id)).map((event) => event.type)).toEqual(['email_sent']);

    // The same job, taken a second time: recovery used one retry, and the job ended completed.
    await eventually(
      async () => (await jobRow(jobId)).state === 'completed' || undefined,
      'the recovered job to complete',
    );
    expect(await jobRow(jobId)).toEqual({ state: 'completed', retryCount: 1 });
  }, 120_000);

  it('a job recovered after the crash that fell after the sent write finds the notification sent and sends nothing', async () => {
    // The other side of the crash: the worker died after it recorded the send but before the library
    // marked the job done, so the job comes back for a notification that is already `sent`. To the
    // handler a recovered job is any job, so the job is simply queued for a sent row.
    const { order, notification } = await paidOrderWithNotification('sent');
    const before = await notificationRow(notification.id);
    const jobId = await sendJob(confirmationData(notification));

    await startWorker({ host: mailpit.smtpHost, port: mailpit.smtpPort });
    await eventually(
      async () => (await jobRow(jobId)).state === 'completed' || undefined,
      'the job to complete',
    );

    expect(await mailpit.messages()).toEqual([]);
    expect(await notificationRow(notification.id)).toEqual(before);
    expect(await eventsOf(order.id)).toEqual([]);
  }, 90_000);

  it('a crash between the send and the sent write sends a second copy with the same Message-ID, and the row ends sent', async () => {
    // The documented at-least-once limit (design section 8): the SMTP reply came back, the process
    // died before it could write `sent`, and the library gives the job to another worker. The write
    // is refused here by a trigger instead of the process being killed at an instant nobody can hit.
    // The notification is `queued` both times, so the handler has no way to know the first copy left.
    const { order, notification } = await paidOrderWithNotification();
    const sender = new FakeEmailSender();
    const context = {
      db,
      config,
      log: pino({ level: 'silent' }),
      email: sender,
      refund: new ScriptedRefundProvider(),
    };
    await sql`
      create function refuse_sent_write() returns trigger language plpgsql as $$
      begin
        raise exception 'the sent write was refused';
      end $$`.execute(db);
    await sql`
      create trigger refuse_sent_write before update on email_notifications
      for each row when (new.status = 'sent') execute function refuse_sent_write()`.execute(db);
    try {
      await expect(sendConfirmationEmail(context, notification.id)).rejects.toThrow(
        /the sent write was refused/,
      );
    } finally {
      await sql`drop trigger refuse_sent_write on email_notifications`.execute(db);
      await sql`drop function refuse_sent_write()`.execute(db);
    }

    // The first copy left, and nothing records it.
    expect(sender.sent).toHaveLength(1);
    expect(await notificationRow(notification.id)).toMatchObject({
      status: 'queued',
      attempts: 0,
      sent_at: null,
      message_id: null,
    });
    expect(await eventsOf(order.id)).toEqual([]);

    // The retry: the second copy, the same Message-ID, and now the row says so.
    expect(await sendConfirmationEmail(context, notification.id)).toBe('sent');
    expect(sender.sent).toHaveLength(2);
    expect(sender.sent[1]?.messageId).toBe(messageIdFor(order.id));
    expect(sender.sent[1]?.messageId).toBe(sender.sent[0]?.messageId);
    expect(sender.sent[1]?.to).toBe(sender.sent[0]?.to);
    expect(sender.sent[1]?.subject).toBe(sender.sent[0]?.subject);
    expect(sender.sent[1]?.text).toBe(sender.sent[0]?.text);
    const row = await notificationRow(notification.id);
    expect(row).toMatchObject({ status: 'sent', attempts: 1, message_id: messageIdFor(order.id) });
    expect(row.sent_at).not.toBeNull();
    expect((await eventsOf(order.id)).map((event) => event.type)).toEqual(['email_sent']);

    // A third delivery is the guard's job, not the documented limit: it sends nothing.
    expect(await sendConfirmationEmail(context, notification.id)).toBe('skipped');
    expect(sender.sent).toHaveLength(2);
  });
});
