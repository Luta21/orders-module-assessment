import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES } from '@orders/shared';
import { sql } from 'kysely';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import { createProducerBoss, ensureQueues, installBossSchema } from '../../src/jobs/boss.ts';
import { enqueue } from '../../src/jobs/enqueue.ts';
import { TEST_WEBHOOK_SECRET } from '../support/env.ts';
import {
  makeAttempt,
  makeCustomer,
  makeNotification,
  makeOrder,
  makeProduct,
} from '../support/factories.ts';
import type { Mailpit } from '../support/mailpit.ts';
import { startMailpit } from '../support/mailpit.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { freePort, spawnProcess, type SpawnedProcess } from '../support/procs.ts';

// I27 (design section 13, "Lifecycle" of section 14): a database outage is survived, with no restart,
// by both processes. A real API and a real worker run against one private database. Connections are
// refused (`allow_connections false`) and every backend of that database is terminated, from a
// connection to another database (PB-13). While the database is gone neither process exits, liveness
// stays 200 and readiness answers 503 inside its own 3 s probe limit. When connections are allowed
// again readiness turns 200 by itself, and a job enqueued afterwards is processed by the worker: the
// notification ends `sent` and Mailpit holds the message. The database is allowed again in a `finally`
// whatever happened, and a failure to do so fails the test loudly.

const adminUrl = inject('databaseUrl');
const SERVER = path.resolve(import.meta.dirname, '../../src/server.ts');
const WORKER = path.resolve(import.meta.dirname, '../../src/worker.ts');

let priv: PrivateDatabase;
let databaseName: string;
let config: Config;
let mailpit: Mailpit;

beforeAll(async () => {
  priv = await createPrivateDatabase('outage');
  databaseName = new URL(priv.url).pathname.slice(1);
  config = loadConfig({
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    LOG_LEVEL: 'silent',
  });
  // Set up with pools of the test's own, closed before the outage: the test never reuses a pool whose
  // connections were terminated.
  const db = createDb(priv.url, { max: 2 });
  try {
    await migrateToLatest(db);
  } finally {
    await db.destroy();
  }
  await installBossSchema(priv.url);
  const boss = await createProducerBoss(config);
  try {
    await ensureQueues(boss, config);
  } finally {
    await boss.stop({ graceful: true });
  }
  mailpit = await startMailpit();
}, 180_000);

afterAll(async () => {
  await mailpit.stop();
  await priv.drop();
}, 120_000);

const running: SpawnedProcess[] = [];

afterEach(async () => {
  // A process still up here means the test failed before it stopped it: SIGKILL, never a hang.
  await Promise.all(running.splice(0).map((proc) => proc.stop('SIGKILL')));
});

// ---- helpers -----------------------------------------------------------------------------------------

async function asAdmin(statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

const blockDatabase = async (): Promise<void> => {
  await asAdmin(`alter database ${databaseName} allow_connections false`);
  await asAdmin(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${databaseName}'`,
  );
};

const allowDatabase = (): Promise<void> =>
  asAdmin(`alter database ${databaseName} allow_connections true`);

const get = (port: number, route: string): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(8000) });

async function waitUntil(
  check: () => Promise<boolean>,
  what: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`${what}: not reached within ${timeoutMs} ms`);
    await sleep(200);
  }
}

