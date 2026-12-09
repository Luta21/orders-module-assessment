import { QUEUES } from '@orders/shared';
import { z } from 'zod';
import { expireOrder } from '../../modules/orders/expire.ts';
import type { HandlerEntry } from '../registry.ts';

// The consumer of `order.expire` (design section 8, "Expiry"): the delayed per-order job that
// `createOrder` writes with `startAfter` at the order's deadline. It is for precision only; the
// sweeper is the guarantee, so a job that fires a hair early, or finds the order paid, is a no-op.
// The job is written by this application in the order's own transaction, but the data is still
// checked, because a job row can be written by hand and a poison job must not be retried: it
// would fail the same way every time.
const ExpireJob = z.object({ orderId: z.uuid() });

export const expireEntry: HandlerEntry = {
  queue: QUEUES.expire,
  handle: async (jobs, ctx) => {
    for (const job of jobs) {
      const parsed = ExpireJob.safeParse(job.data);
      if (!parsed.success) {
        // The job id only: the data is what was wrong with it, and it is not logged. Returning
        // completes the job (a normal return ends it, PB-9), so the library does not retry it.
        ctx.log.error({ jobId: job.id }, 'order.expire job has no valid orderId and was dropped');
        continue;
      }
      // A thrown error goes to the library, which retries on the queue's budget (design section 10).
      const result = await expireOrder(ctx.db, parsed.data.orderId);
      ctx.log.info({ orderId: parsed.data.orderId, result }, 'order expiry job handled');
    }
  },
};
