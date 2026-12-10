import type { QueueName } from '@orders/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { Kysely } from 'kysely';
import type { Job, PgBoss, WorkOptions } from 'pg-boss';
import type { Config } from '../config/index.ts';
import type { Database } from '../db/types.ts';
import type { EmailSender } from '../modules/notifications/ports.ts';
import type { RefundProvider } from '../modules/payments/ports.ts';
import { deliveryEntry } from '../modules/simulator/delivery.ts';
import { cleanupEntry } from './handlers/cleanup.ts';
import { emailEntry } from './handlers/emailConfirmation.ts';
import { emailDlqEntry } from './handlers/emailDeadLetter.ts';
import { expireEntry } from './handlers/expire.ts';
import { refundEntry } from './handlers/refund.ts';
import { refundDlqEntry } from './handlers/refundDeadLetter.ts';
import { sweepEntry } from './handlers/sweep.ts';

// The worker's table of consumers (design section 10): one entry per queue, each with the
// handler that works its jobs and, for a cron queue, the schedule that feeds it. The API never
// imports this: only the worker process registers handlers.

// What the Fastify logger and a pino instance both are, so the API and the worker log alike.
export type Logger = FastifyBaseLogger;

export type HandlerContext = {
  db: Kysely<Database>;
  config: Config;
  log: Logger;
  // The port the confirmation email goes out through: SMTP in the worker, a fake in tests.
  email: EmailSender;
  // The port the refund call goes out through: the simulator in the worker, a scripted one in tests.
  refund: RefundProvider;
};

export type HandlerEntry = {
  queue: QueueName;
  // Receives the jobs of one fetch: an array of one unless `work.batchSize` says otherwise
  // (PB-12). Returning normally completes the jobs; throwing leaves the retry to the library
  // (PB-9). Delivery is at-least-once, so a handler is idempotent (AGENTS.md section 6).
  handle: (jobs: Job[], ctx: HandlerContext) => Promise<void>;
  // For a cron queue: the cron expression, read from the configuration. Registering is an
  // upsert on the queue, so every worker, and every restart, may do it (PB-11).
  schedule?: { cron: (config: Config) => string };
  // Passed to `boss.work` as given; the library's defaults apply to what is left out.
  work?: Pick<WorkOptions, 'pollingIntervalSeconds' | 'batchSize' | 'localConcurrency'>;
};

// The consumers of the worker: each phase appends the entry of its queue (an entry per queue, so no
// queue is ever worked by a no-op). The webhook delivery of the payment simulator came in P6, the
// delayed expiry job, the cron sweeper and the daily cleanup in P7, and the confirmation email with
// its dead-letter handler in P8, and the refund with its dead-letter handler in P9.
export const HANDLER_ENTRIES: HandlerEntry[] = [
  deliveryEntry,
  expireEntry,
  sweepEntry,
  cleanupEntry,
  emailEntry,
  emailDlqEntry,
  refundEntry,
  refundDlqEntry,
];

// What the library stores for a failed job. pg-boss writes the error it is given into
// `pgboss.job.output`, every own property of it, and a `pg` error carries `detail`, which for a NOT
// NULL or CHECK violation is the whole failing row (an address, in three tables). So the handler's
// error is not passed on: a fresh one is, with the name, message, stack, code and constraint, which
// is what an operator needs to find the failing statement and nothing a row could be in.
export function storableError(err: unknown): Error {
  if (!(err instanceof Error)) return new Error('job handler threw a value that is not an error');
  const safe = new Error(err.message);
  safe.name = err.name;
  if (err.stack !== undefined) safe.stack = err.stack;
  for (const key of ['code', 'constraint'] as const) {
    const value = (err as Error & Record<string, unknown>)[key];
    if (typeof value === 'string' || typeof value === 'number') {
      Object.defineProperty(safe, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return safe;
}

// Starts a worker per entry, and its schedule if it has one. The queues must exist already: they
// are installed by `db:migrate`, never by a worker. A handler that throws is logged, with the
// queue and the job ids and no job data, and the error goes on to the library, which retries or
// dead-letters the job (design section 10).
export async function registerHandlers(
  boss: PgBoss,
  entries: HandlerEntry[],
  ctx: HandlerContext,
): Promise<{ registered: QueueName[] }> {
  const seen = new Set<QueueName>();
  for (const { queue } of entries) {
    if (seen.has(queue)) throw new Error(`more than one handler for ${queue}`);
    seen.add(queue);
  }

  const registered: QueueName[] = [];
  for (const entry of entries) {
    const log = ctx.log.child({ queue: entry.queue });
    await boss.work<object>(entry.queue, entry.work ?? {}, async (jobs) => {
      try {
        await entry.handle(jobs, { ...ctx, log });
      } catch (err) {
        log.error({ err, jobIds: jobs.map((job) => job.id) }, 'job handler failed');
        throw storableError(err);
      }
    });
    if (entry.schedule) await boss.schedule(entry.queue, entry.schedule.cron(ctx.config));
    registered.push(entry.queue);
  }
  return { registered };
}
