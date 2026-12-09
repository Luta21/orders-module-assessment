import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { QUEUES } from '@orders/shared';
import type { Kysely } from 'kysely';
import pg from 'pg';
import pino from 'pino';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/types.ts';
import {
  createProducerBoss,
  createWorkerBoss,
  ensureQueues,
  installBossSchema,
} from '../../src/jobs/boss.ts';
import { enqueue } from '../../src/jobs/enqueue.ts';
import {
  HANDLER_ENTRIES,
  registerHandlers,
  type HandlerContext,
  type HandlerEntry,
} from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import { spawnProcess, type SpawnedProcess } from '../support/procs.ts';

// The worker skeleton (design sections 10 and 14): the registry hands jobs of a queue to its
// handler and registers cron schedules, and the worker entrypoint boots and stops as a real
// process. Each suite runs in a database of its own: pg-boss owns the `pgboss` schema.

const adminUrl = inject('databaseUrl');
const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
const created: string[] = [];
const WORKER = path.resolve(import.meta.dirname, '../../src/worker.ts');
const secret = 'a-test-secret-of-at-least-32-characters';

function urlFor(name: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

async function asAdmin(statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

async function freshDatabase(label: string): Promise<string> {
  const name = `worker_${label}_${suffix}`;
  await asAdmin(`create database ${name}`);
  created.push(name);
  return urlFor(name);
}

afterAll(async () => {
  for (const name of created) await asAdmin(`drop database if exists ${name} with (force)`);
}, 120_000);

const configFor = (databaseUrl: string, extra: Record<string, string> = {}): Config =>
  loadConfig({
    DATABASE_URL: databaseUrl,
    PAYMENT_WEBHOOK_SECRET: secret,
    SUPERVISE_SECONDS: '1',
    ...extra,
  });

// A pino logger that keeps what it writes, so a test can read the entries back.
function captureLog() {
  const lines: string[] = [];
  const log = pino(
    { level: 'info' },
    {
      write(line: string) {
        lines.push(line);
      },
    },
  );
  return { log, entries: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

async function eventually<T>(
  check: () => Promise<T | false | undefined> | T | false | undefined,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('registerHandlers', () => {
  let databaseUrl: string;
  let config: Config;
  let db: Kysely<Database>;
  let producer: PgBoss;
  let worker: PgBoss;

  beforeAll(async () => {
    databaseUrl = await freshDatabase('registry');
    config = configFor(databaseUrl);
    db = createDb(databaseUrl, { max: 4 });
    await migrateToLatest(db);
    await installBossSchema(databaseUrl);
    producer = await createProducerBoss(config);
    await ensureQueues(producer, config);
    worker = await createWorkerBoss(config);
  }, 120_000);

  afterEach(async () => {
    for (const queue of [QUEUES.cleanup, QUEUES.sweep]) await worker.offWork(queue);
    await worker.unschedule(QUEUES.sweep);
  });

  afterAll(async () => {
    await worker.stop({ graceful: false, timeout: 1000 });
    await producer.stop({ graceful: false, timeout: 1000 });
    await db.destroy();
  }, 120_000);

  const send = (queue: (typeof QUEUES)[keyof typeof QUEUES], data: object) =>
    db.transaction().execute((trx) => enqueue(producer, trx, queue, data));

  it('hands a job enqueued in a transaction to its handler once, and completes it', async () => {
    const { log, entries } = captureLog();
    const calls: Array<{ ids: string[]; data: unknown[]; sameDb: boolean; sameConfig: boolean }> =
      [];
    const entry: HandlerEntry = {
      queue: QUEUES.cleanup,
      work: { pollingIntervalSeconds: 0.5 },
      handle: (jobs, ctx) => {
        ctx.log.info({ jobIds: jobs.map((job) => job.id) }, 'handled');
        calls.push({
          ids: jobs.map((job) => job.id),
          data: jobs.map((job) => job.data),
          sameDb: ctx.db === db,
          sameConfig: ctx.config === config,
        });
        return Promise.resolve();
      },
    };
    const ctx: HandlerContext = {
      db,
      config,
      log,
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    };

    expect(await registerHandlers(worker, [entry], ctx)).toEqual({ registered: [QUEUES.cleanup] });

    const id = await send(QUEUES.cleanup, { n: 1 });
    await eventually(() => calls.length > 0);
    await eventually(async () => {
      const [job] = await producer.findJobs(QUEUES.cleanup, { id });
      return job?.state === 'completed' ? job : undefined;
    });
    // Two more polls pass: a job that is completed is not handed over again.
    await new Promise((resolve) => setTimeout(resolve, 1200));

    expect(calls).toEqual([{ ids: [id], data: [{ n: 1 }], sameDb: true, sameConfig: true }]);
    // The context's logger carries the queue the job came from.
    expect(entries().find((line) => line.msg === 'handled')).toMatchObject({
      queue: QUEUES.cleanup,
      jobIds: [id],
    });
  });

  it('logs a failing handler with the queue and job ids, and leaves the retry to the library', async () => {
    const { log, entries } = captureLog();
    const entry: HandlerEntry = {
      queue: QUEUES.cleanup,
      work: { pollingIntervalSeconds: 0.5 },
      handle: () => Promise.reject(new Error('boom')),
    };
    await registerHandlers(worker, [entry], {
      db,
      config,
      log,
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    });

    const id = await send(QUEUES.cleanup, { n: 2 });
    const job = await eventually(async () => {
      const [found] = await producer.findJobs(QUEUES.cleanup, { id });
      return found?.state === 'failed' ? found : undefined;
    });

    // The cleanup queue never retries, so the one failure is final.
    expect(job.retryCount).toBe(0);
    const failure = entries().find((line) => line.msg === 'job handler failed');
    expect(failure).toMatchObject({
      level: 50,
      queue: QUEUES.cleanup,
      jobIds: [id],
      err: { message: 'boom' },
    });
  });

  it('registers the cron of an entry from the config, once however often it runs (PB-11)', async () => {
    const { log } = captureLog();
    const entry: HandlerEntry = {
      queue: QUEUES.sweep,
      handle: () => Promise.resolve(),
      schedule: { cron: (c) => c.sweepCron },
    };

    await registerHandlers(worker, [entry], {
      db,
      config,
      log,
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    });
    expect(await worker.getSchedules(QUEUES.sweep)).toMatchObject([{ cron: '* * * * *' }]);

    // A restart, or a second worker: still one schedule.
    await registerHandlers(worker, [entry], {
      db,
      config,
      log,
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    });
    expect(await worker.getSchedules(QUEUES.sweep)).toHaveLength(1);

    // A changed SWEEP_CRON replaces the stored expression rather than adding a second one.
    const changed = configFor(databaseUrl, { SWEEP_CRON: '*/5 * * * *' });
    await registerHandlers(worker, [entry], {
      db,
      config: changed,
      log,
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    });
    expect(await worker.getSchedules(QUEUES.sweep)).toMatchObject([{ cron: '*/5 * * * *' }]);
  });

  it('schedules nothing for an entry without a schedule', async () => {
    const { log } = captureLog();
    await registerHandlers(worker, [{ queue: QUEUES.cleanup, handle: () => Promise.resolve() }], {
      db,
      config,
      log,
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    });
    expect(await worker.getSchedules(QUEUES.cleanup)).toEqual([]);
  });

  it('rejects two entries for one queue, so no queue is worked twice by accident', async () => {
    const { log } = captureLog();
    const entry: HandlerEntry = { queue: QUEUES.cleanup, handle: () => Promise.resolve() };
    await expect(
      registerHandlers(worker, [entry, entry], {
        db,
        config,
        log,
        email: new FakeEmailSender(),
        refund: new ScriptedRefundProvider(),
      }),
    ).rejects.toThrow(/more than one handler.*maintenance\.cleanup/);
    expect(await worker.getSchedules(QUEUES.cleanup)).toEqual([]);
  });

  it('has at most one entry per queue in the shipped registry', () => {
    const queues = HANDLER_ENTRIES.map((entry) => entry.queue);
    expect(new Set(queues).size).toBe(queues.length);
    for (const queue of queues) expect(Object.values(QUEUES)).toContain(queue);
  });
});

describe('worker process (apps/api/src/worker.ts)', () => {
  const running: SpawnedProcess[] = [];

  async function start(env: Record<string, string>): Promise<SpawnedProcess> {
    const proc = await spawnProcess(WORKER, env);
    running.push(proc);
    return proc;
  }

  afterEach(async () => {
    await Promise.all(running.splice(0).map((proc) => proc.stop('SIGKILL')));
  });

  it('boots under native type stripping, logs what it registered, and stops cleanly on SIGTERM', async () => {
    const databaseUrl = await freshDatabase('process');
    const config = configFor(databaseUrl);
    const db = createDb(databaseUrl, { max: 2 });
    await migrateToLatest(db);
    await db.destroy();
    await installBossSchema(databaseUrl);
    const boss = await createProducerBoss(config);
    await ensureQueues(boss, config);
    await boss.stop({ graceful: true });

    const proc = await start({
      DATABASE_URL: databaseUrl,
      PAYMENT_WEBHOOK_SECRET: secret,
      SUPERVISE_SECONDS: '1',
    });
    const line = await proc.waitForLog(/worker started/, 15_000);
    expect(JSON.parse(line)).toMatchObject({
      msg: 'worker started',
      // Whatever the shipped registry works: each phase appends its queue to it.
      queues: HANDLER_ENTRIES.map((entry) => entry.queue),
    });
    // And the three queues of P7 are among them: the delayed expiry job, the cron sweeper and the
    // daily cleanup.
    const started = JSON.parse(line) as { queues: string[] };
    expect(started.queues).toEqual(
      expect.arrayContaining([QUEUES.expire, QUEUES.sweep, QUEUES.cleanup]),
    );

    const startedAt = Date.now();
    expect(await proc.stop('SIGTERM')).toBe(0);
    // A worker with nothing in flight stops at once; waiting out the grace period would be a hang.
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(proc.output()).toContain('shutting down');

    // The connection string, password included, never reaches the logs.
    expect(proc.output()).not.toMatch(/:\/\/[^\s"]*:[^\s"@]*@/);
  }, 60_000);

  it('exits with code 1 and says so when the pg-boss schema is not installed', async () => {
    const databaseUrl = await freshDatabase('bare');
    const proc = await start({
      DATABASE_URL: databaseUrl,
      PAYMENT_WEBHOOK_SECRET: secret,
      SUPERVISE_SECONDS: '1',
    });
    expect(await proc.waitForExit(30_000), proc.output()).toBe(1);
    expect(proc.output()).toContain('worker failed to start');
    expect(proc.output()).toContain('pg-boss is not installed');
    expect(proc.output()).toContain('npm run db:migrate');
  }, 60_000);

  it('exits non-zero and names the variable when the environment is invalid', async () => {
    const proc = await start({ SUPERVISE_SECONDS: '1' });
    expect(await proc.waitForExit(15_000)).toBe(1);
    expect(proc.output()).toContain('Invalid configuration');
    expect(proc.output()).toContain('DATABASE_URL');
  });
});
