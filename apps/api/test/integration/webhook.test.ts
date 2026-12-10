import { randomUUID } from 'node:crypto';
import {
  ProblemJson,
  QUEUES,
  StartAttemptResponse,
  type AttemptDto,
  type NotAppliedReason,
  type PaymentStatus,
} from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import { sql, type Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { CustomerRow, Database, OrderRow, ProductRow } from '../../src/db/types.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss, jobsOf } from '../support/boss.ts';
import { closeTestDb, resetDb } from '../support/db.ts';
import { TEST_WEBHOOK_SECRET } from '../support/env.ts';
import {
  makeAttempt,
  makeCustomer,
  makeNotification,
  makeOrder,
  makeProduct,
  makeRefund,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { waitForLockWait } from '../support/locks.ts';
import {
  failingBoss,
  holdTransaction,
  postWebhook,
  signedEvent,
  startAppWithBoss,
  type SignedEvent,
} from '../support/webhook.ts';

// I11 (design section 8, "Payment", step 4): the payment webhook is safe to expose and safe to
// repeat. A request that is not signed, or not signed fresh, changes nothing; the same signed event
// has one effect however many times, and however many clients at once, it arrives; a handler that
// fails part-way leaves no trace, so the sender's retry is not swallowed; every payment that cannot be
// applied is refunded for its own amount and leaves the order alone. Real application, real Postgres;
// the races are made deterministic with a transaction the test holds, never a sleep.

let ctx: TestApp;
let racers: Kysely<Database>; // a pool of its own for the transactions a test holds open
let baseline: Baseline;
let customer: CustomerRow;
let product: ProductRow;

beforeAll(async () => {
  ctx = await startTestApp();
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
  customer = await makeCustomer(ctx.db, { email: 'buyer@example.com' });
  product = await makeProduct(ctx.db, { inStock: 10 });
  ctx.logs.length = 0;
  baseline = await captureBaseline(ctx.db);
});

afterEach(async () => {
  await assertInvariants(ctx.db, baseline);
});

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';

async function startPayment(order: OrderRow): Promise<AttemptDto> {
  const response = await ctx.app.inject({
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

// Everything a refused or repeated request must leave alone.
async function footprint() {
  return {
    orders: await ctx.db.selectFrom('orders').selectAll().orderBy('id').execute(),
    attempts: await ctx.db.selectFrom('payment_attempts').selectAll().orderBy('id').execute(),
    refunds: await ctx.db.selectFrom('refunds').selectAll().orderBy('id').execute(),
    notifications: await ctx.db
      .selectFrom('email_notifications')
      .selectAll()
      .orderBy('id')
      .execute(),
    events: await ctx.db.selectFrom('order_events').selectAll().orderBy('id').execute(),
    dedupe: await dedupeRows(),
    customers: await ctx.db.selectFrom('customers').selectAll().orderBy('id').execute(),
    jobs: (await sql<{ n: number }>`select count(*)::int as n from pgboss.job`.execute(ctx.db))
      .rows[0]?.n,
  };
}

// ---- the signature --------------------------------------------------------------------------------------

describe('I11: a request that is not signed, or not signed fresh', () => {
  const nowUnix = () => Math.floor(Date.now() / 1000);

  type Tamper = (event: SignedEvent, attempt: AttemptDto) => Parameters<typeof postWebhook>[2];
  const cases: Array<[string, Tamper, string]> = [
    [
      'no signature header',
      (event) => ({ headers: { 'content-type': event.headers['content-type'] } }),
      'malformed',
    ],
    [
      'a header that is not a signature',
      (event) => ({
        headers: { ...event.headers, 'payment-signature': 'v1=not-a-signature' },
      }),
      'malformed',
    ],
    ['another secret', () => undefined, 'mismatch'],
    [
      'a body changed after signing',
      (event, attempt) => ({
        rawBody: event.rawBody.replace(
          `"amountMinor":${attempt.amountMinor}`,
          `"amountMinor":${attempt.amountMinor + 1}`,
        ),
      }),
      'mismatch',
    ],
    [
      'a body that means the same but is not the bytes that were signed',
      (event) => ({ rawBody: `${event.rawBody}\n` }),
      'mismatch',
    ],
    ['a timestamp from long ago', () => undefined, 'stale'],
    ['a timestamp from the future', () => undefined, 'stale'],
  ];

  it.each(cases)(
    'answers 401 for %s, changes nothing and gives no hint',
    async (name, tamper, reason) => {
      const { attempt } = await payableOrder();
      const event =
        name === 'another secret'
          ? eventFor(attempt, { secret: 'not-the-secret-0000000000000000000000' })
          : name === 'a timestamp from long ago'
            ? eventFor(attempt, { t: nowUnix() - 400 })
            : name === 'a timestamp from the future'
              ? eventFor(attempt, { t: nowUnix() + 400 })
              : eventFor(attempt);
      const before = await footprint();
      ctx.logs.length = 0;

      const response = await postWebhook(ctx.app, event, tamper(event, attempt));

      const problem = problemOf(response, 401);
      expect(problem.code).toBe('invalid_signature');
      // Nothing in the answer says why: no detail, and none of the words of the reason.
      expect(problem.detail).toBeUndefined();
      expect(Object.keys(response.json<object>()).sort()).toEqual([
        'code',
        'requestId',
        'status',
        'title',
        'type',
      ]);
      expect(response.body).not.toMatch(/stale|mismatch|malformed|tolerance|secret|timestamp/i);
      expect(await footprint()).toEqual(before);

      // The operator can tell why, from the log, without the secret.
      const warnings = ctx.logs.filter((line) => line.includes('"reason"'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`"reason":"${reason}"`);
      expect(ctx.logs.join('\n')).not.toContain(TEST_WEBHOOK_SECRET);
    },
  );

  it('is judged before the body: an unsigned body that is not even an event is a 401', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/webhooks/payments',
      headers: { 'content-type': 'application/json' },
      payload: '[]',
    });
    expect(problemOf(response, 401).code).toBe('invalid_signature');
  });

  // Security review, findings 4 and 5: the signature is judged before the body is read. A body that
  // does not parse used to be refused by the parser with a 400 before the handler could look at the
  // signature, which told an unsigned caller something about its body.
  const UNPARSEABLE: Array<[string, string, string]> = [
    ['invalid JSON', 'application/json', '{"id": '],
    ['an empty JSON body', 'application/json', ''],
    ['a prototype-poisoning key', 'application/json', '{"a":"x","__proto__":{"admin":true}}'],
    ['a content type nobody parses', 'application/xml', '<event>x</event>'],
  ];

  it.each(UNPARSEABLE)(
    'answers 401, and nothing else, to an unsigned request with %s',
    async (_name, type, payload) => {
      await payableOrder();
      const before = await footprint();
      const response = await ctx.app.inject({
        method: 'POST',
        url: '/api/webhooks/payments',
        headers: { 'content-type': type },
        payload,
      });
      const problem = problemOf(response, 401);
      expect(problem.code).toBe('invalid_signature');
      expect(Object.keys(response.json<object>()).sort()).toEqual([
        'code',
        'requestId',
        'status',
        'title',
        'type',
      ]);
      expect(await footprint()).toEqual(before);
    },
  );

  it.each(UNPARSEABLE)(
    'answers 401 to a wrongly signed request with %s',
    async (_name, type, payload) => {
      const { attempt } = await payableOrder();
      const event = eventFor(attempt, {
        rawBody: payload,
        secret: 'not-the-secret-0000000000000000000000',
      });
      const response = await postWebhook(ctx.app, event, {
        headers: { ...event.headers, 'content-type': type },
      });
      expect(problemOf(response, 401).code).toBe('invalid_signature');
    },
  );

  it.each(UNPARSEABLE)(
    'answers 400 validation_error, and changes nothing, to a signed request with %s',
    async (_name, type, payload) => {
      const { attempt } = await payableOrder();
      const before = await footprint();
      const event = eventFor(attempt, { rawBody: payload });
      const response = await postWebhook(ctx.app, event, {
        headers: { ...event.headers, 'content-type': type },
      });
      const problem = problemOf(response, 400);
      expect(problem.code).toBe('validation_error');
      expect(response.body).not.toContain('event');
      expect(response.body).not.toContain('admin');
      expect(await footprint()).toEqual(before);
    },
  );

  it('answers a signed event with a member nobody defined with the fixed message, never the key', async () => {
    const { attempt } = await payableOrder();
    const before = await footprint();
    const body = {
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      createdAt: new Date().toISOString(),
      data: {
        providerReference: attempt.providerReference,
        amountMinor: attempt.amountMinor,
        currency: attempt.currency,
      },
      'zz<b>top-secret-key': 1,
    };
    const response = await postWebhook(
      ctx.app,
      eventFor(attempt, { rawBody: JSON.stringify(body) }),
    );
    const problem = problemOf(response, 400);
    expect(problem.code).toBe('validation_error');
    expect(response.json<{ errors: unknown[] }>().errors).toEqual([
      { path: '', message: 'Unrecognized member' },
    ]);
    expect(response.body).not.toContain('top-secret-key');
    expect(ctx.logs.join('\n')).not.toContain('top-secret-key');
    expect(await footprint()).toEqual(before);
  });

  it('accepts the bytes that were signed whatever their layout, because the signature is over the bytes', async () => {
    const { order, attempt } = await payableOrder();
    const event = eventFor(attempt);
    const pretty = JSON.stringify(JSON.parse(event.rawBody), null, 2);
    expect(pretty).not.toBe(event.rawBody);

    const response = await postWebhook(
      ctx.app,
      eventFor(attempt, { eventId: event.eventId, rawBody: pretty }),
    );

    expect(resultOf(response)).toBe('applied');
    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'paid' });
  });
});

// ---- the same event twice -----------------------------------------------------------------------------------

describe('I11: the same signed event, again', () => {
  it('has one effect: 200 applied, then 200 duplicate', async () => {
    const { order, attempt } = await payableOrder();
    const event = eventFor(attempt);

    expect(resultOf(await postWebhook(ctx.app, event))).toBe('applied');
    const afterFirst = await footprint();
    expect(resultOf(await postWebhook(ctx.app, event))).toBe('duplicate');
    // A retry is signed afresh, with the same event id: still the same event.
    expect(
      resultOf(await postWebhook(ctx.app, eventFor(attempt, { eventId: event.eventId }))),
    ).toBe('duplicate');

    expect(await footprint()).toEqual(afterFirst);
    expect(await customerOf()).toMatchObject({ completed_orders_count: 1 });
    expect(await notificationsOf(order.id)).toHaveLength(1);
    expect(await jobsOf(ctx.db, QUEUES.email)).toHaveLength(1);
    expect(
      (await eventsOf(order.id)).filter((row) => row.type === 'payment_succeeded'),
    ).toHaveLength(1);
    expect(await dedupeRows()).toHaveLength(1);
  });

  it('has one effect when two clients send it at once', async () => {
    const { order, attempt } = await payableOrder();
    const event = eventFor(attempt);

    const answers = await Promise.all([
      postWebhook(ctx.app, event),
      postWebhook(ctx.app, event),
      postWebhook(ctx.app, event),
    ]);

    expect(answers.map(resultOf).sort()).toEqual(['applied', 'duplicate', 'duplicate']);
    expect(await customerOf()).toMatchObject({ completed_orders_count: 1 });
    expect(await notificationsOf(order.id)).toHaveLength(1);
    expect(await jobsOf(ctx.db, QUEUES.email)).toHaveLength(1);
  });

  it('waits for a request that is still deciding, and answers duplicate when it commits', async () => {
    const { order, attempt } = await payableOrder();
    const event = eventFor(attempt);
    // The other request: it has inserted the event id and has not finished.
    const held = await holdTransaction(racers, async (trx) => {
      await trx
        .insertInto('webhook_events')
        .values({ provider: 'simulator', event_id: event.eventId })
        .execute();
    });

    const response = postWebhook(ctx.app, event);
    let outcome: LightMyRequestResponse;
    try {
      await waitForLockWait(ctx.db);
    } finally {
      await held.release('commit');
      outcome = await response;
    }

    expect(resultOf(outcome)).toBe('duplicate');
    // The holder wrote only the id, so any effect here would be this request's own.
    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'pending', paid_at: null });
    expect((await attemptsOf(order.id))[0]?.status).toBe('initiated');
    expect(await notificationsOf(order.id)).toEqual([]);
    expect(await jobsOf(ctx.db, QUEUES.email)).toEqual([]);
  });

  it('applies the payment itself when the request it waited for rolls back', async () => {
    const { order, attempt } = await payableOrder();
    const event = eventFor(attempt);
    const held = await holdTransaction(racers, async (trx) => {
      await trx
        .insertInto('webhook_events')
        .values({ provider: 'simulator', event_id: event.eventId })
        .execute();
    });

    const response = postWebhook(ctx.app, event);
    let outcome: LightMyRequestResponse;
    try {
      await waitForLockWait(ctx.db);
    } finally {
      await held.release('rollback');
      outcome = await response;
    }

    expect(resultOf(outcome)).toBe('applied');
    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'paid' });
    expect(await notificationsOf(order.id)).toHaveLength(1);
    expect(await dedupeRows()).toHaveLength(1);
  });
});

