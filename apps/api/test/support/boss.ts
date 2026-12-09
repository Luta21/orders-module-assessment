import { QUEUES, type QueueName } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { inject } from 'vitest';
import type { Database } from '../../src/db/types.ts';
import { createProducerBoss, ensureQueues, installBossSchema } from '../../src/jobs/boss.ts';
import { testConfig } from './env.ts';

// The outbox as a test sees it. One started producer per test file, built on the shared database
// (global setup installed the pg-boss schema and the queues there), the same kind of instance the
// API enqueues through. Jobs are read straight from `pgboss.job`: a test checks what was written,
// not what a worker would do with it.

// The state `npm run db:migrate` leaves: the pg-boss schema installed, every application queue created
// with its options. Global setup calls it once for the shared database. A test file that drops the
// `pgboss` schema (the characterisation test does, to start from nothing) calls it again when it is
// done, so the files that run after it find the shared database as global setup left it.
export async function installTestBoss(databaseUrl: string): Promise<void> {
  await installBossSchema(databaseUrl);
  const config = testConfig(databaseUrl);
  const boss = await createProducerBoss(config);
  try {
    await ensureQueues(boss, config);
  } finally {
    await boss.stop({ graceful: false, timeout: 1000 });
  }
}

let shared: Promise<PgBoss> | undefined;

export function testBoss(): Promise<PgBoss> {
  shared ??= createProducerBoss(testConfig(inject('databaseUrl')));
  return shared;
}

export async function closeTestBoss(): Promise<void> {
  const pending = shared;
  shared = undefined;
  if (pending === undefined) return;
  const boss = await pending.catch(() => undefined);
  await boss?.stop({ graceful: false, timeout: 1000 });
}

// Deletes the jobs of every application queue. A test calls it with `resetDb` so one test's jobs
// never reach the next; the queues and their options stay.
export async function clearJobs(db: Kysely<Database>): Promise<void> {
  const names = sql.join(Object.values(QUEUES));
  await sql`delete from pgboss.job where name in (${names})`.execute(db);
}

export async function jobsOf(
  db: Kysely<Database>,
  queue: QueueName,
): Promise<{ id: string; data: Record<string, unknown> }[]> {
  const { rows } = await sql<{ id: string; data: Record<string, unknown> }>`
    select id, data from pgboss.job where name = ${queue} order by created_on, id`.execute(db);
  return rows;
}
