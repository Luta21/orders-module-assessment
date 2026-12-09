import { QUEUES } from '@orders/shared';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import type { Database } from '../../db/types.ts';
import { enqueue } from '../../jobs/enqueue.ts';
import { lockOrder } from '../orders/lock.ts';

// Re-drive of a dead confirmation email (design section 8, "Confirmation email", step 3; call C19).
// A notification is `dead` when the SMTP server refused it for good or the retry budget ran out. An
// operator who has fixed the cause runs `npm run email:redrive -- <notificationId>` and the email goes
// out once, to the same address and under the same Message-ID (it is derived from the order).
//
// It does not depend on any pg-boss re-drive API. It is one transaction, built like every other
// status change of a notification: lock the order first, then a guarded UPDATE that requires
// `status = 'dead'`, then the event and a fresh job in the same transaction (the outbox). Two
// operators, or one operator twice, queue behind the order lock; the second finds the row `queued`
// and changes nothing. A job that cannot be written (`enqueue` throws) aborts the transaction, so a
// notification is never `queued` without a job to send it.

export type RedriveOutcome = 'redriven' | 'not_dead' | 'not_found';

export type RedriveDeps = { db: Kysely<Database>; boss: PgBoss };

export async function redriveEmail(
  { db, boss }: RedriveDeps,
  notificationId: string,
): Promise<RedriveOutcome> {
  // The order id comes from the row: the lock must be the row's own order. A plain read is enough
  // to find it (it never changes); the guarded write below decides who wins.
  const notification = await db
    .selectFrom('email_notifications')
    .select('order_id')
    .where('id', '=', notificationId)
    .executeTakeFirst();
  if (notification === undefined) return 'not_found';

  return db.transaction().execute(async (trx) => {
    await lockOrder(trx, notification.order_id);

    // The row keeps its address, its kind and its order. What goes back is the budget: a fresh job
    // gets the queue's whole retry allowance, so the count of attempts and the last error of the
    // failed run start again.
    const reset = await trx
      .updateTable('email_notifications')
      .set({ status: 'queued', attempts: 0, last_error: null })
      .where('id', '=', notificationId)
      .where('status', '=', 'dead')
      .returning(['id', 'order_id'])
      .executeTakeFirst();
    if (reset === undefined) return 'not_dead';

    await trx
      .insertInto('order_events')
      .values({
        order_id: reset.order_id,
        type: 'email_redriven',
        actor: 'system',
        data: JSON.stringify({ notificationId: reset.id }),
      })
      .execute();
    await enqueue(boss, trx, QUEUES.email, { notificationId: reset.id, orderId: reset.order_id });
    return 'redriven';
  });
}
