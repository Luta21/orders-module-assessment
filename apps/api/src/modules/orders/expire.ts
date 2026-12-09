import { sql, type Kysely } from 'kysely';
import type { Database } from '../../db/types.ts';
import { releaseStock } from '../catalog/stock.ts';
import { lockOrder, readTime } from './lock.ts';

// The one function that expires an order (design section 7, "Expire" row, and section 8, "Expiry").
// The delayed per-order job and the sweeper both call it, so they cannot disagree, and calling it
// twice, or from two workers at once, changes nothing the second time.
//
// One short transaction. The order is locked in a statement of its own, then the database clock is
// read in a later one (`readTime`), so a call that waited for the lock judges the deadline by the time
// after the wait. If the order is not `pending`, or its deadline is still ahead, nothing is written
// and the answer is `'noop'`: a delayed job that fires a hair early does nothing, and the sweeper is
// the guarantee that the order is expired a moment later.
//
// The writes follow the lock order of design section 6 (orders, then attempts, then products in
// ascending id, then customers), and each is a guarded UPDATE whose missing row throws, which aborts
// the transaction and everything written before it:
//
//  1. the order becomes `expired` / `cancelled`, stamped with `t`, the instant it was judged at;
//  2. its open attempt (at most one, by the partial unique index) becomes `cancelled`, so the
//     simulated bank refuses a decision on it and no `initiated` attempt outlives its order;
//  3. the reserved units go back, line by line;
//  4. the customer's abandoned count goes up by one;
//  5. the event `order_expired`, with ids only.
export async function expireOrder(
  db: Kysely<Database>,
  orderId: string,
): Promise<'expired' | 'noop'> {
  return db.transaction().execute(async (trx) => {
    const order = await lockOrder(trx, orderId);
    if (order === undefined) return 'noop';
    const { t, inTime } = await readTime(trx, orderId);
    if (order.payment_status !== 'pending' || inTime) return 'noop';

    // `t` is the database's own text of the instant, bound back as a timestamp: it never passes
    // through a JavaScript `Date`.
    const at = sql<string>`${t}::timestamptz`;
    const atDate = sql<Date>`${t}::timestamptz`;

    const expired = await trx
      .updateTable('orders')
      .set({ payment_status: 'expired', order_status: 'cancelled', expired_at: at })
      .where('id', '=', orderId)
      .where('payment_status', '=', 'pending')
      .where('expires_at', '<=', atDate)
      .returning('id')
      .executeTakeFirst();
    if (expired === undefined) throw new Error('expireOrder: the guarded write found no order');

    const cancelled = await trx
      .updateTable('payment_attempts')
      .set({ status: 'cancelled', completed_at: at })
      .where('order_id', '=', orderId)
      .where('status', '=', 'initiated')
      .returning('id')
      .execute();

    const lines = await trx
      .selectFrom('order_lines')
      .select(['product_id', 'quantity'])
      .where('order_id', '=', orderId)
      .execute();
    await releaseStock(
      trx,
      lines.map((line) => ({ productId: line.product_id, quantity: line.quantity })),
    );

    const counted = await trx
      .updateTable('customers')
      .set({ abandoned_orders_count: sql<number>`abandoned_orders_count + 1` })
      .where('id', '=', order.customer_id)
      .returning('id')
      .executeTakeFirst();
    if (counted === undefined) throw new Error('expireOrder: the guarded write found no customer');

    // Ids only: the trail is shown to staff and must never hold an address.
    const cancelledAttemptId = cancelled[0]?.id;
    await trx
      .insertInto('order_events')
      .values({
        order_id: orderId,
        type: 'order_expired',
        actor: 'system',
        data: JSON.stringify(cancelledAttemptId === undefined ? {} : { cancelledAttemptId }),
      })
      .execute();

    return 'expired';
  });
}
