import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES, StartAttemptResponse } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/types.ts';
import { createProducerBoss, ensureQueues, installBossSchema } from '../../src/jobs/boss.ts';
import { enqueue } from '../../src/jobs/enqueue.ts';
import { lockOrder } from '../../src/modules/orders/lock.ts';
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
import { waitForLockWait } from '../support/locks.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { freePort, spawnProcess, type SpawnedProcess } from '../support/procs.ts';
import { holdTransaction } from '../support/webhook.ts';

// I26 (design section 13, "Lifecycle" of section 14): SIGTERM is a graceful shutdown in both
// processes, proven on the real entrypoints.
//
// The worker holds an email job whose SMTP call never gets an answer. Two ways out are shown, because
// the design has two: the call ends by its own timeout while the worker waits for it (the job goes back
// to the queue with the failure recorded), and the call outlasts the stop timeout (20 s of the 25 s
// grace period), when the library aborts the job and gives it back. In both the process exits 0 inside
// the grace period, the job is never left `active`, and the notification is still `queued`: nothing
// is lost and nothing is sent. The call timeout is the test override CALL_TIMEOUT_SECONDS.
//
// The API holds a request in flight, made slow by a lock the test keeps on the order it needs. It
// answers 503 on readiness while draining and keeps listening for the drain delay (3 s), then stops
// accepting connections, lets the request finish with its normal answer, and exits 0.

let priv: PrivateDatabase;
let config: Config;
let db: Kysely<Database>;
// A pool of its own for the transactions a test holds open.
let holderDb: Kysely<Database>;
let producer: PgBoss;

const WORKER = path.resolve(import.meta.dirname, '../../src/worker.ts');
const SERVER = path.resolve(import.meta.dirname, '../../src/server.ts');
// Design section 14: the time from the first signal to the exit.
const GRACE_MS = 25_000;

beforeAll(async () => {
  priv = await createPrivateDatabase('shutdown');
  config = loadConfig({
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    LOG_LEVEL: 'silent',
  });
  db = createDb(priv.url, { max: 6 });
  holderDb = createDb(priv.url, { max: 2 });
  await migrateToLatest(db);
  await installBossSchema(priv.url);
  producer = await createProducerBoss(config);
  await ensureQueues(producer, config);
}, 120_000);

afterAll(async () => {
  await producer.stop({ graceful: false, timeout: 1000 });
  await holderDb.destroy();
  await db.destroy();
  await priv.drop();
}, 120_000);

// What a test started and must end whatever happened: processes, the hold server, a held lock.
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

// An SMTP server that accepts the connection and never says a word.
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
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: address.port, connected: connected.promise };
}

// A process the cleanup ends: SIGTERM, and `stop` kills one that has not stopped after 30 s.
function track(proc: SpawnedProcess): SpawnedProcess {
  cleanups.push(() => void proc.stop('SIGTERM'));
  return proc;
}

async function startWorker(o: { smtpPort: number; callTimeoutSeconds: number }) {
  const proc = track(
    await spawnProcess(WORKER, {
      DATABASE_URL: priv.url,
      PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      SUPERVISE_SECONDS: '1',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(o.smtpPort),
      CALL_TIMEOUT_SECONDS: String(o.callTimeoutSeconds),
      LOG_LEVEL: 'info',
    }),
  );
  await proc.waitForLog(/worker started/, 20_000);
  return proc;
}

async function paidOrderWithNotification() {
  const customer = await makeCustomer(db);
  const product = await makeProduct(db, { inStock: 500 });
  const order = await makeOrder(db, {
    customer,
    lines: [{ product, quantity: 1 }],
    paymentStatus: 'paid',
  });
  await makeAttempt(db, order, { status: 'succeeded' });
  const notification = await makeNotification(db, order, { status: 'queued' });
  baseline = await captureBaseline(db);
  return { order, notification };
}

const confirmationData = (n: NotificationRow) => ({ notificationId: n.id, orderId: n.order_id });

const sendJob = (data: object): Promise<string> =>
  db.transaction().execute((trx) => enqueue(producer, trx, QUEUES.email, data));

const notificationRow = (id: string) =>
  db.selectFrom('email_notifications').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const eventTypes = async (orderId: string) =>
  (
    await db
      .selectFrom('order_events')
      .select('type')
      .where('order_id', '=', orderId)
      .orderBy('id')
      .execute()
  ).map((event) => event.type);

async function jobRow(id: string) {
  const { rows } = await sql<{ state: string; retry_count: number }>`
    select state::text as state, retry_count from pgboss.job where id = ${id}`.execute(db);
  const row = rows[0];
  if (row === undefined) throw new Error(`job ${id} not found`);
  return { state: row.state, retryCount: row.retry_count };
}

const get = (port: number, route: string): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(5000) });

// ---- I26, the worker -----------------------------------------------------------------------------------

