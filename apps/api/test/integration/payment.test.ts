import { randomUUID } from 'node:crypto';
import {
  ProblemJson,
  QUEUES,
  SimulatorDecisionResponse,
  StartAttemptResponse,
  type AttemptDto,
} from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import pino from 'pino';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type { CustomerRow, OrderRow, ProductRow } from '../../src/db/types.ts';
import type { DeliveryData } from '../../src/modules/simulator/decisions.ts';
import { deliverWebhook } from '../../src/modules/simulator/delivery.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss, jobsOf } from '../support/boss.ts';
import { closeTestDb, resetDb } from '../support/db.ts';
import { testConfig } from '../support/env.ts';
import { makeCustomer, makeOrder, makeProduct } from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import {
  failingBoss,
  fetchInto,
  postWebhook,
  signedEvent,
  startAppWithBoss,
} from '../support/webhook.ts';

// I6, the tail of I7 and I9 (design sections 7 and 8, "Payment", steps 2 to 4): a signed payment event
// reaches the application and the payment is applied once, or, when it cannot be applied, the money
// is queued for refund and the order is left alone. The attempt is always started through the real
// route, the event is signed the way the delivery job signs it, and the application and a real
// Postgres do the rest. What the signature check and the dedupe row guarantee is in webhook.test.ts.

let ctx: TestApp;
let baseline: Baseline;
let customer: CustomerRow;
let product: ProductRow;

const config = testConfig(inject('databaseUrl'), { SIMULATOR_ENABLED: 'true' });

beforeAll(async () => {
  ctx = await startTestApp({ configOverrides: { SIMULATOR_ENABLED: 'true' } });
});

afterAll(async () => {
  await ctx.stop();
  await closeTestBoss();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(ctx.db);
  await clearJobs(ctx.db);
  customer = await makeCustomer(ctx.db, { email: 'buyer@example.com' });
  product = await makeProduct(ctx.db, { inStock: 10 });
  ctx.logs.length = 0;
  baseline = await captureBaseline(ctx.db);
});

afterEach(async () => {
  await assertInvariants(ctx.db, baseline);
});

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';

async function startPayment(order: OrderRow, app: TestApp['app'] = ctx.app): Promise<AttemptDto> {
  const response = await app.inject({
    method: 'POST',
    url: `/api/orders/${order.id}/payment-attempts`,
  });
  expect(response.statusCode, response.body).toBe(201);
  return StartAttemptResponse.parse(response.json()).attempt;
}

async function payableOrder(o: { expiresInSeconds?: number } = {}) {
  const order = await makeOrder(ctx.db, { customer, lines: [{ product, quantity: 2 }], ...o });
  return { order, attempt: await startPayment(order) };
}

const eventFor = (attempt: AttemptDto, over: Partial<Parameters<typeof signedEvent>[0]> = {}) =>
  signedEvent({
    providerReference: attempt.providerReference,
    amountMinor: attempt.amountMinor,
    currency: attempt.currency,
    ...over,
  });

function resultOf(response: LightMyRequestResponse): string {
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ result: string }>().result;
}

function problemOf(response: LightMyRequestResponse, status: number) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers['content-type']).toBe(PROBLEM_JSON);
  return ProblemJson.parse(response.json());
}

