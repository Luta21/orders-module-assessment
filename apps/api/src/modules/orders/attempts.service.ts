import { randomUUID } from 'node:crypto';
import type { AttemptDto } from '@orders/shared';
import type { Kysely } from 'kysely';
import type { AttemptRow, Database } from '../../db/types.ts';
import { AppError } from '../../http/errors.ts';
import { ProviderUnavailable, type PaymentProvider } from '../payments/ports.ts';
import { lockOrder, readTime } from './lock.ts';

export type AttemptsServiceDeps = {
  db: Kysely<Database>;
  ports: { payment: PaymentProvider };
};

export function toAttemptDto(row: AttemptRow): AttemptDto {
  return {
    id: row.id,
    status: row.status,
    amountMinor: row.amount_minor,
    currency: row.currency,
    providerReference: row.provider_reference,
    failureReason: row.failure_reason,
    createdAt: row.created_at.toISOString(),
    completedAt: row.completed_at === null ? null : row.completed_at.toISOString(),
  };
}

// The database's text of a timestamp (`2026-12-09 13:19:00.123456+00`) as the ISO text of the DTOs.
// For display only: no decision reads a `Date` made from it.
const serverNowOf = (t: string): string => new Date(t).toISOString();

type Started = { status: 200 | 201; attempt: AttemptDto; serverNow: string };

// Starts a payment attempt (design section 8, "Payment", step 1). The caller needs no key of its own:
// at most one attempt per order is open (a partial unique index), so asking twice finds the first.
//
//  1. Read the order without a lock. It must exist, be `pending` and not past its deadline, else 404
//     or 409. An open attempt is returned at once (200): nothing is asked of the provider.
//  2. Call the provider, outside any transaction, keyed by the id the attempt will have. If the
//     provider does not answer, 503 and nothing is written.
//  3. One short transaction: lock the order, read the clock after the lock, check again that the order
//     is still payable (it may have expired or been paid while the provider call ran or while this
//     waited for the lock), return an open attempt that appeared meanwhile (200; the provider session
//     this call created is never approved, so it is inert), or insert the attempt and its event (201).
export async function startAttempt(deps: AttemptsServiceDeps, orderId: string): Promise<Started> {
  const { db, ports } = deps;

  // Step 1.
  const order = await db
    .selectFrom('orders')
    .select(['payment_status', 'total_minor', 'currency'])
    .where('id', '=', orderId)
    .executeTakeFirst();
  if (order === undefined) throw new AppError('order_not_found');
  const seen = await readTime(db, orderId);
  if (order.payment_status !== 'pending' || !seen.inTime) {
    throw new AppError('payment_not_allowed', undefined, { paymentStatus: order.payment_status });
  }
  const open = await db
    .selectFrom('payment_attempts')
    .selectAll()
    .where('order_id', '=', orderId)
    .where('status', '=', 'initiated')
    .executeTakeFirst();
  if (open !== undefined) {
    return { status: 200, attempt: toAttemptDto(open), serverNow: serverNowOf(seen.t) };
  }

  // Step 2: no transaction is open here, and no connection is held while the provider answers.
  const attemptId = randomUUID();
  let providerReference: string;
  try {
    ({ providerReference } = await ports.payment.createPayment({
      idempotencyKey: attemptId,
      amountMinor: order.total_minor,
      currency: order.currency,
    }));
  } catch (error) {
    if (error instanceof ProviderUnavailable) throw new AppError('service_unavailable');
    throw error;
  }

  // Step 3.
  return db.transaction().execute(async (trx): Promise<Started> => {
    const locked = await lockOrder(trx, orderId);
    if (locked === undefined) throw new AppError('order_not_found');
    const { t, inTime } = await readTime(trx, orderId);
    if (locked.payment_status !== 'pending' || !inTime) {
      throw new AppError('payment_not_allowed', undefined, {
        paymentStatus: locked.payment_status,
      });
    }

    const appeared = await trx
      .selectFrom('payment_attempts')
      .selectAll()
      .where('order_id', '=', orderId)
      .where('status', '=', 'initiated')
      .executeTakeFirst();
    if (appeared !== undefined) {
      return { status: 200, attempt: toAttemptDto(appeared), serverNow: serverNowOf(t) };
    }

    // The amount is the order's total as it is now, under the lock, not the figure read in step 1.
    const attempt = await trx
      .insertInto('payment_attempts')
      .values({
        id: attemptId,
        order_id: orderId,
        provider: 'simulator',
        provider_reference: providerReference,
        status: 'initiated',
        amount_minor: locked.total_minor,
        currency: locked.currency,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    // Ids and amounts only: the trail is shown to staff and must never hold an address.
    await trx
      .insertInto('order_events')
      .values({
        order_id: orderId,
        type: 'payment_attempt_started',
        actor: 'customer',
        data: JSON.stringify({ attemptId, amountMinor: locked.total_minor }),
      })
      .execute();

    return { status: 201, attempt: toAttemptDto(attempt), serverNow: serverNowOf(t) };
  });
}
