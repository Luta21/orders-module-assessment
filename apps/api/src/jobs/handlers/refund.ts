import { QUEUES } from '@orders/shared';
import { z } from 'zod';
import { processRefund } from '../../modules/refunds/process.ts';
import type { HandlerEntry } from '../registry.ts';

// The consumer of `refund.process` (design section 8, "Refund"): the job that `requestRefund` and
// the payment outcome write in the same transaction as the refund row. All the work is in
// `processRefund`, which is idempotent under at-least-once delivery. This entry only reads the job.
//
// The data is written by this application, but it is still checked: a job row can be written by
// hand, and a poison job must not be retried, since it would fail the same way every time.
const RefundJob = z.object({ refundId: z.uuid() });

export const refundEntry: HandlerEntry = {
  queue: QUEUES.refund,
  // One job per fetch (no `work.batchSize`): a provider call is slow and the job's heartbeat belongs
  // to one refund.
  handle: async (jobs, ctx) => {
    for (const job of jobs) {
      const parsed = RefundJob.safeParse(job.data);
      if (!parsed.success) {
        // The job id only: the data is what was wrong with it. Returning completes the job, so the
        // library does not retry it.
        ctx.log.error(
          { jobId: job.id },
          'refund.process job has no valid refundId and was dropped',
        );
        continue;
      }
      const { refundId } = parsed.data;
      try {
        const outcome = await processRefund(ctx, refundId);
        ctx.log.info({ refundId, outcome }, 'refund job handled');
      } catch (error: unknown) {
        // The library retries on the queue's budget with the same key; the registry logs the error.
        ctx.log.warn({ refundId, outcome: 'retry' }, 'refund will be retried');
        throw error;
      }
    }
  },
};
