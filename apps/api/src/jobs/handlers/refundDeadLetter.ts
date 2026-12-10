import { QUEUES } from '@orders/shared';
import { z } from 'zod';
import { markRefundUnresolved } from '../../modules/refunds/unresolved.ts';
import type { HandlerEntry } from '../registry.ts';

// The consumer of `refund.process.dlq` (design section 8, "Refund", and the dead-letter table of
// section 10). When the library has used up a job's retries it writes a copy to the dead-letter queue
// with the original job's data (PB-8), so the data here is the same `{ refundId }`. This is the only
// place a refund is flagged unresolved for running out of retries. The work is in
// `markRefundUnresolved`, which is idempotent under at-least-once delivery.
//
// The data is written by this application, but it is still checked: a job row can be written by hand,
// and a poison job must not be retried, since it would fail the same way every time.
const DeadLetterJob = z.object({ refundId: z.uuid() });

export const refundDlqEntry: HandlerEntry = {
  queue: QUEUES.refundDlq,
  handle: async (jobs, ctx) => {
    for (const job of jobs) {
      const parsed = DeadLetterJob.safeParse(job.data);
      if (!parsed.success) {
        // The job id only: the data is what was wrong with it. Returning completes the job, so the
        // library does not retry it.
        ctx.log.error(
          { jobId: job.id },
          'refund.process.dlq job has no valid refundId and was dropped',
        );
        continue;
      }
      const { refundId } = parsed.data;
      // A thrown error goes to the library, which retries on this queue's budget.
      const outcome = await markRefundUnresolved(ctx, refundId);
      ctx.log.info({ refundId, outcome }, 'refund dead-letter job handled');
    }
  },
};
