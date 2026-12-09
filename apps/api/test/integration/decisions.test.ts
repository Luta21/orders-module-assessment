import { randomUUID } from 'node:crypto';
import {
  ProblemJson,
  QUEUES,
  SimulatorDecisionResponse,
  StartAttemptResponse,
  type AttemptStatus,
} from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import { sql, type Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type {
  AttemptRow,
  CustomerRow,
  Database,
  OrderRow,
  ProductRow,
} from '../../src/db/types.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss, jobsOf } from '../support/boss.ts';
import { closeTestDb, resetDb } from '../support/db.ts';
import { makeAttempt, makeCustomer, makeOrder, makeProduct } from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { waitForLockWait } from '../support/locks.ts';

// I7, second half (design section 8, "Payment", step 2): the simulated bank's decision,
// `POST /api/simulator/payments/:ref/decision`. A decision is recorded once per payment reference,
// together with the id of the webhook event it will become, and the delivery job that carries that
// event is written in the same transaction. The requests go through the real application against a
// real Postgres. The concurrent cases are made deterministic with a row the test holds, never a sleep.

let ctx: TestApp;
let racers: Kysely<Database>; // a pool of its own for the transaction that holds a decision row
let baseline: Baseline;
let customer: CustomerRow;
let product: ProductRow;

beforeAll(async () => {
  ctx = await startTestApp({ configOverrides: { SIMULATOR_ENABLED: 'true' } });
  racers = createDb(inject('databaseUrl'), { max: 4 });
});

afterAll(async () => {
  await racers.destroy();
  await ctx.stop();
  await closeTestBoss();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(ctx.db);
  await clearJobs(ctx.db);
  customer = await makeCustomer(ctx.db);
  product = await makeProduct(ctx.db, { inStock: 10 });
  ctx.logs.length = 0;
  baseline = await captureBaseline(ctx.db);
});

afterEach(async () => {
  await assertInvariants(ctx.db, baseline);
});

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';
const EVENT_ID = /^evt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Decision = 'approve' | 'decline';

function decide(
  ref: string,
  payload: unknown = { decision: 'approve' },
  app: TestApp['app'] = ctx.app,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: `/api/simulator/payments/${ref}/decision`,
    payload: payload as object,
  });
}

function decisionOf(response: LightMyRequestResponse): SimulatorDecisionResponse {
  expect(response.statusCode, response.body).toBe(202);
  return SimulatorDecisionResponse.parse(response.json());
}

function problemOf(response: LightMyRequestResponse, status: number) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers['content-type']).toBe(PROBLEM_JSON);
  return ProblemJson.parse(response.json());
}

async function pendingOrder(o: { expiresInSeconds?: number } = {}): Promise<OrderRow> {
  return makeOrder(ctx.db, { customer, lines: [{ product, quantity: 1 }], ...o });
}

async function openAttempt(o: { expiresInSeconds?: number } = {}): Promise<AttemptRow> {
  return makeAttempt(ctx.db, await pendingOrder(o));
}

async function databaseNow(): Promise<number> {
  const { rows } = await sql<{ ms: string }>`
    select (extract(epoch from clock_timestamp()) * 1000)::bigint::text as ms`.execute(ctx.db);
  return Number(rows[0]?.ms);
}

const deliveryJobs = () => jobsOf(ctx.db, QUEUES.webhookDelivery);
const decisionRows = () =>
  ctx.db.selectFrom('simulator_decisions').selectAll().orderBy('provider_reference').execute();

// What a refused or repeated request must leave alone.
async function footprint() {
  const attempts = await ctx.db
    .selectFrom('payment_attempts')
    .select(['id', 'status', 'failure_reason', 'completed_at'])
    .orderBy('id')
    .execute();
  const orders = await ctx.db
    .selectFrom('orders')
    .select(['id', 'payment_status', 'order_status'])
    .orderBy('id')
    .execute();
  return {
    decisions: await decisionRows(),
    jobs: await jobsOf(ctx.db, QUEUES.webhookDelivery),
    allJobs: (await sql<{ n: number }>`select count(*)::int as n from pgboss.job`.execute(ctx.db))
      .rows[0]?.n,
    attempts,
    orders,
  };
}

