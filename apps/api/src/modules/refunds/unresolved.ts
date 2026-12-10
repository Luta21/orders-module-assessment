import { sql } from 'kysely';
import type { HandlerContext } from '../../jobs/registry.ts';
import { lockOrder, readTime } from '../orders/lock.ts';

// The work of the refund dead-letter handler (design section 7, "Refund unresolved", and section 8,
// "Refund"). When the library has used up the retries of a `refund.process` job it writes a copy to
// the dead-letter queue with the original data (PB-8), so the data names the refund. This flags that
// refund for a person and does nothing else.
//
// What it does not do is the point of it: it never reverts the order to `paid`. The provider may
// already have moved the money, and a `paid` order would invite a second refund (call C18). The refund
// stays `requested`, so a late definite answer from the provider still applies and clears the flag
// (`processRefund` claims on `status = 'requested'` whether or not the flag is set). The way out for a
// refund that never answers is `npm run refund:redrive`.
//
// Like every status change it locks the order first and writes with a guarded UPDATE. The guard is
// the whole decision: the refund is still waiting (`requested`) and not yet flagged. So a delivery
// that comes twice (at-least-once), a refund that succeeded or was declined while the job sat in the
// dead-letter queue, and a refund that is already flagged (an unapplied payment that was declined)
// all write nothing, and no event is written for a write that did not happen.

export type UnresolvedOutcome = 'flagged' | 'unchanged';

export async function markRefundUnresolved(
  ctx: HandlerContext,
  refundId: string,
): Promise<UnresolvedOutcome> {
  const { db } = ctx;

  // The order id comes from the row, not from the job: the lock must be the row's own order. A plain
  // read is enough to find it (it never changes); the guarded write below decides.
  const found = await db
    .selectFrom('refunds')
    .select(['order_id', 'kind'])
    .where('id', '=', refundId)
    .executeTakeFirst();
  if (found === undefined) return 'unchanged';

  return db.transaction().execute(async (trx) => {
    await lockOrder(trx, found.order_id);
    // The flag is dated by the database clock, read after the lock was won (not `now()`, which is
    // the start of a transaction that may have waited for it).
    const { t } = await readTime(trx, found.order_id);

    const flagged = await trx
      .updateTable('refunds')
      .set({ unresolved_at: sql<string>`${t}::timestamptz` })
      .where('id', '=', refundId)
      .where('status', '=', 'requested')
      .where('unresolved_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (flagged === undefined) return 'unchanged';

    // Ids only: the trail is shown to staff and never holds an address.
    await trx
      .insertInto('order_events')
      .values({
        order_id: found.order_id,
        type: 'refund_unresolved',
        actor: 'system',
        data: JSON.stringify({ refundId, kind: found.kind, reason: 'retries_exhausted' }),
      })
      .execute();
    return 'flagged';
  });
}
