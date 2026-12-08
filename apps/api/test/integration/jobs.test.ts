import { randomUUID } from 'node:crypto';
import { QUEUES } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/types.ts';
import { createProducerBoss, ensureQueues, installBossSchema } from '../../src/jobs/boss.ts';
import { enqueue, EnqueueError } from '../../src/jobs/enqueue.ts';
import { QUEUE_SPECS, resolveQueueSpec, toBossUpdateOptions } from '../../src/jobs/queues.ts';
import { resetDb } from '../support/db.ts';
import { spawnProcess } from '../support/procs.ts';

// The pg-boss layer against a real Postgres (design section 10): `db:migrate` installs the
// pg-boss schema and the queues, installing again changes nothing, the test reset leaves the queues
// alone, and `enqueue` writes the job in the caller's transaction (PB-3, PB-4). Each suite runs in
// databases of its own inside the shared Postgres: pg-boss owns the `pgboss` schema of a database.

const adminUrl = inject('databaseUrl');
const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
const created: string[] = [];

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
  const name = `jobs_${label}_${suffix}`;
  await asAdmin(`create database ${name}`);
  created.push(name);
  return urlFor(name);
}

afterAll(async () => {
  for (const name of created) await asAdmin(`drop database if exists ${name} with (force)`);
}, 120_000);

const secret = 'a-test-secret-of-at-least-32-characters';
const configFor = (databaseUrl: string, extra: Record<string, string> = {}): Config =>
  loadConfig({ DATABASE_URL: databaseUrl, PAYMENT_WEBHOOK_SECRET: secret, ...extra });

// What a queue looks like once read back from the library, reduced to the options a spec sets.
async function queueOptions(boss: PgBoss, name: string): Promise<Record<string, unknown>> {
  const queue = (await boss.getQueue(name)) as unknown as Record<string, unknown> | null;
  expect(queue, `queue ${name}`).not.toBeNull();
  const options = toBossUpdateOptions(QUEUE_SPECS[name as keyof typeof QUEUE_SPECS]);
  return Object.fromEntries(Object.keys(options).map((key) => [key, queue?.[key] ?? null]));
}