// A queued notification and the job for it, as a payment leaves them, written with connections of
// the test's own (closed again before it returns), then: the worker sends it and Mailpit holds it.
async function sendConfirmation(when: string): Promise<void> {
  const db = createDb(priv.url, { max: 4 });
  let producer: PgBoss | undefined;
  try {
    producer = await createProducerBoss(config);
    const customer = await makeCustomer(db);
    const product = await makeProduct(db, { inStock: 500 });
    const order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      paymentStatus: 'paid',
    });
    await makeAttempt(db, order, { status: 'succeeded' });
    const notification = await makeNotification(db, order, { status: 'queued' });
    const jobId = await db.transaction().execute((trx) =>
      enqueue(producer as PgBoss, trx, QUEUES.email, {
        notificationId: notification.id,
        orderId: order.id,
      }),
    );

    await waitUntil(
      async () =>
        (
          await db
            .selectFrom('email_notifications')
            .select('status')
            .where('id', '=', notification.id)
            .executeTakeFirstOrThrow()
        ).status === 'sent',
      `the notification enqueued ${when} to be sent`,
      40_000,
    );
    const found = await mailpit.byMessageId(`<order-confirmation-${order.id}@orders.local>`);
    expect(found).toHaveLength(1);
    expect(found[0]?.To.map((to) => to.Address)).toEqual([customer.email]);
    const { rows } = await sql<{ state: string }>`
      select state::text as state from pgboss.job where id = ${jobId}`.execute(db);
    expect(rows[0]?.state).toBe('completed');
  } finally {
    await producer?.stop({ graceful: false, timeout: 1000 });
    await db.destroy();
  }
}

// ---- I27 ----------------------------------------------------------------------------------------------

describe('I27: a database outage', () => {
  it('is survived by the API and the worker with no restart, and a job enqueued afterwards is processed', async () => {
    const port = await freePort();
    const api = await spawnProcess(SERVER, {
      DATABASE_URL: priv.url,
      PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      API_PORT: String(port),
      LOG_LEVEL: 'info',
    });
    running.push(api);
    const worker = await spawnProcess(WORKER, {
      DATABASE_URL: priv.url,
      PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      SUPERVISE_SECONDS: '1',
      SMTP_HOST: mailpit.smtpHost,
      SMTP_PORT: String(mailpit.smtpPort),
      LOG_LEVEL: 'info',
    });
    running.push(worker);
    await api.waitForLog(/api listening/, 15_000);
    await worker.waitForLog(/worker started/, 20_000);
    await waitUntil(
      async () => (await get(port, '/api/health/ready')).status === 200,
      'the API to be ready before the outage',
      20_000,
    );

    // One job through the worker before the outage, so that its pool holds idle connections when the
    // connections are cut: a pool error that nothing listens to would kill the process (PB-13).
    await sendConfirmation('before the outage');

    // The outage. Everything up to the next `allowDatabase` is inside one try, so the database is
    // allowed again whatever fails; if allowing it fails, that failure is the test's result.
    let restored = false;
    try {
      await blockDatabase();

      // Several probes over a few seconds, each answered inside its own limit (3 s) by a 503, with
      // liveness 200 throughout.
      for (let probe = 0; probe < 4; probe += 1) {
        const startedAt = performance.now();
        const ready = await get(port, '/api/health/ready');
        expect(ready.status).toBe(503);
        expect(performance.now() - startedAt).toBeLessThan(4500);
        expect(((await ready.json()) as { code: string }).code).toBe('service_unavailable');
        expect((await get(port, '/api/health/live')).status).toBe(200);
        await sleep(1000);
      }
      // Neither process exited: a wait for its exit runs out.
      await expect(api.waitForExit(1000)).rejects.toThrow(/still running/);
      await expect(worker.waitForExit(1000)).rejects.toThrow(/still running/);
    } finally {
      await allowDatabase();
      restored = true;
    }
    expect(restored).toBe(true);

    // Back with no restart: readiness turns 200 on its own.
    await waitUntil(
      async () => (await get(port, '/api/health/ready')).status === 200,
      'readiness to return after the outage',
      45_000,
    );

    // A job enqueued after the outage, by connections made after it, is sent by the same worker.
    await sendConfirmation('after the outage');

    // Neither process restarted or died, and both still stop cleanly on SIGTERM.
    await expect(api.waitForExit(500)).rejects.toThrow(/still running/);
    await expect(worker.waitForExit(500)).rejects.toThrow(/still running/);
    expect(await Promise.all([api.stop('SIGTERM'), worker.stop('SIGTERM')])).toEqual([0, 0]);
  }, 180_000);
});