const orderOf = (id: string) =>
  ctx.db.selectFrom('orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const attemptsOf = (orderId: string) =>
  ctx.db
    .selectFrom('payment_attempts')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
const eventsOf = (orderId: string) =>
  ctx.db
    .selectFrom('order_events')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('id')
    .execute();
const notificationsOf = (orderId: string) =>
  ctx.db.selectFrom('email_notifications').selectAll().where('order_id', '=', orderId).execute();
const refundsOf = (orderId: string) =>
  ctx.db.selectFrom('refunds').selectAll().where('order_id', '=', orderId).execute();
const customerOf = () =>
  ctx.db
    .selectFrom('customers')
    .selectAll()
    .where('id', '=', customer.id)
    .executeTakeFirstOrThrow();
const dedupeRows = () => ctx.db.selectFrom('webhook_events').selectAll().execute();

const backdate = (orderId: string) =>
  sql`update orders set expires_at = clock_timestamp() - interval '1 second' where id = ${orderId}`.execute(
    ctx.db,
  );

async function databaseNowMs(): Promise<number> {
  const { rows } = await sql<{ ms: string }>`
    select (extract(epoch from clock_timestamp()) * 1000)::bigint::text as ms`.execute(ctx.db);
  return Number(rows[0]?.ms);
}

const epochMs = (value: Date | string | null): number => new Date(value ?? NaN).getTime();

// ---- I6: a signed success is applied once -------------------------------------------------------------

describe('I6: a signed success for an open attempt', () => {
  it('pays the order, completes the attempt and counts the order for the customer', async () => {
    const { order, attempt } = await payableOrder();

    const before = await databaseNowMs();
    const response = await postWebhook(ctx.app, eventFor(attempt));
    const after = await databaseNowMs();

    expect(resultOf(response)).toBe('applied');
    const paid = await orderOf(order.id);
    expect(paid).toMatchObject({ payment_status: 'paid', order_status: 'confirmed' });
    // Decided at the instant read under the lock, so inside the window of the call, and in time.
    expect(epochMs(paid.paid_at)).toBeGreaterThanOrEqual(before);
    expect(epochMs(paid.paid_at)).toBeLessThanOrEqual(after);
    expect(epochMs(paid.paid_at)).toBeLessThan(epochMs(paid.expires_at));
    expect(paid.expired_at).toBeNull();

    const [stored] = await attemptsOf(order.id);
    expect(stored).toMatchObject({ id: attempt.id, status: 'succeeded', failure_reason: null });
    expect(stored?.completed_at).not.toBeNull();

    expect(await customerOf()).toMatchObject({
      completed_orders_count: 1,
      abandoned_orders_count: 0,
    });
    expect(await refundsOf(order.id)).toEqual([]);
  });

  it('queues the confirmation in the same transaction: one notification, one job that names it', async () => {
    const { order, attempt } = await payableOrder();
    // The customer changes their address after ordering: the confirmation goes to the stored one.
    await ctx.db
      .updateTable('customers')
      .set({ email: 'moved@example.com' })
      .where('id', '=', customer.id)
      .execute();

    resultOf(await postWebhook(ctx.app, eventFor(attempt)));

    const notifications = await notificationsOf(order.id);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      kind: 'order_confirmation',
      status: 'queued',
      to_email: 'buyer@example.com',
      attempts: 0,
      message_id: null,
    });
    const jobs = await jobsOf(ctx.db, QUEUES.email);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toEqual({ notificationId: notifications[0]?.id, orderId: order.id });
  });

  it('writes one payment_succeeded event by the provider, with ids and amounts and no address', async () => {
    const { order, attempt } = await payableOrder();
    const event = eventFor(attempt);

    resultOf(await postWebhook(ctx.app, event));

    const events = await eventsOf(order.id);
    expect(events.map((row) => row.type)).toEqual(['payment_attempt_started', 'payment_succeeded']);
    const succeeded = events[1];
    expect(succeeded?.actor).toBe('provider');
    expect(succeeded?.data).toEqual({
      attemptId: attempt.id,
      eventId: event.eventId,
      amountMinor: attempt.amountMinor,
      currency: attempt.currency,
    });
    expect(JSON.stringify(events)).not.toContain('@');
  });

  it('records the event id, so the same event is not applied again', async () => {
    const { attempt } = await payableOrder();
    const event = eventFor(attempt);

    resultOf(await postWebhook(ctx.app, event));

    expect(await dedupeRows()).toEqual([
      expect.objectContaining({ provider: 'simulator', event_id: event.eventId }),
    ]);
  });

  describe('the outbox is atomic', () => {
    it.each(['null', 'throw'] as const)(
      'when the confirmation cannot be queued (the producer %ss) nothing of the payment is kept',
      async (mode) => {
        const { order, attempt } = await payableOrder();
        const broken = await startAppWithBoss(await failingBoss(QUEUES.email, mode));
        try {
          const response = await postWebhook(broken.app, eventFor(attempt));

          expect(problemOf(response, 500).code).toBe('internal_error');
          expect(await orderOf(order.id)).toMatchObject({
            payment_status: 'pending',
            order_status: 'pending',
            paid_at: null,
          });
          expect((await attemptsOf(order.id))[0]?.status).toBe('initiated');
          expect(await notificationsOf(order.id)).toEqual([]);
          expect(await dedupeRows()).toEqual([]);
          expect(await customerOf()).toMatchObject({ completed_orders_count: 0 });
          expect(await jobsOf(ctx.db, QUEUES.email)).toEqual([]);
          expect((await eventsOf(order.id)).map((row) => row.type)).toEqual([
            'payment_attempt_started',
          ]);
        } finally {
          await broken.stop();
        }
      },
    );

    it('keeps no job when the commit itself fails: the job and the payment stand or fall together', async () => {
      const { order, attempt } = await payableOrder();
      await sql`
        create function refuse_notifications() returns trigger language plpgsql as $$
        begin
          raise exception 'notification refused at commit';
        end $$`.execute(ctx.db);
      await sql`
        create constraint trigger refuse_notifications_at_commit
        after insert on email_notifications
        deferrable initially deferred
        for each row execute function refuse_notifications()`.execute(ctx.db);
      const event = eventFor(attempt);
      try {
        expect(problemOf(await postWebhook(ctx.app, event), 500).code).toBe('internal_error');
        expect(await orderOf(order.id)).toMatchObject({ payment_status: 'pending' });
        expect(await notificationsOf(order.id)).toEqual([]);
        expect(await dedupeRows()).toEqual([]);
        // A job written outside the payment's transaction would still be here.
        expect(await jobsOf(ctx.db, QUEUES.email)).toEqual([]);
      } finally {
        await sql`drop trigger refuse_notifications_at_commit on email_notifications`.execute(
          ctx.db,
        );
        await sql`drop function refuse_notifications()`.execute(ctx.db);
      }

      // Nothing of the failed try is left: the same event, delivered again, applies.
      expect(resultOf(await postWebhook(ctx.app, event))).toBe('applied');
      expect(await jobsOf(ctx.db, QUEUES.email)).toHaveLength(1);
    });
  });
});