// ---- a reference nobody knows --------------------------------------------------------------------------------

describe('I11: an event for a reference that is not there (yet)', () => {
  it('is a 404 and leaves no dedupe row, so the same event works once the attempt exists', async () => {
    const order = await makeOrder(ctx.db, { customer, lines: [{ product, quantity: 1 }] });
    const reference = `sim_pay_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    const event = signedEvent({
      providerReference: reference,
      amountMinor: order.total_minor,
      currency: order.currency,
    });

    expect(problemOf(await postWebhook(ctx.app, event), 404).code).toBe(
      'unknown_payment_reference',
    );
    expect(await dedupeRows()).toEqual([]);
    expect(await eventsOf(order.id)).toEqual([]);

    await makeAttempt(ctx.db, order, { providerReference: reference });
    expect(resultOf(await postWebhook(ctx.app, event))).toBe('applied');
    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'paid' });
    expect(await dedupeRows()).toHaveLength(1);
  });
});

// ---- a success that cannot be applied -------------------------------------------------------------------------

type Setup = {
  order: OrderRow;
  attempt: AttemptDto;
  /** The event to send, and the amount and currency it carries. */
  event: SignedEvent;
  amountMinor: number;
  currency: 'GBP' | 'EUR';
  status: PaymentStatus;
};

// Every shape of "the money arrived but cannot be applied", each built from rows the real flow would
// produce (or, for the states no single request can reach, the factories), then hit with a signed
// success. The order's state is judged before the attempt's, so each reason is reachable.
const notAppliedCases: Array<[string, NotAppliedReason, () => Promise<Setup>]> = [
  [
    'a different amount',
    'amount_mismatch',
    async () => {
      const { order, attempt } = await payableOrder();
      const amountMinor = attempt.amountMinor + 5;
      return {
        order,
        attempt,
        event: eventFor(attempt, { amountMinor }),
        amountMinor,
        currency: attempt.currency,
        status: 'pending',
      };
    },
  ],
  [
    'a different currency',
    'amount_mismatch',
    async () => {
      const { order, attempt } = await payableOrder();
      const currency = attempt.currency === 'GBP' ? 'EUR' : 'GBP';
      return {
        order,
        attempt,
        event: eventFor(attempt, { currency }),
        amountMinor: attempt.amountMinor,
        currency,
        status: 'pending',
      };
    },
  ],
  [
    'an order past its deadline',
    'expired',
    async () => {
      const { order, attempt } = await payableOrder();
      await backdate(order.id);
      return {
        order,
        attempt,
        event: eventFor(attempt),
        amountMinor: attempt.amountMinor,
        currency: attempt.currency,
        status: 'pending',
      };
    },
  ],
  [
    'an expired order whose attempt was cancelled',
    'expired',
    async () => {
      const order = await makeOrder(ctx.db, {
        customer,
        lines: [{ product, quantity: 1 }],
        paymentStatus: 'expired',
      });
      const row = await makeAttempt(ctx.db, order, { status: 'cancelled' });
      // The factory sets the status directly and bumps no counter: the baseline is taken after it.
      baseline = await captureBaseline(ctx.db);
      const attempt = dto(row);
      return {
        order,
        attempt,
        event: eventFor(attempt),
        amountMinor: attempt.amountMinor,
        currency: attempt.currency,
        status: 'expired',
      };
    },
  ],
  [
    'an order that is past its deadline and a different amount (the amount is judged first)',
    'amount_mismatch',
    async () => {
      const { order, attempt } = await payableOrder();
      await backdate(order.id);
      const amountMinor = attempt.amountMinor + 1;
      return {
        order,
        attempt,
        event: eventFor(attempt, { amountMinor }),
        amountMinor,
        currency: attempt.currency,
        status: 'pending',
      };
    },
  ],
  [
    'an order that is already paid (a second attempt succeeds under a new event id)',
    'duplicate',
    () => settledOrderWithSecondAttempt('paid'),
  ],
  [
    'an order that is being refunded',
    'duplicate',
    () => settledOrderWithSecondAttempt('refund_pending'),
  ],
  ['an order that was refunded', 'duplicate', () => settledOrderWithSecondAttempt('refunded')],
  [
    'an attempt that was declined',
    'attempt_failed',
    async () => {
      const { order, attempt } = await payableOrder();
      expect(
        resultOf(await postWebhook(ctx.app, eventFor(attempt, { type: 'payment.failed' }))),
      ).toBe('failed_attempt');
      return {
        order,
        attempt,
        event: eventFor(attempt),
        amountMinor: attempt.amountMinor,
        currency: attempt.currency,
        status: 'pending',
      };
    },
  ],
];

function dto(row: Awaited<ReturnType<typeof makeAttempt>>): AttemptDto {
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

// An order that has been paid by one attempt (and has its confirmation), and a second attempt that
// is still open, which the provider then reports as paid as well.
async function settledOrderWithSecondAttempt(
  status: 'paid' | 'refund_pending' | 'refunded',
): Promise<Setup> {
  const order = await makeOrder(ctx.db, {
    customer,
    lines: [{ product, quantity: 1 }],
    paymentStatus: status,
  });
  const first = await makeAttempt(ctx.db, order, { status: 'succeeded' });
  await makeNotification(ctx.db, order);
  if (status === 'refund_pending') await makeRefund(ctx.db, order, first, { kind: 'order' });
  // The counters were not bumped by the factory: the baseline is taken after it.
  baseline = await captureBaseline(ctx.db);
  const second = dto(await makeAttempt(ctx.db, order));
  return {
    order,
    attempt: second,
    event: eventFor(second),
    amountMinor: second.amountMinor,
    currency: second.currency,
    status,
  };
}

describe('I11: a success that cannot be applied is refunded for its own amount', () => {
  it.each(notAppliedCases)('%s: reason %s', async (_name, reason, setup) => {
    const { order, attempt, event, amountMinor, currency, status } = await setup();
    const before = await orderOf(order.id);
    const customerBefore = await customerOf();
    const notificationsBefore = await notificationsOf(order.id);

    const response = await postWebhook(ctx.app, event);

    expect(resultOf(response)).toBe('not_applied');
    // The order is not touched.
    expect(await orderOf(order.id)).toEqual(before);
    expect(before.payment_status).toBe(status);
    expect(await customerOf()).toEqual(customerBefore);
    expect(await notificationsOf(order.id)).toEqual(notificationsBefore);
    expect(await jobsOf(ctx.db, QUEUES.email)).toEqual([]);

    // The attempt carries the money that was not applied.
    const stored = (await attemptsOf(order.id)).find((row) => row.id === attempt.id);
    expect(stored?.status).toBe('succeeded_unapplied');
    expect(stored?.completed_at).not.toBeNull();

    // The refund is for the event's amount and currency, which may not be the attempt's.
    const refunds = (await refundsOf(order.id)).filter((row) => row.kind === 'unapplied_payment');
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      status: 'requested',
      attempt_id: attempt.id,
      amount_minor: amountMinor,
      currency,
      unresolved_at: null,
    });
    const jobs = await jobsOf(ctx.db, QUEUES.refund);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toEqual({ refundId: refunds[0]?.id });

    const notApplied = (await eventsOf(order.id)).filter(
      (row) => row.type === 'payment_not_applied',
    );
    expect(notApplied).toHaveLength(1);
    expect(notApplied[0]).toMatchObject({ actor: 'provider' });
    expect(notApplied[0]?.data).toEqual({
      reason,
      attemptId: attempt.id,
      refundId: refunds[0]?.id,
      eventId: event.eventId,
      amountMinor,
      currency,
    });

    // Delivered again, the same event does nothing more.
    const refundsAfter = await refundsOf(order.id);
    expect(resultOf(await postWebhook(ctx.app, event))).toBe('duplicate');
    expect(await refundsOf(order.id)).toEqual(refundsAfter);
    expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(1);
  });
});

// ---- an event that is ignored ------------------------------------------------------------------------------------

describe('I11: an event that adds nothing', () => {
  it('ignores a second success for a payment that already succeeded, and warns once', async () => {
    const { order, attempt } = await payableOrder();
    resultOf(await postWebhook(ctx.app, eventFor(attempt)));
    const afterApply = await footprint();
    ctx.logs.length = 0;

    const again = eventFor(attempt); // a new event id for the same payment
    expect(resultOf(await postWebhook(ctx.app, again))).toBe('ignored');

    const after = await footprint();
    // Only the audit trail and the dedupe row grow.
    expect({ ...after, events: undefined, dedupe: undefined, jobs: undefined }).toEqual({
      ...afterApply,
      events: undefined,
      dedupe: undefined,
      jobs: undefined,
    });
    expect(after.events).toHaveLength(afterApply.events.length + 1);
    expect(after.jobs).toBe(afterApply.jobs);
    expect(after.dedupe).toHaveLength(2);
    const ignored = (await eventsOf(order.id)).filter(
      (row) => row.type === 'payment_event_ignored',
    );
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toMatchObject({ actor: 'provider' });
    expect(ignored[0]?.data).toMatchObject({
      reason: 'replay',
      attemptId: attempt.id,
      eventId: again.eventId,
    });
    expect(await customerOf()).toMatchObject({ completed_orders_count: 1 });
    expect(await refundsOf(order.id)).toEqual([]);

    const warnings = ctx.logs.filter((line) => line.includes('payment event ignored'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"level":40');
    expect(warnings[0]).toContain('"reason":"replay"');
  });

  it('ignores a second success for a payment that was refunded as unapplied', async () => {
    const { order, attempt } = await payableOrder();
    await backdate(order.id);
    expect(resultOf(await postWebhook(ctx.app, eventFor(attempt)))).toBe('not_applied');

    expect(resultOf(await postWebhook(ctx.app, eventFor(attempt)))).toBe('ignored');
    expect(await refundsOf(order.id)).toHaveLength(1);
    expect(await jobsOf(ctx.db, QUEUES.refund)).toHaveLength(1);
  });

  it.each(['succeeded', 'failed'] as const)(
    'ignores a decline for an attempt that is already %s',
    async (settled) => {
      const { order, attempt } = await payableOrder();
      resultOf(
        await postWebhook(
          ctx.app,
          eventFor(attempt, {
            type: settled === 'succeeded' ? 'payment.succeeded' : 'payment.failed',
          }),
        ),
      );

      const decline = eventFor(attempt, { type: 'payment.failed' });
      expect(resultOf(await postWebhook(ctx.app, decline))).toBe('ignored');

      const ignored = (await eventsOf(order.id)).filter(
        (row) => row.type === 'payment_event_ignored',
      );
      expect(ignored).toHaveLength(1);
      expect(ignored[0]?.data).toMatchObject({ reason: 'decline_on_settled_attempt' });
      expect((await attemptsOf(order.id))[0]?.status).toBe(settled);
      expect(await refundsOf(order.id)).toEqual([]);
    },
  );
});

// ---- bodies this route does not take -------------------------------------------------------------------------------

describe('I11: a signed body that is not a payment event this route handles', () => {
  it('answers 200 unknown_event_type for an event type it does not know, and writes nothing', async () => {
    const { attempt } = await payableOrder();
    const before = await footprint();
    ctx.logs.length = 0;
    const body = {
      id: `evt_${randomUUID()}`,
      type: 'payment.refunded',
      createdAt: new Date().toISOString(),
      data: { providerReference: attempt.providerReference },
    };

    const response = await postWebhook(ctx.app, eventFor(attempt, { eventId: body.id, body }));

    expect(resultOf(response)).toBe('unknown_event_type');
    expect(await footprint()).toEqual(before);
    const warnings = ctx.logs.filter((line) => line.includes('"level":40'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(body.id);
    expect(warnings[0]).not.toContain(attempt.providerReference);
  });

  it('answers 400 validation_error for JSON that is not an event, and writes nothing', async () => {
    const { attempt } = await payableOrder();
    const before = await footprint();
    const body = {
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      createdAt: new Date().toISOString(),
      data: { providerReference: attempt.providerReference, amountMinor: 'many', currency: 'GBP' },
    };

    const response = await postWebhook(ctx.app, eventFor(attempt, { body }));

    const problem = problemOf(response, 400);
    expect(problem.code).toBe('validation_error');
    expect(JSON.stringify(response.json())).toContain('data.amountMinor');
    expect(response.body).not.toContain('many');
    expect(await footprint()).toEqual(before);
  });
});

// ---- a handler that fails part-way ---------------------------------------------------------------------------------

describe('I11: a handler that fails leaves no trace, so the retry is not swallowed', () => {
  it('after a crash while queueing the confirmation, no dedupe row stays and the retry applies', async () => {
    const { order, attempt } = await payableOrder();
    const event = eventFor(attempt);
    const broken = await startAppWithBoss(await failingBoss(QUEUES.email, 'throw'));
    const before = await footprint();
    try {
      expect(problemOf(await postWebhook(broken.app, event), 500).code).toBe('internal_error');
    } finally {
      await broken.stop();
    }
    expect(await footprint()).toEqual(before);
    expect(await dedupeRows()).toEqual([]);

    expect(resultOf(await postWebhook(ctx.app, event))).toBe('applied');
    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'paid' });
  });

  it('after a crash while queueing the refund, no refund, no dedupe row and an attempt still open; the retry refunds', async () => {
    const { order, attempt } = await payableOrder();
    await backdate(order.id);
    const event = eventFor(attempt);
    const broken = await startAppWithBoss(await failingBoss(QUEUES.refund, 'null'));
    const before = await footprint();
    try {
      expect(problemOf(await postWebhook(broken.app, event), 500).code).toBe('internal_error');
    } finally {
      await broken.stop();
    }
    expect(await footprint()).toEqual(before);
    expect((await attemptsOf(order.id))[0]?.status).toBe('initiated');

    expect(resultOf(await postWebhook(ctx.app, event))).toBe('not_applied');
    expect(await refundsOf(order.id)).toHaveLength(1);
  });

  // Another writer, one that does not take the order lock, has the attempt row: it changes it and has
  // not committed. The request reads the attempt as it was (the old row), takes the order lock,
  // decides, and its guarded update of the attempt waits behind that writer. When the writer commits
  // the guard finds no row, and the request must fail with everything it had written.
  const changedUnder: Array<
    [string, 'payment.succeeded' | 'payment.failed', boolean, 'failed' | 'cancelled' | 'succeeded']
  > = [
    ['an applied payment', 'payment.succeeded', false, 'failed'],
    ['a decline', 'payment.failed', false, 'cancelled'],
    ['a payment that cannot be applied', 'payment.succeeded', true, 'succeeded'],
  ];

  it.each(changedUnder)(
    'aborts the whole outcome of %s when its attempt has changed under it',
    async (_name, type, late, changedTo) => {
      const { order, attempt } = await payableOrder();
      if (late) await backdate(order.id);
      const event = eventFor(attempt, { type });
      const held = await holdTransaction(racers, async (trx) => {
        await trx
          .updateTable('payment_attempts')
          .set({
            status: changedTo,
            failure_reason: 'changed elsewhere',
            completed_at: sql<string>`now()`,
          })
          .where('id', '=', attempt.id)
          .execute();
      });

      const response = postWebhook(ctx.app, event);
      let outcome: LightMyRequestResponse;
      try {
        await waitForLockWait(ctx.db);
      } finally {
        await held.release('commit');
        outcome = await response;
      }

      // The guard (`status = 'initiated'` and the like) finds no row: the request fails and takes the
      // order write, the counter, the notification, the refund and the dedupe row with it.
      expect(problemOf(outcome, 500).code).toBe('internal_error');
      expect(await orderOf(order.id)).toMatchObject({ payment_status: 'pending', paid_at: null });
      expect((await attemptsOf(order.id))[0]).toMatchObject({
        status: changedTo,
        failure_reason: 'changed elsewhere',
      });
      expect(await customerOf()).toMatchObject({ completed_orders_count: 0 });
      expect(await notificationsOf(order.id)).toEqual([]);
      expect(await refundsOf(order.id)).toEqual([]);
      expect(await dedupeRows()).toEqual([]);
      expect(await jobsOf(ctx.db, QUEUES.email)).toEqual([]);
      expect(await jobsOf(ctx.db, QUEUES.refund)).toEqual([]);
      expect((await eventsOf(order.id)).map((row) => row.type)).toEqual([
        'payment_attempt_started',
      ]);
    },
  );
});

// ---- the deadline is read after the lock ----------------------------------------------------------------------------

describe('I11: the deadline is judged after the order lock is won', () => {
  it('refuses to apply a payment whose order expired while the request waited for the lock', async () => {
    const { order, attempt } = await payableOrder({ expiresInSeconds: 3_600 });
    const event = eventFor(attempt);
    // The order has an hour to run. Another transaction holds its lock and moves the deadline to a
    // second from now: ahead of the instant the request's own transaction starts, so a decision read
    // from the start of that transaction (`now()`) would find the order in time, and behind the
    // instant at which the request finally wins the lock, which the test waits for on the database's
    // own clock.
    let deadline = '';
    const held = await holdTransaction(racers, async (trx) => {
      await trx.selectFrom('orders').select('id').where('id', '=', order.id).forUpdate().execute();
      const { rows } = await sql<{ d: string }>`
        update orders set expires_at = clock_timestamp() + interval '1 second'
        where id = ${order.id}
        returning expires_at::text as d`.execute(trx);
      deadline = rows[0]?.d ?? '';
    });

    const response = postWebhook(ctx.app, event);
    let outcome: LightMyRequestResponse;
    try {
      await waitForLockWait(ctx.db);
      // The request is queued behind the lock. Let the deadline pass before the lock is given up.
      const until = Date.now() + 10_000;
      for (;;) {
        const { rows } = await sql<{ past: boolean }>`
          select clock_timestamp() > ${deadline}::timestamptz as past`.execute(ctx.db);
        if (rows[0]?.past) break;
        if (Date.now() > until) throw new Error('the deadline did not pass');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      await held.release('commit');
      outcome = await response;
    }

    expect(resultOf(outcome)).toBe('not_applied');
    expect(await orderOf(order.id)).toMatchObject({ payment_status: 'pending', paid_at: null });
    const refunds = await refundsOf(order.id);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      kind: 'unapplied_payment',
      amount_minor: attempt.amountMinor,
    });
    const notApplied = (await eventsOf(order.id)).find((row) => row.type === 'payment_not_applied');
    expect(notApplied?.data).toMatchObject({ reason: 'expired' });
    expect(await notificationsOf(order.id)).toEqual([]);
  });
});

// ---- what the logs hold ------------------------------------------------------------------------------------------------

describe('what the webhook logs', () => {
  it('carries ids and reasons, never an address, the secret or a signature', async () => {
    const { attempt } = await payableOrder();
    const paid = eventFor(attempt);
    const bad = eventFor(attempt, { secret: 'not-the-secret-0000000000000000000000' });
    ctx.logs.length = 0;

    resultOf(await postWebhook(ctx.app, paid)); // applied
    resultOf(await postWebhook(ctx.app, paid)); // duplicate
    resultOf(await postWebhook(ctx.app, eventFor(attempt))); // ignored
    await postWebhook(ctx.app, bad); // 401
    await postWebhook(
      ctx.app,
      signedEvent({ providerReference: 'sim_pay_unknown', amountMinor: 100, currency: 'GBP' }),
    ); // 404

    const text = ctx.logs.join('\n');
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain('@');
    expect(text).not.toContain(TEST_WEBHOOK_SECRET);
    expect(text).not.toContain(paid.headers['payment-signature']);
    expect(text).not.toContain(bad.headers['payment-signature']);
  });
});
