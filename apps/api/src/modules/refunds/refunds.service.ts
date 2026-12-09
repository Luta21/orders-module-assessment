import { QUEUES, type OrderDetailDto } from '@orders/shared';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { attachOrder, claimKey, hashRequest } from '../../db/idempotency.ts';
import type { Database } from '../../db/types.ts';
import { AppError } from '../../http/errors.ts';
import { enqueue } from '../../jobs/enqueue.ts';
import { loadOrderDetail } from '../orders/detail.ts';
import { lockOrder } from '../orders/lock.ts';
import { ORDER_STATUS_BY_PAYMENT } from '../orders/transitions.ts';

export type RefundRequestDeps = { db: Kysely<Database>; boss: PgBoss };

// Requests the full refund of a paid order (design section 7, "Refund requested", and section 8,
// "Refund"). Everything below is one transaction at READ COMMITTED: if any step throws, the order
// change, the refund, the job, the event and the idempotency key roll back together, so a rejected
// request leaves nothing behind and the same key can be sent again once the order allows it.
//
// The order is locked first, in a statement of its own (design section 6, lock order), and the key
// is claimed second. A concurrent duplicate therefore waits on the order lock, not on the key's
// unique index; when it gets the lock the first request has committed, and it finds its key and
// replays. Inside the scope `order.refund:{orderId}` the request hash never differs, so the key
// cannot be "reused for another request" here: a mismatch would be a bug.
//
// The money goes nowhere in this transaction. The job it leaves is the outbox entry: the worker
// calls the refund provider, outside any transaction, with the refund id as the provider's key.
export async function requestRefund(
  deps: RefundRequestDeps,
  input: { orderId: string; idempotencyKey: string },
): Promise<{ status: 202; order: OrderDetailDto }> {
  const { db, boss } = deps;

  return db.transaction().execute(async (trx) => {
    const order = await lockOrder(trx, input.orderId);
    if (order === undefined) throw new AppError('order_not_found');

    const scope = `order.refund:${order.id}`;
    const claim = await claimKey(
      trx,
      scope,
      input.idempotencyKey,
      hashRequest({ orderId: order.id }),
    );
    if (claim.kind === 'mismatch') {
      throw new Error('an idempotency key of a refund scope was claimed with another request');
    }
    if (claim.kind === 'replay') {
      // The order as it is now: the refund may have finished since the first answer.
      const existing = await loadOrderDetail(trx, claim.orderId);
      if (existing === undefined) {
        throw new Error('an idempotency key names an order that does not exist');
      }
      return { status: 202, order: existing };
    }

    // The one guarded write of the order. Both statuses change together (they are a CHECK pair).
    const moved = await trx
      .updateTable('orders')
      .set({
        payment_status: 'refund_pending',
        order_status: ORDER_STATUS_BY_PAYMENT.refund_pending,
      })
      .where('id', '=', order.id)
      .where('payment_status', '=', 'paid')
      .returning('id')
      .executeTakeFirst();
    // The problem names the status the order is in (the page refetches on it, design section 11).
    // The row was locked above, so the status read then is the status the guard saw.
    if (moved === undefined) {
      throw new AppError('refund_not_allowed', undefined, { paymentStatus: order.payment_status });
    }

    // The payment being reversed. A paid order has exactly one succeeded attempt, and it is only
    // ever written under the order lock held here, so this read is current.
    const attempt = await trx
      .selectFrom('payment_attempts')
      .select('id')
      .where('order_id', '=', order.id)
      .where('status', '=', 'succeeded')
      .executeTakeFirst();
    if (attempt === undefined) throw new Error(`paid order ${order.id} has no succeeded attempt`);

    // The refund is for the order's total, in the order's currency, never the attempt's figures.
    // The partial unique index on `(order_id)` for open or settled order refunds is the last guard.
    const created = await trx
      .insertInto('refunds')
      .values({
        order_id: order.id,
        kind: 'order',
        attempt_id: attempt.id,
        amount_minor: order.total_minor,
        currency: order.currency,
        status: 'requested',
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await enqueue(boss, trx, QUEUES.refund, { refundId: created.id });

    // Ids and amounts only: the trail is shown to staff and must never hold an address.
    await trx
      .insertInto('order_events')
      .values({
        order_id: order.id,
        type: 'refund_requested',
        actor: 'customer',
        data: JSON.stringify({
          refundId: created.id,
          amountMinor: order.total_minor,
          currency: order.currency,
        }),
      })
      .execute();

    await attachOrder(trx, scope, input.idempotencyKey, order.id);

    const detail = await loadOrderDetail(trx, order.id);
    if (detail === undefined) throw new Error(`order ${order.id} vanished inside its transaction`);
    return { status: 202, order: detail };
  });
}
