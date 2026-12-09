import { randomUUID } from 'node:crypto';
import {
  QUEUES,
  type Currency,
  type SimulatorDecision,
  type SimulatorDecisionResponse,
} from '@orders/shared';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import type { Database } from '../../db/types.ts';
import { AppError } from '../../http/errors.ts';
import { enqueue } from '../../jobs/enqueue.ts';

// The simulated bank's decision (design section 8, "Payment", step 2; call C12). This module is part
// of the payment simulator, which production deletes: it stands in for the moment a real provider
// decides a payment and sends its signed webhook. Here the decision is recorded once per payment
// reference, and the delivery of the webhook that carries it is queued as a job.

/**
 * The job data of `provider.webhook-delivery`. Everything the webhook body needs is in it, including
 * the event id and the time of the decision, so every retry of the delivery sends the identical body
 * (only the signature, which carries the time of sending, differs).
 */
export type DeliveryData = {
  eventId: string;
  type: 'payment.succeeded' | 'payment.failed';
  providerReference: string;
  amountMinor: number;
  currency: Currency;
  /** Only on `payment.failed`. */
  failureReason?: string;
  /** The database time of the decision, as ISO text. */
  createdAt: string;
};

const DECLINE_REASON = 'declined_by_simulated_bank';

export type DecisionDeps = { db: Kysely<Database>; boss: PgBoss };

// Records a decision, in one transaction:
//  1. The attempt is looked up by its provider reference: none is 404 `unknown_payment_reference`,
//     and one that is not `initiated` is 409 `attempt_closed` (so a decline that has been applied
//     cannot be followed by an approval).
//  2. The decision is inserted, once per reference (`ON CONFLICT DO NOTHING`). When a row came back it
//     is this request's decision, and the delivery job is queued in this same transaction, so the job
//     exists if and only if the decision does. When none came back another request got there first:
//     the same decision again answers 202 with the stored one and queues nothing (a replay), and the
//     other decision is 409 `decision_already_made`. A concurrent request waits on the unique index
//     until the first one commits (then it is a replay) or rolls back (then it decides for itself).
//
// The simulator never looks at the order's deadline: an approval clicked after the deadline but
// before the sweeper has expired the order is accepted, and the webhook then refunds it as a late
// payment (call C7).
export async function recordDecision(
  deps: DecisionDeps,
  providerReference: string,
  decision: SimulatorDecision,
): Promise<{ status: 202; response: SimulatorDecisionResponse }> {
  const { db, boss } = deps;

  return db.transaction().execute(async (trx) => {
    const attempt = await trx
      .selectFrom('payment_attempts')
      .select(['status', 'amount_minor', 'currency'])
      .where('provider_reference', '=', providerReference)
      .executeTakeFirst();
    if (attempt === undefined) throw new AppError('unknown_payment_reference');
    if (attempt.status !== 'initiated') throw new AppError('attempt_closed');

    const inserted = await trx
      .insertInto('simulator_decisions')
      .values({
        provider_reference: providerReference,
        decision,
        event_id: `evt_${randomUUID()}`,
      })
      .onConflict((conflict) => conflict.column('provider_reference').doNothing())
      .returning(['event_id', 'decided_at'])
      .executeTakeFirst();

    if (inserted === undefined) {
      const stored = await trx
        .selectFrom('simulator_decisions')
        .select(['decision', 'decided_at'])
        .where('provider_reference', '=', providerReference)
        .executeTakeFirstOrThrow();
      if (stored.decision !== decision) throw new AppError('decision_already_made');
      return {
        status: 202,
        response: {
          providerReference,
          decision,
          decidedAt: stored.decided_at.toISOString(),
        },
      };
    }

    const decidedAt = inserted.decided_at.toISOString();
    const data: DeliveryData =
      decision === 'approve'
        ? {
            eventId: inserted.event_id,
            type: 'payment.succeeded',
            providerReference,
            amountMinor: attempt.amount_minor,
            currency: attempt.currency,
            createdAt: decidedAt,
          }
        : {
            eventId: inserted.event_id,
            type: 'payment.failed',
            providerReference,
            amountMinor: attempt.amount_minor,
            currency: attempt.currency,
            failureReason: DECLINE_REASON,
            createdAt: decidedAt,
          };
    await enqueue(boss, trx, QUEUES.webhookDelivery, data);

    return { status: 202, response: { providerReference, decision, decidedAt } };
  });
}
