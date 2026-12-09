import { QUEUES } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../../db/types.ts';
import type { HandlerEntry, Logger } from '../registry.ts';

// The daily maintenance job (design section 10, the job table; call C13): it deletes what has outlived
// its purpose, and nothing else.
//
//  - An idempotency key protects one intent from being applied twice while the client may still retry
//    it, so it is kept for 24 hours (a replay after that is a new order, which is the documented
//    limit of the design).
//  - A webhook event id is the dedupe row of a signed delivery: the provider's retries stop long
//    before 30 days, so a row older than that can no longer be hit by a repeat.
//
// Each delete is one plain statement judged by the database clock, so it needs no lock beyond the
// rows it deletes, and running it twice, or on two workers at once, deletes nothing the second time.
// The orders, attempts, events, refunds and notifications are never touched: a key that names an
// order is deleted without the order (the foreign key points from the key to the order).
export const IDEMPOTENCY_KEY_RETENTION = '24 hours';
export const WEBHOOK_EVENT_RETENTION = '30 days';

// Daily, at a quiet minute that is not on the hour, so it does not meet the other jobs of the hour.
// The design says only "daily", so the time is a constant, not configuration.
export const CLEANUP_CRON = '17 3 * * *';

export type CleanupResult = { idempotencyKeys: number; webhookEvents: number };

export async function runCleanup(db: Kysely<Database>, log?: Logger): Promise<CleanupResult> {
  const keys = await db
    .deleteFrom('idempotency_keys')
    .where('created_at', '<', sql<Date>`clock_timestamp() - ${IDEMPOTENCY_KEY_RETENTION}::interval`)
    .returning('key')
    .execute();

  const events = await db
    .deleteFrom('webhook_events')
    .where('received_at', '<', sql<Date>`clock_timestamp() - ${WEBHOOK_EVENT_RETENTION}::interval`)
    .returning('event_id')
    .execute();

  const result = { idempotencyKeys: keys.length, webhookEvents: events.length };
  log?.info({ ...result }, 'cleanup finished');
  return result;
}

// The consumer of `maintenance.cleanup`. The queue never retries: tomorrow's run is the retry, and a
// failure still reaches the library so the job shows as failed.
export const cleanupEntry: HandlerEntry = {
  queue: QUEUES.cleanup,
  schedule: { cron: () => CLEANUP_CRON },
  handle: async (_jobs, ctx) => {
    await runCleanup(ctx.db, ctx.log);
  },
};
