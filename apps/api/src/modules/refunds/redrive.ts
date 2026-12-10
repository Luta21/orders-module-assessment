import { QUEUES } from '@orders/shared';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import type { Database } from '../../db/types.ts';
import { enqueue } from '../../jobs/enqueue.ts';
import { lockOrder } from '../orders/lock.ts';

// Re-drive of a refund that is flagged unresolved (design section 8, "Refund"; call C18). A refund is
// flagged when the provider never gave a definite answer and the library ran out of retries (the
// refund is still `requested`), or when the provider declined the refund of a payment that could not
// be applied (an `unapplied_payment` refund, `failed`, which touches no order state). An operator who
// has fixed the cause runs `npm run refund:redrive -- <refundId>` and the same refund is queued again.
//
// It is one transaction, built like every other status change: lock the order first, then a guarded
// UPDATE that requires the flag, then the event and a fresh job in the same transaction (the outbox).
// The job names the same refund id, so the provider's idempotency key is the same one and a provider
// that already refunded answers "already refunded" instead of refunding twice. A job that cannot be
// written (`enqueue` throws) aborts the transaction, so the flag is never cleared without a job to
// act on it. Two operators, or one operator twice, queue behind the order lock; the second finds no
// flag and changes nothing.
//
// What it refuses: a refund that is not flagged (the worker still has it, or it is done), and an
// order refund that was declined. A declined order refund is not a fault: the order is `paid` again
// and the customer may ask for a refund again, which is a new refund with a new key.

export type RedriveOutcome = 'redriven' | 'not_redrivable' | 'unknown';

export type RedriveDeps = { db: Kysely<Database>; boss: PgBoss };

export async function redriveRefund(
  { db, boss }: RedriveDeps,
  refundId: string,
): Promise<RedriveOutcome> {
  // The order id comes from the row: the lock must be the row's own order. A plain read is enough to
  // find it (it never changes); the guarded write below decides who wins.
  const found = await db
    .selectFrom('refunds')
    .select('order_id')
    .where('id', '=', refundId)
    .executeTakeFirst();
  if (found === undefined) return 'unknown';

  return db.transaction().execute(async (trx) => {
    await lockOrder(trx, found.order_id);

    // The row keeps its key (its id), its amount, its attempt and its creation time. What goes back
    // is the waiting state: the flag, the failure of a declined run and the time it was closed.
    const reset = await trx
      .updateTable('refunds')
      .set({ status: 'requested', unresolved_at: null, failure_reason: null, completed_at: null })
      .where('id', '=', refundId)
      .where('unresolved_at', 'is not', null)
      .where((eb) =>
        eb.or([
          eb('status', '=', 'requested'),
          eb.and([eb('kind', '=', 'unapplied_payment'), eb('status', '=', 'failed')]),
        ]),
      )
      .returning(['id', 'order_id', 'kind'])
      .executeTakeFirst();
    if (reset === undefined) return 'not_redrivable';

    await trx
      .insertInto('order_events')
      .values({
        order_id: reset.order_id,
        type: 'refund_redriven',
        actor: 'system',
        data: JSON.stringify({ refundId: reset.id, kind: reset.kind }),
      })
      .execute();
    await enqueue(boss, trx, QUEUES.refund, { refundId: reset.id });
    return 'redriven';
  });
}