// ---- recording a decision ------------------------------------------------------------------------

describe('a decision on an open attempt', () => {
  it('records an approval: 202, one decision row, one delivery job for payment.succeeded', async () => {
    const attempt = await openAttempt();

    const before = await databaseNow();
    const response = await decide(attempt.provider_reference, { decision: 'approve' });
    const after = await databaseNow();

    const body = decisionOf(response);
    expect(body).toMatchObject({
      providerReference: attempt.provider_reference,
      decision: 'approve',
    });
    // `decidedAt` is the database's own time, bracketed by two reads of the database's clock.
    expect(Date.parse(body.decidedAt)).toBeGreaterThanOrEqual(before - 1);
    expect(Date.parse(body.decidedAt)).toBeLessThanOrEqual(after + 1);

    const rows = await decisionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider_reference: attempt.provider_reference,
      decision: 'approve',
    });
    expect(rows[0]?.event_id).toMatch(EVENT_ID);

    const jobs = await deliveryJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toEqual({
      eventId: rows[0]?.event_id,
      type: 'payment.succeeded',
      providerReference: attempt.provider_reference,
      amountMinor: attempt.amount_minor,
      currency: attempt.currency,
      createdAt: body.decidedAt,
    });
  });

  it('records a decline: type payment.failed with the simulated bank as the reason', async () => {
    const attempt = await openAttempt();

    const body = decisionOf(await decide(attempt.provider_reference, { decision: 'decline' }));

    expect(body.decision).toBe('decline');
    const jobs = await deliveryJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toMatchObject({
      type: 'payment.failed',
      failureReason: 'declined_by_simulated_bank',
      providerReference: attempt.provider_reference,
      amountMinor: attempt.amount_minor,
      currency: attempt.currency,
    });
    expect((await decisionRows())[0]?.decision).toBe('decline');
  });

  it('does not change the attempt or the order: the webhook does that, later', async () => {
    const attempt = await openAttempt();
    const before = await footprint();

    decisionOf(await decide(attempt.provider_reference));

    const after = await footprint();
    expect(after.attempts).toEqual(before.attempts);
    expect(after.orders).toEqual(before.orders);
  });

  it('carries the amount and the currency of the attempt, not of anything else', async () => {
    const euro = await makeCustomer(ctx.db, { orderCurrency: 'EUR', deliveryCountry: 'IE' });
    const order = await makeOrder(ctx.db, { customer: euro, lines: [{ product, quantity: 3 }] });
    const attempt = await makeAttempt(ctx.db, order);

    decisionOf(await decide(attempt.provider_reference));

    expect((await deliveryJobs())[0]?.data).toMatchObject({
      amountMinor: order.total_minor,
      currency: 'EUR',
    });
  });

  it('accepts an attempt of an order that is overdue but not yet expired by the sweeper', async () => {
    // The simulator never looks at the deadline (call C7): a late approval is accepted and queued, and
    // the webhook refunds it as a late payment.
    const attempt = await openAttempt({ expiresInSeconds: -5 });

    decisionOf(await decide(attempt.provider_reference));

    expect(await decisionRows()).toHaveLength(1);
    expect(await deliveryJobs()).toHaveLength(1);
  });

  it('works for an attempt that the payment-attempts route just started', async () => {
    const order = await pendingOrder();
    const started = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/payment-attempts`,
    });
    expect(started.statusCode, started.body).toBe(201);
    const { attempt } = StartAttemptResponse.parse(started.json());

    const body = decisionOf(await decide(attempt.providerReference));

    expect(body.providerReference).toBe(attempt.providerReference);
    expect((await deliveryJobs())[0]?.data).toMatchObject({
      providerReference: attempt.providerReference,
      amountMinor: attempt.amountMinor,
    });
  });
});

// ---- the same decision, and the other one -------------------------------------------------------

describe('a decision made twice', () => {
  it('answers the same decision again with 202 and the original, and queues nothing more', async () => {
    const attempt = await openAttempt();
    const first = decisionOf(await decide(attempt.provider_reference, { decision: 'approve' }));
    const rowsAfterFirst = await decisionRows();
    const jobsAfterFirst = await deliveryJobs();

    const second = decisionOf(await decide(attempt.provider_reference, { decision: 'approve' }));

    expect(second).toEqual(first); // the stored decision, with its original time
    expect(await decisionRows()).toEqual(rowsAfterFirst); // one row, the same event id
    const jobs = await deliveryJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs).toEqual(jobsAfterFirst);
    expect(jobs[0]?.data).toMatchObject({ eventId: rowsAfterFirst[0]?.event_id });
  });

  it.each([
    ['approve', 'decline'],
    ['decline', 'approve'],
  ] as const)(
    'refuses %s after %s, before the webhook has been applied: 409 decision_already_made',
    async (first, second) => {
      const attempt = await openAttempt();
      decisionOf(await decide(attempt.provider_reference, { decision: first }));
      const before = await footprint();

      const problem = problemOf(
        await decide(attempt.provider_reference, { decision: second }),
        409,
      );

      expect(problem.code).toBe('decision_already_made');
      expect(await footprint()).toEqual(before);
      expect((await decisionRows())[0]?.decision).toBe(first);
      expect(await deliveryJobs()).toHaveLength(1);
    },
  );
});

// ---- an attempt that is not open ------------------------------------------------------------------

describe('decisions on two references', () => {
  it('keeps each reference to its own decision, in a replay and in a refusal', async () => {
    const a = await openAttempt();
    const orderB = await makeOrder(ctx.db, { customer, lines: [{ product, quantity: 3 }] });
    const b = await makeAttempt(ctx.db, orderB); // a different amount from a
    expect(b.amount_minor).not.toBe(a.amount_minor);
    decisionOf(await decide(a.provider_reference, { decision: 'approve' }));
    decisionOf(await decide(b.provider_reference, { decision: 'decline' }));

    // A replay reads the stored decision of its own reference, not of another.
    expect(decisionOf(await decide(a.provider_reference, { decision: 'approve' })).decision).toBe(
      'approve',
    );
    expect(decisionOf(await decide(b.provider_reference, { decision: 'decline' })).decision).toBe(
      'decline',
    );
    // And the other decision is refused for each.
    expect(problemOf(await decide(a.provider_reference, { decision: 'decline' }), 409).code).toBe(
      'decision_already_made',
    );
    expect(problemOf(await decide(b.provider_reference, { decision: 'approve' }), 409).code).toBe(
      'decision_already_made',
    );

    const rows = await decisionRows();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.event_id)).size).toBe(2);
    const jobs = await deliveryJobs();
    expect(jobs).toHaveLength(2);
    const byReference = new Map(jobs.map((job) => [job.data.providerReference, job.data]));
    expect(byReference.get(a.provider_reference)).toMatchObject({
      type: 'payment.succeeded',
      amountMinor: a.amount_minor,
    });
    expect(byReference.get(b.provider_reference)).toMatchObject({
      type: 'payment.failed',
      amountMinor: b.amount_minor,
    });
  });
});

describe('a decision on an attempt that is not open', () => {
  it.each(['failed', 'succeeded', 'succeeded_unapplied', 'cancelled'] as AttemptStatus[])(
    'is refused with 409 attempt_closed when the attempt is %s, and nothing is written',
    async (status) => {
      const attempt = await makeAttempt(ctx.db, await pendingOrder(), { status });
      const before = await footprint();

      const problem = problemOf(await decide(attempt.provider_reference), 409);

      expect(problem.code).toBe('attempt_closed');
      expect(await footprint()).toEqual(before);
      expect(await decisionRows()).toEqual([]);
      expect(await deliveryJobs()).toEqual([]);
    },
  );

  it('refuses an approval after a decline has been applied (I7)', async () => {
    // The decline reached the webhook and closed the attempt; the same reference cannot then be
    // approved. (Before the webhook applies it, the answer is decision_already_made, tested above.)
    const attempt = await makeAttempt(ctx.db, await pendingOrder(), {
      status: 'failed',
      failureReason: 'declined_by_simulated_bank',
    });

    const problem = problemOf(
      await decide(attempt.provider_reference, { decision: 'approve' }),
      409,
    );

    expect(problem.code).toBe('attempt_closed');
    expect(await deliveryJobs()).toEqual([]);
  });

  it('answers 404 unknown_payment_reference for a reference that no attempt has', async () => {
    await openAttempt(); // another attempt is open: the lookup is by reference, not "any attempt"
    const before = await footprint();

    const problem = problemOf(await decide('sim_pay_000000000000000000000000'), 404);

    expect(problem.code).toBe('unknown_payment_reference');
    expect(await footprint()).toEqual(before);
  });
});

// ---- the request ---------------------------------------------------------------------------------

describe('the decision request', () => {
  it.each([
    ['a third decision value', { decision: 'refund' }],
    ['an extra member', { decision: 'approve', amountMinor: 1 }],
    ['an empty object', {}],
    ['a decision that is not a string', { decision: 1 }],
    ['an upper-case decision', { decision: 'APPROVE' }],
  ])('is 400 validation_error for %s, and nothing is written', async (_name, payload) => {
    const attempt = await openAttempt();
    const before = await footprint();

    const problem = problemOf(await decide(attempt.provider_reference, payload), 400);

    expect(problem.code).toBe('validation_error');
    expect(await footprint()).toEqual(before);
  });

  it('is 400 validation_error with no body at all', async () => {
    const attempt = await openAttempt();

    const response = await ctx.app.inject({
      method: 'POST',
      url: `/api/simulator/payments/${attempt.provider_reference}/decision`,
    });

    expect(problemOf(response, 400).code).toBe('validation_error');
    expect(await decisionRows()).toEqual([]);
  });
});

describe('with the simulator switched off', () => {
  it('has no decision route: the generic 404 not_found, and nothing is written', async () => {
    const attempt = await openAttempt();
    const off = await startTestApp({ configOverrides: { SIMULATOR_ENABLED: 'false' } });
    try {
      const before = await footprint();

      const problem = problemOf(await decide(attempt.provider_reference, undefined, off.app), 404);

      expect(problem.code).toBe('not_found');
      expect(await footprint()).toEqual(before);
    } finally {
      await off.stop();
    }
  });

  it('is off unless asked for: the default configuration has no decision route', async () => {
    const attempt = await openAttempt();
    const byDefault = await startTestApp();
    try {
      const problem = problemOf(
        await decide(attempt.provider_reference, undefined, byDefault.app),
        404,
      );
      expect(problem.code).toBe('not_found');
    } finally {
      await byDefault.stop();
    }
  });
});

// ---- at the same time ------------------------------------------------------------------------------

class Rollback extends Error {}

describe('decisions at the same time', () => {
  it('gives five identical approvals one row, one job and five 202s with the same answer', async () => {
    const attempt = await openAttempt();

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => decide(attempt.provider_reference, { decision: 'approve' })),
    );

    const bodies = responses.map(decisionOf);
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(await decisionRows()).toHaveLength(1);
    expect(await deliveryJobs()).toHaveLength(1);
  });

  it('lets an approval and a decline race: one wins, the other is 409 decision_already_made', async () => {
    const attempt = await openAttempt();

    const [approve, decline] = await Promise.all([
      decide(attempt.provider_reference, { decision: 'approve' }),
      decide(attempt.provider_reference, { decision: 'decline' }),
    ]);

    const statuses = [approve.statusCode, decline.statusCode].sort();
    expect(statuses).toEqual([202, 409]);
    const loser = approve.statusCode === 409 ? approve : decline;
    expect(problemOf(loser, 409).code).toBe('decision_already_made');
    const rows = await decisionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.decision).toBe(approve.statusCode === 202 ? 'approve' : 'decline');
    expect(await deliveryJobs()).toHaveLength(1);
  });

  // A transaction owns the decision row for a reference (a first request that has not committed); the
  // request is started and `pg_stat_activity` shows it queued behind that row; only then does the
  // owner commit or roll back.
  async function behindUncommittedDecision(
    attempt: AttemptRow,
    held: Decision,
    finish: 'commit' | 'rollback',
    request: Decision,
  ): Promise<LightMyRequestResponse> {
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = racers
      .transaction()
      .execute(async (trx) => {
        await trx
          .insertInto('simulator_decisions')
          .values({
            provider_reference: attempt.provider_reference,
            decision: held,
            event_id: `evt_${randomUUID()}`,
          })
          .execute();
        locked.resolve();
        await release.promise;
        if (finish === 'rollback') throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    holder.catch((error: unknown) => locked.reject(error));
    await locked.promise;

    const response = decide(attempt.provider_reference, { decision: request });
    let waitFailure: Error | undefined;
    try {
      await waitForLockWait(ctx.db, { minWaiters: 1 });
    } catch (error) {
      waitFailure = error instanceof Error ? error : new Error(String(error));
    }
    release.resolve();
    const [owner, answer] = await Promise.allSettled([holder, response]);
    if (waitFailure !== undefined) throw waitFailure;
    if (owner.status === 'rejected') throw owner.reason as Error;
    if (answer.status === 'rejected') throw answer.reason as Error;
    return answer.value;
  }

  it('answers the same decision as a replay when the first request commits, and queues nothing itself', async () => {
    const attempt = await openAttempt();

    const response = await behindUncommittedDecision(attempt, 'approve', 'commit', 'approve');

    expect(decisionOf(response).decision).toBe('approve');
    expect(await decisionRows()).toHaveLength(1);
    // The owner here is a stand-in that wrote only the row, so any job would be the request's own.
    expect(await deliveryJobs()).toEqual([]);
  });

  it('refuses the other decision when the first request commits: 409 decision_already_made', async () => {
    const attempt = await openAttempt();

    const response = await behindUncommittedDecision(attempt, 'approve', 'commit', 'decline');

    expect(problemOf(response, 409).code).toBe('decision_already_made');
    expect((await decisionRows())[0]?.decision).toBe('approve');
    expect(await deliveryJobs()).toEqual([]);
  });

  it('makes the decision itself when the first request rolls back', async () => {
    const attempt = await openAttempt();

    const response = await behindUncommittedDecision(attempt, 'approve', 'rollback', 'decline');

    expect(decisionOf(response).decision).toBe('decline');
    expect((await decisionRows())[0]?.decision).toBe('decline');
    expect(await deliveryJobs()).toHaveLength(1);
  });
});

// ---- the job belongs to the transaction --------------------------------------------------------------

describe('the delivery job and the decision commit together', () => {
  it('leaves no job behind when the decision cannot be committed', async () => {
    const attempt = await openAttempt();
    // A trigger that fires at commit and refuses: the decision row and the job are both written in
    // the request's transaction, and both must go. A job written outside that transaction would stay.
    await sql`
      create function refuse_decisions() returns trigger language plpgsql as $$
      begin
        raise exception 'decision refused at commit';
      end $$`.execute(ctx.db);
    await sql`
      create constraint trigger refuse_decisions_at_commit
      after insert on simulator_decisions
      deferrable initially deferred
      for each row execute function refuse_decisions()`.execute(ctx.db);
    try {
      const response = await decide(attempt.provider_reference, { decision: 'approve' });

      expect(problemOf(response, 500).code).toBe('internal_error');
      expect(await decisionRows()).toEqual([]);
      expect(await deliveryJobs()).toEqual([]);
    } finally {
      await sql`drop trigger refuse_decisions_at_commit on simulator_decisions`.execute(ctx.db);
      await sql`drop function refuse_decisions()`.execute(ctx.db);
    }

    // The decision can be made once the fault is gone: nothing of the failed one is left.
    decisionOf(await decide(attempt.provider_reference, { decision: 'approve' }));
    expect(await deliveryJobs()).toHaveLength(1);
  });
});