describe('queues and enqueue', () => {
  let databaseUrl: string;
  let config: Config;
  let db: Kysely<Database>;
  let boss: PgBoss;

  beforeAll(async () => {
    databaseUrl = await freshDatabase('queues');
    config = configFor(databaseUrl);
    db = createDb(databaseUrl, { max: 4 });
    await migrateToLatest(db);
    await installBossSchema(databaseUrl);
    boss = await createProducerBoss(config);
    await ensureQueues(boss, config);
  }, 120_000);

  afterAll(async () => {
    await boss.stop({ graceful: false, timeout: 1000 });
    await db.destroy();
  }, 120_000);

  it('installs the pg-boss schema and every queue, with the options of its spec', async () => {
    const { rows } = await sql<{ version: number }>`select version from pgboss.version`.execute(db);
    expect(rows).toHaveLength(1);

    for (const name of Object.values(QUEUES)) {
      expect(await queueOptions(boss, name), name).toEqual(
        toBossUpdateOptions(resolveQueueSpec(name, config)),
      );
    }
  });

  it('links each queue to its dead-letter queue, which exists before it', async () => {
    expect(await boss.getQueue(QUEUES.email)).toMatchObject({ deadLetter: QUEUES.emailDlq });
    expect(await boss.getQueue(QUEUES.refund)).toMatchObject({ deadLetter: QUEUES.refundDlq });
    for (const name of [QUEUES.emailDlq, QUEUES.refundDlq]) {
      expect(await boss.getQueue(name), name).not.toBeNull();
    }
  });

  it('changes nothing when the schema and the queues are installed again', async () => {
    const snapshot = async () => ({
      version: (await sql`select version from pgboss.version`.execute(db)).rows,
      queues: Object.fromEntries(
        await Promise.all(
          Object.values(QUEUES).map(
            async (name) => [name, await queueOptions(boss, name)] as const,
          ),
        ),
      ),
    });
    const before = await snapshot();

    await installBossSchema(databaseUrl);
    await ensureQueues(boss, config);

    expect(await snapshot()).toEqual(before);
  });

  it('brings an existing queue to a changed spec, and back (createQueue alone would not)', async () => {
    await ensureQueues(
      boss,
      configFor(databaseUrl, { JOB_RETRY_LIMIT: '7', JOB_RETRY_BASE_SECONDS: '3' }),
    );
    expect(await boss.getQueue(QUEUES.email)).toMatchObject({ retryLimit: 7, retryDelay: 3 });
    // Cron queues keep no retries whatever the override says.
    expect(await boss.getQueue(QUEUES.sweep)).toMatchObject({ retryLimit: 0 });

    await ensureQueues(boss, config);
    expect(await boss.getQueue(QUEUES.email)).toMatchObject({ retryLimit: 23, retryDelay: 30 });
  });

  it('survives the reset the other tests use: queues and schedules stay', async () => {
    await boss.schedule(QUEUES.sweep, '* * * * *');
    const { rows } = await sql<{ n: number }>`select count(*)::int as n from pgboss.queue`.execute(
      db,
    );

    await resetDb(db);

    const after = await sql<{ n: number }>`select count(*)::int as n from pgboss.queue`.execute(db);
    expect(after.rows[0]?.n).toBe(rows[0]?.n);
    expect(after.rows[0]?.n).toBeGreaterThanOrEqual(Object.values(QUEUES).length);
    expect(await boss.getSchedules(QUEUES.sweep)).toHaveLength(1);
    for (const name of Object.values(QUEUES)) {
      expect(await boss.getQueue(name), name).not.toBeNull();
    }
    await boss.unschedule(QUEUES.sweep);
  });

  describe('enqueue', () => {
    it('writes the job in the caller transaction: gone after a rollback', async () => {
      const id = randomUUID();
      await expect(
        db.transaction().execute(async (trx) => {
          await enqueue(boss, trx, QUEUES.expire, { orderId: 'rolled-back' }, { id });
          throw new Error('rolled back on purpose');
        }),
      ).rejects.toThrow('rolled back on purpose');
      expect(await boss.findJobs(QUEUES.expire, { id })).toEqual([]);
    });

    it('writes the job in the caller transaction: present after a commit, with its data and delay', async () => {
      const id = randomUUID();
      const returned = await db
        .transaction()
        .execute((trx) =>
          enqueue(boss, trx, QUEUES.expire, { orderId: 'committed' }, { id, startAfter: 600 }),
        );
      expect(returned).toBe(id);

      const [job] = await boss.findJobs<{ orderId: string }>(QUEUES.expire, { id });
      expect(job?.data).toEqual({ orderId: 'committed' });
      expect(job?.state).toBe('created');
      // The delay is counted by the database clock, so the job is not due for about ten minutes.
      expect(job?.startAfter.getTime()).toBeGreaterThan(Date.now() + 500_000);
    });

    it('throws EnqueueError when send resolves null, and the whole transaction rolls back', async () => {
      const id = randomUUID();
      await db.transaction().execute((trx) => enqueue(boss, trx, QUEUES.expire, { n: 1 }, { id }));

      const marker = randomUUID();
      const failure = await db
        .transaction()
        .execute(async (trx) => {
          // A state change in the same transaction: it must not survive a job that was not written.
          await sql`insert into webhook_events (provider, event_id) values ('test', ${marker})`.execute(
            trx,
          );
          await enqueue(boss, trx, QUEUES.expire, { n: 2 }, { id });
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      expect(failure).toBeInstanceOf(EnqueueError);
      expect(failure).toMatchObject({ queue: QUEUES.expire });
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from webhook_events where event_id = ${marker}`.execute(db);
      expect(rows[0]?.n).toBe(0);
      expect(await boss.findJobs(QUEUES.expire, { id })).toHaveLength(1);
    });

    it('rejects, as the library does, a queue that does not exist', async () => {
      await expect(
        db.transaction().execute((trx) => enqueue(boss, trx, 'no.such.queue' as never, {})),
      ).rejects.toThrow(/does not exist/);
    });
  });
});

describe('db:migrate (apps/api/src/migrate.ts)', () => {
  it('installs the schema, the pg-boss schema and every queue, and a second run changes nothing', async () => {
    const databaseUrl = await freshDatabase('cli');
    const env = { DATABASE_URL: databaseUrl, PAYMENT_WEBHOOK_SECRET: secret };

    const run = async () => {
      const child = await spawnProcess('apps/api/src/migrate.ts', env);
      const code = await child.waitForExit(90_000);
      return { code, output: child.output() };
    };

    const first = await run();
    expect(first.code, first.output).toBe(0);
    expect(first.output).toContain('applied 5 migration(s)');
    expect(first.output).toContain(`${Object.values(QUEUES).length} queues ready`);

    const db = createDb(databaseUrl, { max: 2 });
    const boss = await createProducerBoss(configFor(databaseUrl));
    try {
      const snapshot = async () => ({
        migrations: (await sql`select name from kysely_migration order by name`.execute(db)).rows,
        pgbossVersion: (await sql`select version from pgboss.version`.execute(db)).rows,
        queues: Object.fromEntries(
          await Promise.all(
            Object.values(QUEUES).map(
              async (name) => [name, await queueOptions(boss, name)] as const,
            ),
          ),
        ),
      });
      const before = await snapshot();
      expect(before.migrations).toHaveLength(5);

      const second = await run();
      expect(second.code, second.output).toBe(0);
      expect(second.output).toContain('database schema is up to date');
      expect(await snapshot()).toEqual(before);
    } finally {
      await boss.stop({ graceful: false, timeout: 1000 });
      await db.destroy();
    }
  }, 180_000);

  it('stops with a message and a non-zero code when the database cannot be reached', async () => {
    const child = await spawnProcess('apps/api/src/migrate.ts', {
      DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
      PAYMENT_WEBHOOK_SECRET: secret,
    });
    expect(await child.waitForExit(60_000), child.output()).toBe(1);
    expect(child.output()).toContain('migration failed');
    expect(child.output()).not.toContain('nothing@');
  }, 90_000);
});
