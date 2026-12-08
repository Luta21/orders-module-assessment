import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../../src/db/types.ts';

export type WaitForLockWaitOptions = { minWaiters?: number; timeoutMs?: number; pollMs?: number };

// Resolves once at least `minWaiters` other sessions in this database are blocked on a lock.
// Race tests use it instead of sleeping: start the second transaction without awaiting it,
// wait here until it is queued behind the first, then let the first proceed.
export async function waitForLockWait(
  db: Kysely<Database>,
  { minWaiters = 1, timeoutMs = 5000, pollMs = 25 }: WaitForLockWaitOptions = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await sql<{ waiters: number }>`
      select count(*)::int as waiters
      from pg_stat_activity
      where datname = current_database()
        and wait_event_type = 'Lock'
        and pid <> pg_backend_pid()`.execute(db);
    if ((rows[0]?.waiters ?? 0) >= minWaiters) return;
    if (Date.now() >= deadline) throw new Error(`no lock wait within ${timeoutMs} ms`);
    await sleep(pollMs);
  }
}
