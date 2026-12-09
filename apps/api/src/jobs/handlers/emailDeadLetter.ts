import { QUEUES } from '@orders/shared';
import { z } from 'zod';
import { lockOrder } from '../../modules/orders/lock.ts';
import type { HandlerContext, HandlerEntry } from '../registry.ts';

// The consumer of `email.order-confirmation.dlq` (design section 8, "Confirmation email", step 3).
// When the library has used up a job's retries it writes a copy to the dead-letter queue with the
// original job's data (PB-8), so the data here is the same `{ notificationId, orderId }`. This is
// the only place a notification becomes `dead` for running out of retries.
//
// A late delivery must not undo a success: the guard is `status = 'queued'`, so a row that was sent
// (a retry that got through after the copy was made, or a re-drive) or is already dead is left
// alone, and no event is written for a write that did not happen.

const DeadLetterJob = z.object({ notificationId: z.uuid(), orderId: z.uuid() });

export type DeadLetterOutcome = 'dead' | 'unchanged';

export async function markDeadFromDeadLetter(
  ctx: HandlerContext,
  notificationId: string,
): Promise<DeadLetterOutcome> {
  const { db } = ctx;

  // The order id comes from the row, not from the job: the lock must be the row's own order.
  const notification = await db
    .selectFrom('email_notifications')
    .select(['id', 'order_id'])
    .where('id', '=', notificationId)
    .executeTakeFirst();
  if (notification === undefined) return 'unchanged';

  return db.transaction().execute(async (trx) => {
    await lockOrder(trx, notification.order_id);
    const marked = await trx
      .updateTable('email_notifications')
      .set({ status: 'dead' })
      .where('id', '=', notification.id)
      .where('status', '=', 'queued')
      .returning('id')
      .executeTakeFirst();
    if (marked === undefined) return 'unchanged';

    await trx
      .insertInto('order_events')
      .values({
        order_id: notification.order_id,
        type: 'email_dead',
        actor: 'system',
        data: JSON.stringify({ notificationId: notification.id, reason: 'retries_exhausted' }),
      })
      .execute();
    return 'dead';
  });
}

export const emailDlqEntry: HandlerEntry = {
  queue: QUEUES.emailDlq,
  handle: async (jobs, ctx) => {
    for (const job of jobs) {
      const parsed = DeadLetterJob.safeParse(job.data);
      if (!parsed.success) {
        ctx.log.error(
          { jobId: job.id },
          'email.order-confirmation.dlq job has no valid data and was dropped',
        );
        continue;
      }
      const { notificationId } = parsed.data;
      // A thrown error goes to the library, which retries on this queue's budget.
      const outcome = await markDeadFromDeadLetter(ctx, notificationId);
      ctx.log.info({ notificationId, outcome }, 'confirmation email dead-letter job handled');
    }
  },
};