// ---- I7, the tail: a decline leaves the order payable --------------------------------------------------

describe('I7: a decline', () => {
  it('fails the attempt with its reason, leaves the order pending, and writes payment_failed', async () => {
    const { order, attempt } = await payableOrder();
    const event = eventFor(attempt, { type: 'payment.failed' });

    expect(resultOf(await postWebhook(ctx.app, event))).toBe('failed_attempt');

    expect(await orderOf(order.id)).toMatchObject({
      payment_status: 'pending',
      order_status: 'pending',
      paid_at: null,
    });
    const [stored] = await attemptsOf(order.id);
    expect(stored).toMatchObject({
      status: 'failed',
      failure_reason: 'declined_by_simulated_bank',
    });
    expect(stored?.completed_at).not.toBeNull();
    const events = await eventsOf(order.id);
    expect(events.map((row) => row.type)).toEqual(['payment_attempt_started', 'payment_failed']);
    expect(events[1]).toMatchObject({ actor: 'provider' });
    expect(events[1]?.data).toMatchObject({ attemptId: attempt.id, eventId: event.eventId });
    expect(await notificationsOf(order.id)).toEqual([]);
    expect(await jobsOf(ctx.db, QUEUES.email)).toEqual([]);
    expect(await customerOf()).toMatchObject({ completed_orders_count: 0 });
  });

  it('can be followed by a second attempt, which can be paid', async () => {
    const { order, attempt } = await payableOrder();
    resultOf(await postWebhook(ctx.app, eventFor(attempt, { type: 'payment.failed' })));

    const second = await startPayment(order);
    expect(second.id).not.toBe(attempt.id);
    expect(second.providerReference).not.toBe(attempt.providerReference);
    expect(resultOf(await postWebhook(ctx.app, eventFor(second)))).toBe('applied');

    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'paid' });
    expect((await attemptsOf(order.id)).map((row) => row.status).sort()).toEqual([
      'failed',
      'succeeded',
    ]);
    expect(await notificationsOf(order.id)).toHaveLength(1);
    expect(await customerOf()).toMatchObject({ completed_orders_count: 1 });
  });

  it('is not undone by a success forced onto the failed attempt: it is refunded and the order stays payable', async () => {
    const { order, attempt } = await payableOrder();
    resultOf(await postWebhook(ctx.app, eventFor(attempt, { type: 'payment.failed' })));

    const forced = eventFor(attempt);
    expect(resultOf(await postWebhook(ctx.app, forced))).toBe('not_applied');

    expect(await orderOf(order.id)).toMatchObject({
      payment_status: 'pending',
      order_status: 'pending',
      paid_at: null,
    });
    expect((await attemptsOf(order.id))[0]?.status).toBe('succeeded_unapplied');
    const refunds = await refundsOf(order.id);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      kind: 'unapplied_payment',
      status: 'requested',
      attempt_id: attempt.id,
      amount_minor: attempt.amountMinor,
      currency: attempt.currency,
    });
    const notApplied = (await eventsOf(order.id)).find((row) => row.type === 'payment_not_applied');
    expect(notApplied?.data).toMatchObject({ reason: 'attempt_failed', refundId: refunds[0]?.id });
    expect(await notificationsOf(order.id)).toEqual([]);
    expect(await customerOf()).toMatchObject({ completed_orders_count: 0 });

    // The customer can still pay for the order.
    const third = await startPayment(order);
    expect(resultOf(await postWebhook(ctx.app, eventFor(third)))).toBe('applied');
    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'paid' });
  });
});

// ---- I9: a payment that arrives after the deadline -------------------------------------------------------

