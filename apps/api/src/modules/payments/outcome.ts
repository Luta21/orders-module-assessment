import { PaymentWebhookEvent, QUEUES } from '@orders/shared';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { PgBoss } from 'pg-boss';
import type { Config } from '../../config/index.ts';
import type { AttemptRow, Database, OrderRow } from '../../db/types.ts';
import { AppError, issueMessage } from '../../http/errors.ts';
import { enqueue } from '../../jobs/enqueue.ts';
import type { Logger } from '../../jobs/registry.ts';
import { lockOrder, readTime } from '../orders/lock.ts';
import {
  decidePaymentEvent,
  ORDER_STATUS_BY_PAYMENT,
  type PaymentDecision,
} from '../orders/transitions.ts';
import { verifySignature } from './webhookSignature.ts';

// The payment webhook (design section 7, "Payment outcome procedure", and section 8, "Payment",
// step 4): a signed event from the provider becomes, in one transaction, either a paid order or a
// payment that is refunded and leaves the order alone.

export const WEBHOOK_RESULTS = [
  'applied',
  'failed_attempt',
  'not_applied',
  'ignored',
  'duplicate',
  'unknown_event_type',
] as const;
export type WebhookResult = (typeof WEBHOOK_RESULTS)[number];

export type OutcomeDeps = {
  db: Kysely<Database>;
  boss: PgBoss;
  config: Config;
  log: Logger;
};

// The route belongs to one provider, so the dedupe key is (provider, event id).
const PROVIDER = 'simulator';
const HANDLED_TYPES: readonly string[] = ['payment.succeeded', 'payment.failed'];

type Event = PaymentWebhookEvent;
type Outcome = {
  result: WebhookResult;
  // Absent for a duplicate: nothing was looked up.
  orderId?: string;
  // Set for an ignored event, logged once the transaction has committed.
  ignored?: { reason: string; attemptId: string };
};

// Handles one webhook delivery. The order of work is the order of trust:
//  1. The signature, over the bytes that were sent. Any failure is a 401 that says nothing of why
//     (the reason goes to the log), and nothing is read from the body before it holds.
//  2. A signed body whose `type` is a text this route does not handle is acknowledged and logged (200):
//     the sender cannot do anything with a refusal. Anything else must be an event (400 if it is not).
//  3. One transaction (below). Any error rolls all of it back, the dedupe row included, so the answer
//     is a 5xx and the sender's retry is handled as the first delivery.
export async function handleWebhook(
  deps: OutcomeDeps,
  input: {
    rawBody: Buffer;
    signature: string | undefined;
    // `undefined` when the body could not be parsed (the route does not refuse it, so that it is
    // judged here, after the signature, like any other body: it is not an event, 400).
    body: unknown;
  },
): Promise<{ result: WebhookResult }> {
  const { db, boss, config, log } = deps;

  const verdict = verifySignature(
    config.paymentWebhookSecret,
    input.signature,
    input.rawBody,
    Math.floor(Date.now() / 1000),
    config.webhookToleranceSeconds,
  );
  if (!verdict.ok) {
    log.warn({ reason: verdict.reason }, 'webhook signature rejected');
    throw new AppError('invalid_signature');
  }

  const { body } = input;
  if (
    typeof body === 'object' &&
    body !== null &&
    'type' in body &&
    typeof body.type === 'string' &&
    !HANDLED_TYPES.includes(body.type)
  ) {
    const eventId = 'id' in body && typeof body.id === 'string' ? body.id.slice(0, 64) : undefined;
    log.warn({ eventId }, 'webhook event type is not handled');
    return { result: 'unknown_event_type' };
  }
  const parsed = PaymentWebhookEvent.safeParse(body);
  if (!parsed.success) {
    // Where and what, never the value that was sent.
    throw new AppError('validation_error', undefined, {
      errors: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        // The fixed text for an unknown member: Zod's own quotes the key that was sent.
        message: issueMessage({ keyword: issue.code, message: issue.message }),
      })),
    });
  }
  const event = parsed.data;

  const outcome = await db.transaction().execute((trx) => decide(trx, boss, event));

  if (outcome.ignored !== undefined) {
    log.warn(
      {
        orderId: outcome.orderId,
        attemptId: outcome.ignored.attemptId,
        eventId: event.id,
        reason: outcome.ignored.reason,
      },
      'payment event ignored',
    );
  } else {
    log.info(
      { orderId: outcome.orderId, eventId: event.id, result: outcome.result },
      'payment event handled',
    );
  }
  return { result: outcome.result };
}

