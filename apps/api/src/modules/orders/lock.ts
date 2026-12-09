import { sql, type Transaction } from 'kysely';
import type { Db } from '../../db/tx.ts';
import type { Database, OrderRow } from '../../db/types.ts';

// The two statements every payment decision starts with (design section 7, "Payment outcome
// procedure"). They are separate on purpose: the order is locked in a statement of its own, and the
// database clock is read in a later one. A transaction that waited for the lock then judges the
// deadline by the time after the wait, not by the time it started: `now()` is frozen at the start of
// the transaction, so it would let a payment through that arrived after the order expired while the
// request was queued behind the lock.

/** Locks the order row (`FOR UPDATE`) and returns it, or `undefined` if there is no such order. */
export async function lockOrder(
  trx: Transaction<Database>,
  orderId: string,
): Promise<OrderRow | undefined> {
  return trx
    .selectFrom('orders')
    .selectAll()
    .where('id', '=', orderId)
    .forUpdate()
    .executeTakeFirst();
}

/**
 * The database clock now, and whether this order's deadline is still ahead of it, both decided by
 * the database from one reading of `clock_timestamp()`. `t` is the database's own text of the
 * timestamp, with its microseconds: it is carried as text and never through a JavaScript `Date`.
 * Call it after `lockOrder`, in the same transaction; with the lock held, the order's deadline
 * cannot change between this read and the writes that follow.
 */
export async function readTime(db: Db, orderId: string): Promise<{ t: string; inTime: boolean }> {
  const { rows } = await sql<{ t: string; in_time: boolean }>`
    with now_ as materialized (select clock_timestamp() as t)
    select now_.t::text as t, (orders.expires_at > now_.t) as in_time
    from now_
    join orders on orders.id = ${orderId}`.execute(db);
  const row = rows[0];
  if (row === undefined) throw new Error(`readTime: no order ${orderId}`);
  return { t: row.t, inTime: row.in_time };
}
