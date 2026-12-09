import { QUEUES } from '@orders/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { classifyEmailError } from '../../modules/notifications/classify.ts';
import { renderConfirmation } from '../../modules/notifications/renderer.ts';
import { loadOrderDetail } from '../../modules/orders/detail.ts';
import { lockOrder } from '../../modules/orders/lock.ts';
import type { HandlerContext, HandlerEntry } from '../registry.ts';

// The consumer of `email.order-confirmation` (design section 8, "Confirmation email", steps 2 and
// 3). The payment transaction wrote the notification row and this job together (the outbox); this
// handler sends the email and records what happened. Delivery is at-least-once, so everything here
// is safe to run twice:
//
//   - the notification row is the memory: a row that is not `queued` is never sent again;
//   - the Message-ID is derived from the order, so a second send (a crash between the send and the
//     write) carries the same id and a mail client can see the duplicate;
//   - every write is a guarded UPDATE under the order lock, and the event is written only when the
//     UPDATE returned a row.
//
// The SMTP call is made outside any transaction: no connection and no lock is held while a server
// is slow. The handler never reads the order's payment status. The confirmation says the order was
// paid, and a later refund does not make that untrue: whatever became of the order since, the one
// email the customer is owed is still sent.

const ConfirmationJob = z.object({ notificationId: z.uuid(), orderId: z.uuid() });

export type ConfirmationOutcome = 'sent' | 'skipped' | 'dead';

/** Stable per order, so a resend after a crash is recognisable as the same message. */
export const messageIdFor = (orderId: string): string =>
  `<order-confirmation-${orderId}@orders.local>`;

export async function sendConfirmationEmail(
  ctx: HandlerContext,
  notificationId: string,
): Promise<ConfirmationOutcome> {
  const { db, email, config } = ctx;

  // A plain read decides whether there is anything to send. The guarded writes below decide who
  // wins when two workers get here at once.
  const notification = await db
    .selectFrom('email_notifications')
    .select(['id', 'order_id', 'to_email', 'status'])
    .where('id', '=', notificationId)
    .executeTakeFirst();
  if (notification === undefined || notification.status !== 'queued') return 'skipped';

  const order = await loadOrderDetail(db, notification.order_id);
  if (order === undefined) {
    // A foreign key makes this impossible. If it ever happens the job should fail loudly, not vanish.
    throw new Error('confirmation email: the notification names an order that does not exist');
  }
  const rendered = renderConfirmation(order);
  const messageId = messageIdFor(notification.order_id);

  try {
    await email.send({
      to: notification.to_email,
      from: config.mailFrom,
      messageId,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });
  } catch (error: unknown) {
    return recordFailure(ctx, notification.id, notification.order_id, error);
  }

  return db.transaction().execute(async (trx) => {
    await lockOrder(trx, notification.order_id);
    const marked = await trx
      .updateTable('email_notifications')
      .set({
        status: 'sent',
        sent_at: sql<string>`clock_timestamp()`,
        message_id: messageId,
        attempts: sql<number>`attempts + 1`,
      })
      .where('id', '=', notification.id)
      .where('status', '=', 'queued')
      .returning('id')
      .executeTakeFirst();
    // No row: another worker finished this notification while we were sending. Nothing to record.
    if (marked === undefined) return 'skipped';

    await trx
      .insertInto('order_events')
      .values({
        order_id: notification.order_id,
        type: 'email_sent',
        actor: 'system',
        data: JSON.stringify({ notificationId: notification.id }),
      })
      .execute();
    return 'sent';
  });
}

// What a failed send leaves on the row, and what the job does next. A 5xx reply is permanent: the
// row is `dead` at once and the job completes (a retry would be refused the same way). Anything else
// is worth another try: the attempt is counted and the error is rethrown, so the library retries on
// the queue's budget and, once that runs out, hands the job to the dead-letter handler.
async function recordFailure(
  ctx: HandlerContext,
  notificationId: string,
  orderId: string,
  error: unknown,
): Promise<ConfirmationOutcome> {
  const failure = classifyEmailError(error);
  const permanent = failure.kind === 'permanent';

  const written = await ctx.db.transaction().execute(async (trx) => {
    await lockOrder(trx, orderId);
    const updated = await trx
      .updateTable('email_notifications')
      .set({
        attempts: sql<number>`attempts + 1`,
        // The text was cut and had its addresses replaced by the classifier.
        last_error: JSON.stringify({
          class: failure.class,
          smtpCode: failure.smtpCode,
          text: failure.text,
        }),
        ...(permanent ? { status: 'dead' as const } : {}),
      })
      .where('id', '=', notificationId)
      .where('status', '=', 'queued')
      .returning('id')
      .executeTakeFirst();
    if (updated === undefined) return false;

    if (permanent) {
      await trx
        .insertInto('order_events')
        .values({
          order_id: orderId,
          type: 'email_dead',
          actor: 'system',
          data: JSON.stringify({ notificationId, reason: 'permanent' }),
        })
        .execute();
    }
    return true;
  });

  // The row had already moved on (sent or dead elsewhere): a retry could only repeat that.
  if (!written) return 'skipped';
  if (permanent) return 'dead';

  // The error carries the class and the code, never the reply: a server's refusal usually quotes
  // the recipient, and the job's own record (and the log of the handler registry) keep the message.
  const code = failure.smtpCode === null ? '' : ` (${String(failure.smtpCode)})`;
  throw new Error(`confirmation email not sent: ${failure.class}${code}`);
}

export const emailEntry: HandlerEntry = {
  queue: QUEUES.email,
  // One job per fetch (no `work.batchSize`): a send is slow and its heartbeat belongs to one job.
  handle: async (jobs, ctx) => {
    for (const job of jobs) {
      const parsed = ConfirmationJob.safeParse(job.data);
      if (!parsed.success) {
        // The job id only: the data is what was wrong with it. Returning completes the job, so the
        // library does not retry something that would fail the same way every time.
        ctx.log.error(
          { jobId: job.id },
          'email.order-confirmation job has no valid data and was dropped',
        );
        continue;
      }
      const { notificationId } = parsed.data;
      try {
        const outcome = await sendConfirmationEmail(ctx, notificationId);
        ctx.log.info({ notificationId, outcome }, 'confirmation email job handled');
      } catch (error: unknown) {
        ctx.log.warn({ notificationId, outcome: 'retry' }, 'confirmation email will be retried');
        throw error;
      }
    }
  },
};