// The transaction, in the order of the design:
//  1. The dedupe row. A duplicate event id answers 200 and stops. A concurrent duplicate waits on the
//     unique index until the first request commits (then it is a duplicate) or rolls back (then it
//     is the first).
//  2. The attempt, by provider reference. None: 404, and the throw rolls the dedupe row back, so the
//     same event works once the attempt exists.
//  3. The order lock, in a statement of its own, and only then the database clock (`readTime`), so a
//     request that waited for the lock judges the deadline by the time after the wait.
//  4. The attempt again: it is written only under its order's lock, so this read is current.
//  5. The decision, and exactly the writes of the row the decision chose. Each is a guarded UPDATE
//     and a guard that finds no row throws: the transaction goes, whatever it had written.
async function decide(trx: Transaction<Database>, boss: PgBoss, event: Event): Promise<Outcome> {
  const fresh = await trx
    .insertInto('webhook_events')
    .values({ provider: PROVIDER, event_id: event.id })
    .onConflict((conflict) => conflict.columns(['provider', 'event_id']).doNothing())
    .returning('event_id')
    .executeTakeFirst();
  if (fresh === undefined) return { result: 'duplicate' };

  const found = await trx
    .selectFrom('payment_attempts')
    .select(['id', 'order_id'])
    .where('provider', '=', PROVIDER)
    .where('provider_reference', '=', event.data.providerReference)
    .executeTakeFirst();
  if (found === undefined) throw new AppError('unknown_payment_reference');

  const order = await lockOrder(trx, found.order_id);
  if (order === undefined) throw new Error('payment outcome: the order of an attempt is missing');
  const { t, inTime } = await readTime(trx, order.id);
  const attempt = await trx
    .selectFrom('payment_attempts')
    .selectAll()
    .where('id', '=', found.id)
    .executeTakeFirstOrThrow();

  const decision = decidePaymentEvent({
    order: { paymentStatus: order.payment_status, inTime },
    attempt: {
      status: attempt.status,
      amountMinor: attempt.amount_minor,
      currency: attempt.currency,
    },
    event: {
      type: event.type,
      amountMinor: event.data.amountMinor,
      currency: event.data.currency,
    },
  });
  return perform(trx, boss, { order, attempt, event, decision, t });
}

type Plan = {
  order: OrderRow;
  attempt: AttemptRow;
  event: Event;
  decision: PaymentDecision;
  // The database's own text of the instant the decision was made on, carried as text.
  t: string;
};