describe('I26: SIGTERM to a worker holding an email job', () => {
  it('waits for the SMTP call to end, exits 0 inside the grace period, and leaves the job claimable and the notification queued', async () => {
    const { order, notification } = await paidOrderWithNotification();
    const jobId = await sendJob(confirmationData(notification));
    const hold = await startHoldServer();
    // The call ends by its own timeout, well inside the stop timeout.
    const worker = await startWorker({ smtpPort: hold.port, callTimeoutSeconds: 4 });
    await within(hold.connected, 30_000, 'the worker to reach the SMTP server');

    const signalled = performance.now();
    const code = await worker.stop('SIGTERM');
    const elapsedMs = performance.now() - signalled;

    expect(code).toBe(0);
    expect(elapsedMs).toBeLessThan(GRACE_MS);
    expect(worker.output()).toContain('received SIGTERM, shutting down');
    expect(worker.output()).not.toContain('exceeded the grace period');

    // Never left `active`: the handler's failure was recorded and the library put the job back.
    const job = await jobRow(jobId);
    expect(job.state).toBe('retry');
    // The library counts a retry when the job is taken again, which no worker has done yet.
    expect(job.retryCount).toBe(0);
    // Nothing was lost and nothing was sent: the row is still `queued`, with the failed call counted.
    const row = await notificationRow(notification.id);
    expect(row).toMatchObject({ status: 'queued', attempts: 1, sent_at: null, message_id: null });
    expect(await eventTypes(order.id)).toEqual([]);
  }, 90_000);

  it('a call that outlasts the stop timeout is aborted at 20 s: exit 0 inside the grace period and the job goes back to the queue', async () => {
    const { order, notification } = await paidOrderWithNotification();
    const jobId = await sendJob(confirmationData(notification));
    const hold = await startHoldServer();
    // The call would run for a minute: only the stop timeout can end it.
    const worker = await startWorker({ smtpPort: hold.port, callTimeoutSeconds: 60 });
    await within(hold.connected, 30_000, 'the worker to reach the SMTP server');

    const signalled = performance.now();
    const code = await worker.stop('SIGTERM');
    const elapsedMs = performance.now() - signalled;

    expect(code).toBe(0);
    expect(elapsedMs).toBeLessThan(GRACE_MS);
    expect(worker.output()).not.toContain('exceeded the grace period');

    const job = await jobRow(jobId);
    expect(job.state).toBe('retry');
    // The handler never finished, so nothing about the attempt was recorded.
    const row = await notificationRow(notification.id);
    expect(row).toMatchObject({
      status: 'queued',
      attempts: 0,
      last_error: null,
      sent_at: null,
      message_id: null,
    });
    expect(await eventTypes(order.id)).toEqual([]);
  }, 90_000);
});

// ---- I26, the API --------------------------------------------------------------------------------------

describe('I26: SIGTERM to the API with a request in flight', () => {
  it('drains with 503 on readiness, stops accepting connections after the drain delay, lets the request finish, and exits 0', async () => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db, { inStock: 500 });
    const order = await makeOrder(db, { customer, lines: [{ product, quantity: 1 }] });
    baseline = await captureBaseline(db);

    const port = await freePort();
    const api = track(
      await spawnProcess(SERVER, {
        DATABASE_URL: priv.url,
        PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
        API_PORT: String(port),
        LOG_LEVEL: 'info',
      }),
    );
    await api.waitForLog(/api listening/, 15_000);
    for (const deadline = Date.now() + 20_000; ; await sleep(100)) {
      if ((await get(port, '/api/health/ready')).status === 200) break;
      if (Date.now() > deadline) throw new Error('the API did not become ready');
    }

    // A request that cannot finish: starting a payment attempt locks the order, and the test holds it.
    let holder: Awaited<ReturnType<typeof holdTransaction>> | undefined = await holdTransaction(
      holderDb,
      async (trx) => {
        await lockOrder(trx, order.id);
      },
    );
    cleanups.push(() => holder?.release('rollback'));
    let settled = false;
    const inFlight = fetch(`http://127.0.0.1:${port}/api/orders/${order.id}/payment-attempts`, {
      method: 'POST',
      signal: AbortSignal.timeout(60_000),
    });
    void inFlight.then(
      () => (settled = true),
      () => (settled = true),
    );
    await waitForLockWait(db, { timeoutMs: 15_000 });

    const stopping = api.stop('SIGTERM');
    const signalled = performance.now();
    await api.waitForLog(/shutting down/, 5000);

    // During the drain delay (3 s) the process still listens and says it is not ready. Probing for the
    // first two seconds, every answer is 503: a process that closed its listener at once would refuse.
    const answers: number[] = [];
    do {
      answers.push((await get(port, '/api/health/ready')).status);
      await sleep(300);
    } while (performance.now() - signalled < 2000);
    expect(answers.length).toBeGreaterThan(2);
    expect(new Set(answers)).toEqual(new Set([503]));
    expect((await get(port, '/api/health/live')).status).toBe(200);

    // After the drain delay the listener is closed: a new connection is refused, while the request
    // that was already in is still waiting for its lock.
    let refused = false;
    for (
      const deadline = performance.now() + 10_000;
      performance.now() < deadline;
      await sleep(200)
    ) {
      refused = await get(port, '/api/health/ready').then(
        () => false,
        () => true,
      );
      if (refused) break;
    }
    expect(refused).toBe(true);
    expect(settled).toBe(false);

    // The lock goes; the request gets its normal answer; then the process exits 0, in time.
    await holder.release('commit');
    holder = undefined;
    const response = await within(inFlight, 20_000, 'the request in flight to be answered');
    expect(response.status).toBe(201);
    const body = StartAttemptResponse.parse(await response.json());
    expect(body.attempt.status).toBe('initiated');
    const exitCode = await within(stopping, 20_000, 'the API to exit').catch((error: unknown) => {
      throw new Error(`${String(error)}\nthe API wrote:\n${api.output()}`);
    });
    expect(exitCode).toBe(0);
    expect(performance.now() - signalled).toBeLessThan(GRACE_MS);
    expect(api.output()).not.toContain('exceeded the grace period');

    // And the answer was real: the attempt is in the database.
    const attempts = await db
      .selectFrom('payment_attempts')
      .select('status')
      .where('order_id', '=', order.id)
      .execute();
    expect(attempts).toEqual([{ status: 'initiated' }]);
  }, 90_000);
});