describe('I9: a success after the deadline', () => {
  it('is recorded and refunded for the event amount, and the order is left alone', async () => {
    const { order, attempt } = await payableOrder();
    await backdate(order.id);
    const event = eventFor(attempt);

    expect(resultOf(await postWebhook(ctx.app, event))).toBe('not_applied');

    expect(await orderOf(order.id)).toMatchObject({
      payment_status: 'pending',
      order_status: 'pending',
      paid_at: null,
      expired_at: null,
    });
    const [stored] = await attemptsOf(order.id);
    expect(stored?.status).toBe('succeeded_unapplied');

    const refunds = await refundsOf(order.id);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      kind: 'unapplied_payment',
      status: 'requested',
      attempt_id: attempt.id,
      amount_minor: attempt.amountMinor,
      currency: attempt.currency,
      provider_reference: null,
      unresolved_at: null,
    });
    const jobs = await jobsOf(ctx.db, QUEUES.refund);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toEqual({ refundId: refunds[0]?.id });

    const events = await eventsOf(order.id);
    expect(events.map((row) => row.type)).toEqual([
      'payment_attempt_started',
      'payment_not_applied',
    ]);
    expect(events[1]).toMatchObject({ actor: 'provider' });
    expect(events[1]?.data).toEqual({
      reason: 'expired',
      attemptId: attempt.id,
      refundId: refunds[0]?.id,
      eventId: event.eventId,
      amountMinor: attempt.amountMinor,
      currency: attempt.currency,
    });

    expect(await notificationsOf(order.id)).toEqual([]);
    expect(await jobsOf(ctx.db, QUEUES.email)).toEqual([]);
    expect(await customerOf()).toMatchObject({
      completed_orders_count: 0,
      abandoned_orders_count: 0,
    });
  });

  it('is not applied when the event was signed in time and delivered after the deadline', async () => {
    const { order, attempt } = await payableOrder();
    const event = eventFor(attempt); // made, and signed, while the order was still open
    await backdate(order.id);

    expect(resultOf(await postWebhook(ctx.app, event))).toBe('not_applied');
    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'pending', paid_at: null });
  });

  it('goes the whole way from the simulated bank: decision, delivery job, webhook, refund queued', async () => {
    const { order, attempt } = await payableOrder();
    const decision = await ctx.app.inject({
      method: 'POST',
      url: `/api/simulator/payments/${attempt.providerReference}/decision`,
      payload: { decision: 'approve' },
    });
    expect(decision.statusCode, decision.body).toBe(202);
    SimulatorDecisionResponse.parse(decision.json());
    // The deadline passes between the click and the delivery.
    await backdate(order.id);

    const [job] = await jobsOf(ctx.db, QUEUES.webhookDelivery);
    await deliverWebhook(
      { data: job?.data as DeliveryData },
      { config, log: pino({ level: 'silent' }), fetch: fetchInto(ctx.app) },
    );

    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'pending' });
    expect((await attemptsOf(order.id))[0]?.status).toBe('succeeded_unapplied');
    expect(await refundsOf(order.id)).toHaveLength(1);
    expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(1);
  });

  it('goes the whole way to a paid order when the click is in time', async () => {
    const { order, attempt } = await payableOrder();
    const decision = await ctx.app.inject({
      method: 'POST',
      url: `/api/simulator/payments/${attempt.providerReference}/decision`,
      payload: { decision: 'approve' },
    });
    expect(decision.statusCode, decision.body).toBe(202);

    const [job] = await jobsOf(ctx.db, QUEUES.webhookDelivery);
    const data = job?.data as DeliveryData;
    const run = () =>
      deliverWebhook(
        { data },
        { config, log: pino({ level: 'silent' }), fetch: fetchInto(ctx.app) },
      );
    await run();
    // The same job delivered twice (at-least-once) changes nothing the second time.
    await run();

    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'paid' });
    expect(await customerOf()).toMatchObject({ completed_orders_count: 1 });
    expect(await notificationsOf(order.id)).toHaveLength(1);
    expect(await dedupeRows()).toHaveLength(1);
    expect(await refundsOf(order.id)).toEqual([]);
  });
});

describe('what the route says of a stranger', () => {
  it('knows nothing of an order it never saw: a signed event for an unknown reference is a 404', async () => {
    const event = signedEvent({
      providerReference: `sim_pay_${randomUUID().replaceAll('-', '').slice(0, 24)}`,
      amountMinor: 1_000,
      currency: 'GBP',
    });
    expect(problemOf(await postWebhook(ctx.app, event), 404).code).toBe(
      'unknown_payment_reference',
    );
    expect(await dedupeRows()).toEqual([]);
  });
});