async function perform(trx: Transaction<Database>, boss: PgBoss, plan: Plan): Promise<Outcome> {
  const { order, attempt, event, decision, t } = plan;
  // `t` as the database's timestamp, for a value to write and for a comparison to make.
  const at = sql<string>`${t}::timestamptz`;
  const atDate = sql<Date>`${t}::timestamptz`;

  switch (decision.kind) {
    case 'apply': {
      // Order first (it is locked), then the attempt, then the customer: the lock order of design
      // section 7. Every effect carries `t`, so the payment is dated inside the deadline it was
      // judged against.
      guarded(
        await trx
          .updateTable('orders')
          .set({
            payment_status: 'paid',
            order_status: ORDER_STATUS_BY_PAYMENT.paid,
            paid_at: at,
          })
          .where('id', '=', order.id)
          .where('payment_status', '=', 'pending')
          .where('expires_at', '>', atDate)
          .returning('id')
          .executeTakeFirst(),
        'order to paid',
      );
      guarded(
        await trx
          .updateTable('payment_attempts')
          .set({ status: 'succeeded', completed_at: at })
          .where('id', '=', attempt.id)
          .where('status', '=', 'initiated')
          .returning('id')
          .executeTakeFirst(),
        'attempt to succeeded',
      );
      guarded(
        await trx
          .updateTable('customers')
          .set({ completed_orders_count: sql<number>`completed_orders_count + 1` })
          .where('id', '=', order.customer_id)
          .returning('id')
          .executeTakeFirst(),
        'completed orders count',
      );
      // The confirmation goes to the address the order was made with, and leaves only as a job.
      const notification = await trx
        .insertInto('email_notifications')
        .values({
          order_id: order.id,
          kind: 'order_confirmation',
          to_email: order.customer_email,
          status: 'queued',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await enqueue(boss, trx, QUEUES.email, {
        notificationId: notification.id,
        orderId: order.id,
      });
      await recordEvent(trx, order.id, 'payment_succeeded', {
        attemptId: attempt.id,
        eventId: event.id,
        amountMinor: event.data.amountMinor,
        currency: event.data.currency,
      });
      return { result: 'applied', orderId: order.id };
    }

    case 'fail_attempt': {
      guarded(
        await trx
          .updateTable('payment_attempts')
          .set({
            status: 'failed',
            failure_reason: event.data.failureReason ?? null,
            completed_at: at,
          })
          .where('id', '=', attempt.id)
          .where('status', '=', 'initiated')
          .returning('id')
          .executeTakeFirst(),
        'attempt to failed',
      );
      await recordEvent(trx, order.id, 'payment_failed', {
        attemptId: attempt.id,
        eventId: event.id,
        ...(event.data.failureReason !== undefined
          ? { failureReason: event.data.failureReason }
          : {}),
      });
      return { result: 'failed_attempt', orderId: order.id };
    }

    case 'ignored': {
      // A repeat of a settled payment under a new event id (call C24): nothing but the trail.
      await recordEvent(trx, order.id, 'payment_event_ignored', {
        reason: decision.reason,
        attemptId: attempt.id,
        eventId: event.id,
        type: event.type,
      });
      return {
        result: 'ignored',
        orderId: order.id,
        ignored: { reason: decision.reason, attemptId: attempt.id },
      };
    }

    case 'not_applied': {
      // The money arrived and the order cannot take it: the attempt records that, and the event's
      // own amount and currency go to the refund worker. The order is not touched.
      guarded(
        await trx
          .updateTable('payment_attempts')
          .set({
            status: 'succeeded_unapplied',
            completed_at: sql<string>`coalesce(completed_at, ${t}::timestamptz)`,
          })
          .where('id', '=', attempt.id)
          .where('status', 'in', ['initiated', 'cancelled', 'failed'])
          .returning('id')
          .executeTakeFirst(),
        'attempt to succeeded_unapplied',
      );
      const refund = await trx
        .insertInto('refunds')
        .values({
          order_id: order.id,
          kind: 'unapplied_payment',
          attempt_id: attempt.id,
          amount_minor: event.data.amountMinor,
          currency: event.data.currency,
          status: 'requested',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await enqueue(boss, trx, QUEUES.refund, { refundId: refund.id });
      await recordEvent(trx, order.id, 'payment_not_applied', {
        reason: decision.reason,
        attemptId: attempt.id,
        refundId: refund.id,
        eventId: event.id,
        amountMinor: event.data.amountMinor,
        currency: event.data.currency,
      });
      return { result: 'not_applied', orderId: order.id };
    }
  }
}

// A write that the decision says must happen and that finds no row is a bug (or a row changed by a
// writer that did not take the order lock): the transaction is abandoned, not carried on.
function guarded<T>(row: T | undefined, what: string): T {
  if (row === undefined)
    throw new Error(`payment outcome: the guarded write found no row (${what})`);
  return row;
}

// Ids and amounts only: the trail is shown to staff and must never hold an address.
async function recordEvent(
  trx: Transaction<Database>,
  orderId: string,
  type: 'payment_succeeded' | 'payment_failed' | 'payment_event_ignored' | 'payment_not_applied',
  data: Record<string, unknown>,
): Promise<void> {
  await trx
    .insertInto('order_events')
    .values({ order_id: orderId, type, actor: 'provider', data: JSON.stringify(data) })
    .execute();
}
