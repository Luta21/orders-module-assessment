import { QUEUES } from '@orders/shared';
import { sql, type Transaction } from 'kysely';
import type { Database } from '../../db/types.ts';
import { resolveQueueSpec } from '../../jobs/queues.ts';
import type { HandlerContext } from '../../jobs/registry.ts';
import { releaseStock } from '../catalog/stock.ts';
import { lockOrder, readTime } from '../orders/lock.ts';
import { ORDER_STATUS_BY_PAYMENT } from '../orders/transitions.ts';
import { ProviderUnavailable, type RefundOutcome } from '../payments/ports.ts';

// What one delivery of a `refund.process` job did (design section 8, "Refund"):
//   succeeded   the provider refunded and the answer was applied;
//   declined    the provider declined an order refund, and the order is payable again;
//   unresolved  the provider declined the refund of a payment that could not be applied: it is
//               flagged for a person, and the order was not touched;
//   stale       the provider answered, but another delivery had already settled this refund;
//   skipped     there was nothing to do: no such refund, or it is no longer waiting.
export type RefundResult = 'succeeded' | 'declined' | 'unresolved' | 'stale' | 'skipped';

const DEFAULT_CALL_TIMEOUT_SECONDS = 10;

// Runs the provider call and cuts it off when `ms` have passed, with the same error a provider
// gives when it does not answer. The port promises to throw `ProviderUnavailable` for a call that
// timed out, and a real adapter's own timeout is its business, but a call that never settles must
// not hold a job (and its heartbeat) for ever. This is a bound on a call, not a business time rule:
// no decision about an order is taken from it. `AbortSignal.timeout` is the platform's own timer.
function within<T>(call: Promise<T>, ms: number): Promise<T> {
  const signal = AbortSignal.timeout(ms);
  let onAbort: () => void = () => {};
  const cut = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(new ProviderUnavailable(`the refund provider did not answer within ${String(ms)} ms`));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // `Promise.race` listens to both, so a call that fails after it was cut off is not left unhandled.
  return Promise.race([call, cut]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}

// Ids and amounts only: the trail is shown to staff and must never hold an address.
async function recordEvent(
  trx: Transaction<Database>,
  orderId: string,
  type: 'refund_succeeded' | 'refund_declined' | 'refund_unresolved',
  actor: 'provider' | 'system',
  data: Record<string, unknown>,
): Promise<void> {
  await trx
    .insertInto('order_events')
    .values({ order_id: orderId, type, actor, data: JSON.stringify(data) })
    .execute();
}

// Carries out one refund. Three steps, as the design's saga notes have it:
//
//   0. A plain read decides whether there is anything to do. Nothing is locked.
//   1. The provider is called, outside any transaction, with the refund id as its key. No connection
//      and no lock is held while it answers. A timeout, or any error, is thrown: the job is retried
//      by the library with the same key, so the provider sees one refund however often it is asked.
//   2. One transaction applies the answer: the order is locked first, the refund row is claimed with
//      a guarded UPDATE (`status = 'requested'`), and only the delivery that wins the claim changes
//      anything else. A stale delivery (the refund was settled while this one waited) writes nothing.
//
// A crash between 1 and 2 leaves the refund `requested`; the retry asks the provider again with the
// same key and gets the same answer ("already refunded" is a success, design section 5).
//
// Order refunds change the order (`refunded` and the units back, or back to `paid` after a decline).
// A refund of a payment that could not be applied touches no order state and never restocks: the
// expiry already put the units back, and a duplicate payment never held any.
export async function processRefund(
  ctx: HandlerContext,
  refundId: string,
  o: { callTimeoutMs?: number } = {},
): Promise<RefundResult> {
  const { db, log, refund: provider } = ctx;

  const refund = await db
    .selectFrom('refunds')
    .innerJoin('payment_attempts', 'payment_attempts.id', 'refunds.attempt_id')
    .select([
      'refunds.id',
      'refunds.order_id',
      'refunds.kind',
      'refunds.status',
      'refunds.amount_minor',
      'refunds.currency',
      'payment_attempts.provider_reference as attempt_reference',
    ])
    .where('refunds.id', '=', refundId)
    .executeTakeFirst();
  if (refund === undefined) {
    // The id only: a job row can be written by hand, and nothing else about it is logged.
    log.error({ refundId }, 'refund job names a refund that does not exist');
    return 'skipped';
  }
  if (refund.status !== 'requested') return 'skipped';

  const callTimeoutMs =
    o.callTimeoutMs ??
    (resolveQueueSpec(QUEUES.refund, ctx.config).callTimeoutSeconds ??
      DEFAULT_CALL_TIMEOUT_SECONDS) * 1000;
  const outcome: RefundOutcome = await within(
    provider.refund({
      idempotencyKey: refund.id,
      providerReference: refund.attempt_reference,
      amountMinor: refund.amount_minor,
      currency: refund.currency,
    }),
    callTimeoutMs,
  );

  return db.transaction().execute(async (trx): Promise<RefundResult> => {
    const order = await lockOrder(trx, refund.order_id);
    if (order === undefined) throw new Error('processRefund: the refund names no order');
    // The instant the answer is applied at, read after the lock, carried as the database's own text
    // and bound back as a timestamp: it never passes through a JavaScript `Date`.
    const { t } = await readTime(trx, refund.order_id);
    const at = sql<string>`${t}::timestamptz`;
    const isOrderRefund = refund.kind === 'order';
    const summary = {
      refundId: refund.id,
      kind: refund.kind,
      amountMinor: refund.amount_minor,
      currency: refund.currency,
    };

    if (outcome.kind === 'succeeded') {
      const claimed = await trx
        .updateTable('refunds')
        .set({
          status: 'succeeded',
          provider_reference: outcome.providerRefundRef,
          failure_reason: null,
          unresolved_at: null,
          completed_at: at,
        })
        .where('id', '=', refund.id)
        .where('status', '=', 'requested')
        .returning('id')
        .executeTakeFirst();
      if (claimed === undefined) return 'stale';

      if (isOrderRefund) {
        await settleOrder(trx, order.id, 'refunded', at);
        const lines = await trx
          .selectFrom('order_lines')
          .select(['product_id', 'quantity'])
          .where('order_id', '=', order.id)
          .execute();
        await releaseStock(
          trx,
          lines.map((line) => ({ productId: line.product_id, quantity: line.quantity })),
        );
      }
      await recordEvent(trx, order.id, 'refund_succeeded', 'provider', summary);
      return 'succeeded';
    }

    // A definite decline. An order refund fails and the order is payable again. A refund of a payment
    // that could not be applied has no order to put back: it is flagged for a person instead.
    const claimed = await trx
      .updateTable('refunds')
      .set({
        status: 'failed',
        failure_reason: outcome.reason,
        unresolved_at: isOrderRefund
          ? null
          : sql<string>`coalesce(unresolved_at, ${t}::timestamptz)`,
        completed_at: at,
      })
      .where('id', '=', refund.id)
      .where('status', '=', 'requested')
      .returning('id')
      .executeTakeFirst();
    if (claimed === undefined) return 'stale';

    if (isOrderRefund) {
      await settleOrder(trx, order.id, 'paid', at);
      await recordEvent(trx, order.id, 'refund_declined', 'provider', {
        ...summary,
        reason: outcome.reason,
      });
      return 'declined';
    }
    await recordEvent(trx, order.id, 'refund_unresolved', 'system', {
      refundId: refund.id,
      kind: refund.kind,
      reason: 'declined',
    });
    return 'unresolved';
  });
}

// The one guarded write of the order: out of `refund_pending`, into `refunded` (stamped) or back to
// `paid`. The order was locked and the refund claimed, so a missing row is not a race but a state
// the design says cannot exist (a `requested` order refund on an order that is not waiting for it),
// and the transaction aborts rather than carry on.
async function settleOrder(
  trx: Transaction<Database>,
  orderId: string,
  to: 'refunded' | 'paid',
  at: ReturnType<typeof sql<string>>,
): Promise<void> {
  const moved = await trx
    .updateTable('orders')
    .set({
      payment_status: to,
      order_status: ORDER_STATUS_BY_PAYMENT[to],
      ...(to === 'refunded' ? { refunded_at: at } : {}),
    })
    .where('id', '=', orderId)
    .where('payment_status', '=', 'refund_pending')
    .returning('id')
    .executeTakeFirst();
  if (moved === undefined) {
    throw new Error('processRefund: the order is not waiting for this refund');
  }
}
