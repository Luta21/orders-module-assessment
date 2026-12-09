import { sql, type Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import type { Database } from '../db/types.ts';

// What `GET /api/health/ready` asks (design section 9): the process can use everything it needs
// to take traffic. Each part is a check that resolves or rejects; they are composed and bounded
// in server.ts. A check rejects with an error that carries a `code`, which is all the route logs
// (the text of a connection error can carry connection details).

export type ReadinessCheck = () => Promise<void>;

// Runs every check, whether or not an earlier one fails, so the first request after an outage
// exercises each part. Rejects with the first failure in check order once all have settled.
export function composeReadiness(checks: ReadinessCheck[]): ReadinessCheck {
  return async () => {
    const outcomes = await Promise.allSettled(checks.map(async (check) => check()));
    const failed = outcomes.find((outcome) => outcome.status === 'rejected');
    if (failed) throw failed.reason;
  };
}

export function dbCheck(db: Kysely<Database>): ReadinessCheck {
  return async () => {
    await sql`select 1`.execute(db);
  };
}

// The producer instance of the API (PB-14). Two things must hold: its start() has finished (the
// caller says so, because the library has no public flag for it), and its own pool reaches the
// database right now. The probe is `select 1` through the instance's database handle: one library
// call that rejects when the pool cannot connect, whether the connection is refused or was
// dropped, and rejects with "Database not opened" once the instance has been stopped. It does not
// use the queue cache, so a warm cache cannot hide an outage, and it does not read a queue, so it
// does not depend on which queues exist. After an outage the same instance answers again as soon
// as the database does (PB-13), with no restart.
export function bossCheck(boss: PgBoss, isStarted: () => boolean): ReadinessCheck {
  return async () => {
    if (!isStarted()) {
      throw Object.assign(new Error('pg-boss is not started'), { code: 'BOSS_NOT_STARTED' });
    }
    await boss.getDb().executeSql('select 1');
  };
}
