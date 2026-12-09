import { QUEUES } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../../db/types.ts';
import { expireOrder } from '../../modules/orders/expire.ts';
import type { HandlerEntry, Logger } from '../registry.ts';

// The cron sweeper (design section 8, "Expiry"): the guarantee behind the delayed per-order job. Any
// order the job missed (a job lost, a worker down at the deadline, an order made by hand) is expired
// within a tick. It decides nothing itself: it finds candidate ids with a plain read that holds no
// locks, and `expireOrder` locks each order and judges the deadline by the database clock, so an
// order that was paid, or expired by the delayed job, since the read is a no-op.

const DEFAULT_BATCH_SIZE = 100;
// A run-time limit for one tick, not a business decision: the queue's job expires at 120 s and the
// next cron tick follows at 60 s. It is measured with a monotonic clock, never the wall clock.
const DEFAULT_BUDGET_MS = 50_000;

export type SweepOptions = {
  batchSize?: number;
  budgetMs?: number;
  log?: Logger;
  /** Milliseconds, monotonic. Replaced in tests. */
  clock?: () => number;
  /** Replaced in tests, to observe or hold the calls. */
  expire?: typeof expireOrder;
};

export type SweepResult = { expired: number; noop: number; failed: number; batches: number };

type Cursor = { expiresAt: string; id: string };

// The next page of overdue orders, in deadline order. The cursor moves past every id the run has
// handled, so an order that keeps failing is read once per run and not again.
async function readOverdue(db: Kysely<Database>, batchSize: number, after: Cursor | undefined) {
  let query = db
    .selectFrom('orders')
    .select(['id', sql<string>`expires_at::text`.as('expires_at_text')])
    .where('payment_status', '=', 'pending')
    .where(sql<boolean>`expires_at <= clock_timestamp()`)
    .orderBy('expires_at')
    .orderBy('id')
    .limit(batchSize);
  if (after) {
    query = query.where(
      sql<boolean>`(expires_at, id) > (${after.expiresAt}::timestamptz, ${after.id}::uuid)`,
    );
  }
  return query.execute();
}

// Runs until a batch comes back short or the budget is used up, and only then throws if any order
// failed: one order that cannot be expired must not stop the others, and the failure must still make
// the run visible (the job fails; the next tick tries again).
export async function sweepExpired(
  db: Kysely<Database>,
  o: SweepOptions = {},
): Promise<SweepResult> {
  const batchSize = o.batchSize ?? DEFAULT_BATCH_SIZE;
  const budgetMs = o.budgetMs ?? DEFAULT_BUDGET_MS;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`batchSize must be a positive integer, got ${String(batchSize)}`);
  }
  const { log } = o;
  const clock = o.clock ?? (() => performance.now());
  const expire = o.expire ?? expireOrder;

  const startedAt = clock();
  const result: SweepResult = { expired: 0, noop: 0, failed: 0, batches: 0 };
  let cursor: Cursor | undefined;

  for (;;) {
    const batch = await readOverdue(db, batchSize, cursor);
    if (batch.length === 0) break;
    result.batches++;

    for (const { id } of batch) {
      try {
        const answer = await expire(db, id);
        if (answer === 'expired') result.expired++;
        else result.noop++;
      } catch (error) {
        result.failed++;
        // The id and the kind of error, never the message: it may quote a row.
        log?.error(
          {
            orderId: id,
            errorName: error instanceof Error ? error.constructor.name : typeof error,
          },
          'order could not be expired',
        );
      }
    }

    const last = batch[batch.length - 1];
    if (last === undefined || batch.length < batchSize) break;
    cursor = { expiresAt: last.expires_at_text, id: last.id };
    if (clock() - startedAt >= budgetMs) {
      // What is left is taken by the next tick, which has the whole budget again.
      log?.info({ ...result }, 'sweep stopped at its time budget');
      break;
    }
  }

  if (result.failed > 0) {
    throw new Error(`sweep: ${result.failed} order(s) could not be expired`);
  }
  return result;
}

// The consumer of `orders.sweep-expired`. The queue never retries: the next tick is the retry.
export const sweepEntry: HandlerEntry = {
  queue: QUEUES.sweep,
  schedule: { cron: (config) => config.sweepCron },
  handle: async (jobs, ctx) => {
    const log = ctx.log.child({ jobIds: jobs.map((job) => job.id) });
    const result = await sweepExpired(ctx.db, { log });
    log.info({ ...result }, 'sweep finished');
  },
};
