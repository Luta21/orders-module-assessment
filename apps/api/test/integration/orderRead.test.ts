import { randomUUID } from 'node:crypto';
import {
  OrderDetailDto,
  OrderListResponse,
  ProblemJson,
  StartAttemptResponse,
  type AttemptDto,
} from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import { sql } from 'kysely';
import pino from 'pino';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from 'vitest';
import type { CustomerRow, OrderRow, ProductRow } from '../../src/db/types.ts';
import type { HandlerContext } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { expireOrder } from '../../src/modules/orders/expire.ts';
import { processRefund } from '../../src/modules/refunds/process.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss } from '../support/boss.ts';
import { closeTestDb, resetDb } from '../support/db.ts';
import { testConfig } from '../support/env.ts';
import { makeCoupon, makeCustomer, makeOrder, makeProduct } from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import { postWebhook, signedEvent } from '../support/webhook.ts';

// I17, the detail cases (design section 9, `GET /orders/:id`): the whole order in one read, over the
// real application and a real Postgres. The states an order goes through are reached the way a client
// reaches them, through the routes: an order is created, an attempt is started, a signed payment event
// is posted, a refund is requested, and the work the worker does is run: an expiry, a refund. The
// factories only make the shop (a customer, a product, a coupon) and the orders whose state no route
// reaches (one that is overdue and not yet expired). The invariant checker runs after every test; its
// baseline is taken once the factory rows of the test exist, before anything is done through the API.

let ctx: TestApp;
let baseline: Baseline | undefined;
const refundProvider = new ScriptedRefundProvider();

beforeAll(async () => {
  ctx = await startTestApp();
});

afterAll(async () => {
  await ctx.stop();
  await closeTestBoss();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(ctx.db);
  await clearJobs(ctx.db);
  baseline = undefined;
  ctx.logs.length = 0;
  refundProvider.reset();
});

afterEach(async () => {
  if (baseline) await assertInvariants(ctx.db, baseline);
});

async function checked(): Promise<void> {
  baseline = await captureBaseline(ctx.db);
}

const PROBLEM_JSON = 'application/problem+json; charset=utf-8';

// ---- requests --------------------------------------------------------------------------------------

function getRaw(segment: string): Promise<LightMyRequestResponse> {
  return ctx.app.inject({ method: 'GET', url: `/api/orders/${segment}` });
}

async function detailOf(id: string): Promise<OrderDetailDto> {
  const response = await getRaw(id);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers['content-type']).toContain('application/json');
  return OrderDetailDto.parse(response.json());
}

function expectProblem(
  response: LightMyRequestResponse,
  status: number,
  code: string,
): ProblemJson {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers['content-type']).toBe(PROBLEM_JSON);
  const problem = ProblemJson.parse(response.json());
  expect(problem.code).toBe(code);
  return problem;
}

type Shop = { customer: CustomerRow; product: ProductRow };

// One customer and one product with plenty of stock, and the baseline taken before any order exists.
async function shop(): Promise<Shop> {
  const customer = await makeCustomer(ctx.db, {
    name: 'Rea Reader',
    email: 'rea.reader@example.com',
  });
  const product = await makeProduct(ctx.db, { name: 'Reader Chair', inStock: 100 });
  return { customer, product };
}

// A real order, made by `POST /api/orders`. Answers the raw body too, so a test can compare it with
// what the read answers.
async function createViaApi(
  { customer, product }: Shop,
  o: { quantity?: number; couponCode?: string; key?: string } = {},
): Promise<{ order: OrderDetailDto; raw: Record<string, unknown>; key: string }> {
  const key = o.key ?? randomUUID();
  const payload = {
    email: customer.email,
    lines: [{ productId: product.id, quantity: o.quantity ?? 2 }],
    ...(o.couponCode === undefined ? {} : { couponCode: o.couponCode }),
  };
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/orders',
    payload,
    headers: { 'idempotency-key': key },
  });
  expect(response.statusCode, response.body).toBe(201);
  return { order: OrderDetailDto.parse(response.json()), raw: response.json(), key };
}

async function startPayment(orderId: string): Promise<AttemptDto> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/payment-attempts`,
  });
  expect(response.statusCode, response.body).toBe(201);
  return StartAttemptResponse.parse(response.json()).attempt;
}

// The simulated bank's success, signed and posted the way the delivery job posts it. Answers the
// `result` of the webhook.
async function succeed(attempt: AttemptDto): Promise<string> {
  const response = await postWebhook(
    ctx.app,
    signedEvent({
      providerReference: attempt.providerReference,
      amountMinor: attempt.amountMinor,
      currency: attempt.currency,
    }),
  );
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ result: string }>().result;
}

// The simulated bank's decline of an attempt, signed and posted the same way. Answers the `result`.
async function decline(attempt: AttemptDto): Promise<string> {
  const response = await postWebhook(
    ctx.app,
    signedEvent({
      type: 'payment.failed',
      providerReference: attempt.providerReference,
      amountMinor: attempt.amountMinor,
      currency: attempt.currency,
    }),
  );
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ result: string }>().result;
}

// `POST /api/orders/:id/refund` with a fresh key: the order goes to `refund_pending` and a
// `refund.process` job is queued. Nothing else happens until a worker step is run.
async function requestRefund(orderId: string): Promise<OrderDetailDto> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/refund`,
    headers: { 'idempotency-key': randomUUID() },
  });
  expect(response.statusCode, response.body).toBe(202);
  return OrderDetailDto.parse(response.json());
}

// One delivery of a `refund.process` job, run the way the worker runs it, with the scripted provider
// answering in place of the simulated one.
function workerContext(): HandlerContext {
  return {
    db: ctx.db,
    config: testConfig(inject('databaseUrl'), {}),
    log: pino({ level: 'silent' }),
    email: new FakeEmailSender(),
    refund: refundProvider,
  };
}

// Moves the deadline `seconds` into the past. The expiry job has not run: this is the window between
// a deadline passing and the order being expired.
async function pastDeadline(orderId: string, seconds = 1): Promise<void> {
  await sql`update orders set expires_at = now() - make_interval(secs => ${seconds})
    where id = ${orderId}`.execute(ctx.db);
}

// The list says the same about the order as the detail does, for every field they share.
async function expectListAgrees(detail: OrderDetailDto): Promise<void> {
  const response = await ctx.app.inject({
    method: 'GET',
    url: `/api/orders?customerId=${detail.customerId}&limit=100`,
  });
  expect(response.statusCode, response.body).toBe(200);
  const item = OrderListResponse.parse(response.json()).items.find(
    (candidate) => candidate.id === detail.id,
  );
  expect(item, 'the order is on the list').toBeDefined();
  expect(item).toEqual({
    id: detail.id,
    orderNumber: detail.orderNumber,
    orderRef: detail.orderRef,
    customerId: detail.customerId,
    customerName: detail.customerName,
    currency: detail.currency,
    paymentStatus: detail.paymentStatus,
    orderStatus: detail.orderStatus,
    totalMinor: detail.totalMinor,
    lineCount: detail.lines.length,
    unitCount: detail.lines.reduce((sum, line) => sum + line.quantity, 0),
    createdAt: detail.createdAt,
    expiresAt: detail.expiresAt,
    availableActions: detail.availableActions,
  });
}

const typesOf = (detail: OrderDetailDto): string[] => detail.events.map((event) => event.type);

const NO_FLAGS = {
  hasUnresolvedRefund: false,
  hasUnappliedPayment: false,
  hasIgnoredPaymentEvent: false,
};

// ---- the same order, the same answer -----------------------------------------------------------------

describe('the answer of the read', () => {
  it('is the answer of the creation, apart from the clock, and parses as the detail', async () => {
    const s = await shop();
    await makeCoupon(ctx.db, s.customer, { code: 'SAVE10', discountBps: 1000 });
    await checked();

    const { order, raw } = await createViaApi(s, { quantity: 3, couponCode: ' save10 ' });
    expect(order.coupon).toEqual({ code: 'SAVE10', discountBps: 1000, category: null });
    expect(order.discountMinor).toBeGreaterThan(0);

    const response = await getRaw(order.id);
    expect(response.statusCode, response.body).toBe(200);
    const read = response.json<Record<string, unknown>>();
    expect(() => OrderDetailDto.parse(read)).not.toThrow();

    const { serverNow: createdAt, ...created } = raw;
    const { serverNow: readAt, ...answered } = read;
    expect(answered).toEqual(created);
    // Each carries its own reading of the database clock, and the read's is not before the create's.
    expect(Date.parse(String(readAt))).toBeGreaterThanOrEqual(Date.parse(String(createdAt)));
  });

  it('is what a replay of the creation answers once the order has moved on', async () => {
    const s = await shop();
    await checked();
    const { order, key } = await createViaApi(s);
    await succeed(await startPayment(order.id));

    const replay = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      payload: { email: s.customer.email, lines: [{ productId: s.product.id, quantity: 2 }] },
      headers: { 'idempotency-key': key },
    });
    expect(replay.statusCode, replay.body).toBe(201);
    const { serverNow: replayedAt, ...replayed } = replay.json<Record<string, unknown>>();
    const read = await getRaw(order.id);
    const { serverNow: readAt, ...answered } = read.json<Record<string, unknown>>();
    expect(replayed).toEqual(answered);
    expect(replayed.paymentStatus).toBe('paid');
    expect(typeof replayedAt).toBe('string');
    expect(typeof readAt).toBe('string');
  });
});

// ---- every state -------------------------------------------------------------------------------------

describe('an order in every state', () => {
  it('pending, with an open attempt: payable, nothing else yet', async () => {
    const s = await shop();
    await checked();
    const { order } = await createViaApi(s);
    const attempt = await startPayment(order.id);

    const detail = await detailOf(order.id);
    expect(detail).toMatchObject({
      paymentStatus: 'pending',
      orderStatus: 'pending',
      paidAt: null,
      expiredAt: null,
      refundedAt: null,
      availableActions: ['pay'],
      refunds: [],
      notifications: [],
      flags: NO_FLAGS,
    });
    expect(detail.attempts).toEqual([attempt]);
    expect(attempt.status).toBe('initiated');
    expect(typesOf(detail)).toEqual(['order_created', 'payment_attempt_started']);
    await expectListAgrees(detail);
  });

  it('paid through the payment loop: paid and confirmed, one attempt, one queued email, refundable', async () => {
    const s = await shop();
    await checked();
    const { order } = await createViaApi(s);
    const attempt = await startPayment(order.id);
    expect(await succeed(attempt)).toBe('applied');

    const detail = await detailOf(order.id);
    expect(detail).toMatchObject({
      paymentStatus: 'paid',
      orderStatus: 'confirmed',
      expiredAt: null,
      refundedAt: null,
      availableActions: ['refund'],
      refunds: [],
      flags: NO_FLAGS,
    });
    // The payment is dated by the instant the deadline was judged at, which is the attempt's own
    // completion, and that is inside the deadline.
    expect(detail.paidAt).not.toBeNull();
    expect(Date.parse(detail.paidAt ?? '')).toBeLessThan(Date.parse(detail.expiresAt));
    expect(detail.attempts).toEqual([
      { ...attempt, status: 'succeeded', completedAt: detail.paidAt },
    ]);
    expect(detail.notifications).toMatchObject([
      {
        kind: 'order_confirmation',
        status: 'queued',
        toEmail: s.customer.email,
        attempts: 0,
        lastError: null,
        sentAt: null,
      },
    ]);
    expect(typesOf(detail)).toEqual([
      'order_created',
      'payment_attempt_started',
      'payment_succeeded',
    ]);
    await expectListAgrees(detail);
  });

  it('expired by the expiry: cancelled, its open attempt cancelled with it, nothing to offer', async () => {
    const s = await shop();
    await checked();
    const { order } = await createViaApi(s);
    const attempt = await startPayment(order.id);
    await pastDeadline(order.id);
    expect(await expireOrder(ctx.db, order.id)).toBe('expired');

    const detail = await detailOf(order.id);
    expect(detail).toMatchObject({
      paymentStatus: 'expired',
      orderStatus: 'cancelled',
      paidAt: null,
      refundedAt: null,
      availableActions: [],
      refunds: [],
      notifications: [],
      flags: NO_FLAGS,
    });
    expect(detail.expiredAt).not.toBeNull();
    expect(detail.attempts).toEqual([
      { ...attempt, status: 'cancelled', completedAt: detail.expiredAt },
    ]);
    expect(typesOf(detail)).toEqual(['order_created', 'payment_attempt_started', 'order_expired']);
    expect(detail.events.at(-1)?.data).toEqual({ cancelledAttemptId: attempt.id });
    await expectListAgrees(detail);
  });

  it('paid after the deadline: left pending, the payment flagged and queued for refund', async () => {
    const s = await shop();
    await checked();
    const { order } = await createViaApi(s);
    const attempt = await startPayment(order.id);
    await pastDeadline(order.id);
    expect(await succeed(attempt)).toBe('not_applied');

    const detail = await detailOf(order.id);
    // The expiry has not run, so the order is still `pending`, and offers nothing: `pay` would only be
    // refused.
    expect(detail).toMatchObject({
      paymentStatus: 'pending',
      orderStatus: 'pending',
      paidAt: null,
      availableActions: [],
      notifications: [],
      flags: { ...NO_FLAGS, hasUnappliedPayment: true },
    });
    expect(detail.attempts).toMatchObject([{ id: attempt.id, status: 'succeeded_unapplied' }]);
    expect(detail.refunds).toMatchObject([
      {
        kind: 'unapplied_payment',
        status: 'requested',
        amountMinor: attempt.amountMinor,
        currency: attempt.currency,
        attemptId: attempt.id,
        unresolvedAt: null,
        completedAt: null,
      },
    ]);
    expect(typesOf(detail)).toEqual([
      'order_created',
      'payment_attempt_started',
      'payment_not_applied',
    ]);
    await expectListAgrees(detail);
  });

  // The two refund states are reached through the refund route and the refund worker's step, the way
  // a customer and the worker reach them. The step is run here by calling `processRefund` with a
  // scripted provider: no worker process is started, so the `refund.process` jobs stay queued.
  it('refund_pending: a requested refund and a failed refund of an unapplied payment beside it', async () => {
    const s = await shop();
    await checked();
    const { order } = await createViaApi(s);
    // The first attempt is declined; the second is approved and pays the order.
    const declined = await startPayment(order.id);
    expect(await decline(declined)).toBe('failed_attempt');
    const attempt = await startPayment(order.id);
    expect(await succeed(attempt)).toBe('applied');
    const requested = await requestRefund(order.id);
    expect(requested.refunds).toHaveLength(1);
    const orderRefund = requested.refunds[0];
    // A success for the declined attempt arrives afterwards. The order is already paid, so it is not
    // applied: the payment is queued for refund as an unapplied payment.
    expect(await succeed(declined)).toBe('not_applied');
    const stray = (await detailOf(order.id)).refunds.find((r) => r.kind === 'unapplied_payment');
    expect(stray, 'the unapplied payment has a refund').toBeDefined();
    // The provider declines that refund: it is flagged for a person. The order's own refund is not
    // carried out, so it stays requested.
    refundProvider.script({ kind: 'declined', reason: 'declined_by_simulated_bank' });
    expect(await processRefund(workerContext(), stray?.id ?? '')).toBe('unresolved');

    const detail = await detailOf(order.id);
    expect(detail).toMatchObject({
      paymentStatus: 'refund_pending',
      orderStatus: 'confirmed',
      expiredAt: null,
      refundedAt: null,
      availableActions: [],
      flags: { ...NO_FLAGS, hasUnresolvedRefund: true, hasUnappliedPayment: true },
    });
    expect(detail.paidAt).not.toBeNull();
    // A list of two, the order's refund first (it was written first).
    expect(detail.refunds).toMatchObject([
      { id: orderRefund?.id, kind: 'order', status: 'requested', unresolvedAt: null },
      {
        id: stray?.id,
        kind: 'unapplied_payment',
        status: 'failed',
        failureReason: 'declined_by_simulated_bank',
        attemptId: declined.id,
      },
    ]);
    expect(detail.refunds[1]?.unresolvedAt).not.toBeNull();
    expect(detail.attempts.map((a) => a.status).sort()).toEqual([
      'succeeded',
      'succeeded_unapplied',
    ]);
    // The confirmation email is queued: no worker has sent it.
    expect(detail.notifications).toMatchObject([{ status: 'queued', attempts: 0 }]);
    expect(typesOf(detail)).toEqual([
      'order_created',
      'payment_attempt_started',
      'payment_failed',
      'payment_attempt_started',
      'payment_succeeded',
      'refund_requested',
      'payment_not_applied',
      'refund_unresolved',
    ]);
    await expectListAgrees(detail);
  });

  it('refunded: refunded and nothing to offer, a replayed payment event flagged', async () => {
    const s = await shop();
    await checked();
    const { order } = await createViaApi(s, { quantity: 1 });
    const attempt = await startPayment(order.id);
    expect(await succeed(attempt)).toBe('applied');
    // The same payment reported again under a new event id is not applied twice: it is ignored, and
    // the order says so.
    expect(await succeed(attempt)).toBe('ignored');
    const requested = await requestRefund(order.id);
    const refund = requested.refunds[0];
    expect(refund, 'the refund request answers with the refund').toBeDefined();
    expect(await processRefund(workerContext(), refund?.id ?? '')).toBe('succeeded');

    const detail = await detailOf(order.id);
    expect(detail).toMatchObject({
      paymentStatus: 'refunded',
      orderStatus: 'refunded',
      expiredAt: null,
      availableActions: [],
      flags: { ...NO_FLAGS, hasIgnoredPaymentEvent: true },
    });
    expect(detail.paidAt).not.toBeNull();
    expect(detail.refundedAt).not.toBeNull();
    expect(detail.refunds).toMatchObject([
      { id: refund?.id, kind: 'order', status: 'succeeded', unresolvedAt: null },
    ]);
    expect(detail.refunds[0]?.completedAt).not.toBeNull();
    expect(typesOf(detail)).toEqual([
      'order_created',
      'payment_attempt_started',
      'payment_succeeded',
      'payment_event_ignored',
      'refund_requested',
      'refund_succeeded',
    ]);
    await expectListAgrees(detail);
  });

  it('pending past its deadline with no expiry run yet: still pending, offers nothing', async () => {
    const s = await shop();
    const order = await makeOrder(ctx.db, {
      customer: s.customer,
      lines: [{ product: s.product, quantity: 1 }],
      expiresInSeconds: -1,
    });
    await checked();

    const detail = await detailOf(order.id);
    expect(detail).toMatchObject({
      paymentStatus: 'pending',
      orderStatus: 'pending',
      expiredAt: null,
      availableActions: [],
    });
    // The database's clock, read with the row, is past the deadline.
    expect(Date.parse(detail.serverNow)).toBeGreaterThan(Date.parse(detail.expiresAt));
    await expectListAgrees(detail);
  });

  // The host's clock is never consulted: with `Date` a century ahead an order the database says has
  // time left is still payable, and a century back one that is overdue still is not. (Only `Date` is
  // faked; timers and the driver run on the real ones.)
  it('never judges the deadline by the host clock', async () => {
    const s = await shop();
    const inTime = await makeOrder(ctx.db, {
      customer: s.customer,
      lines: [{ product: s.product, quantity: 1 }],
    });
    const overdue = await makeOrder(ctx.db, {
      customer: s.customer,
      lines: [{ product: s.product, quantity: 1 }],
      expiresInSeconds: -1,
    });
    await checked();

    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2100-01-01T00:00:00.000Z'));
      expect((await detailOf(inTime.id)).availableActions).toEqual(['pay']);

      vi.setSystemTime(new Date('1990-01-01T00:00:00.000Z'));
      expect((await detailOf(overdue.id)).availableActions).toEqual([]);
      expect((await detailOf(inTime.id)).availableActions).toEqual(['pay']);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---- the timeline ------------------------------------------------------------------------------------

describe('the timeline', () => {
  it('is oldest first, in the order things happened, with ids and amounts only', async () => {
    const s = await shop();
    await checked();
    const { order } = await createViaApi(s);
    const attempt = await startPayment(order.id);
    await succeed(attempt);

    const detail = await detailOf(order.id);
    expect(detail.events.map((event) => [event.type, event.actor])).toEqual([
      ['order_created', 'customer'],
      ['payment_attempt_started', 'customer'],
      ['payment_succeeded', 'provider'],
    ]);
    // Oldest first by the row id (a bigint, so compared as a number), and by time.
    const ids = detail.events.map((event) => BigInt(event.id));
    expect(ids).toEqual([...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    const times = detail.events.map((event) => Date.parse(event.createdAt));
    expect(times).toEqual([...times].sort((a, b) => a - b));

    for (const event of detail.events) {
      // Flat data of strings, numbers and booleans: ids and amounts, never a name or an address.
      for (const value of Object.values(event.data)) {
        expect(['string', 'number', 'boolean']).toContain(typeof value);
      }
      const text = JSON.stringify(event.data);
      expect(text).not.toContain('@');
      expect(text).not.toContain(s.customer.name);
    }
    expect(detail.events[0]?.data).toEqual({
      customerId: s.customer.id,
      totalMinor: order.totalMinor,
      currency: 'GBP',
    });
    expect(detail.events[1]?.data).toEqual({
      attemptId: attempt.id,
      amountMinor: order.totalMinor,
    });
  });
});

// ---- the path parameter ------------------------------------------------------------------------------

describe('the order id in the path', () => {
  async function anOrder(): Promise<OrderRow> {
    const s = await shop();
    const order = await makeOrder(ctx.db, {
      customer: s.customer,
      lines: [{ product: s.product, quantity: 1 }],
    });
    await checked();
    return order;
  }

  // Each is refused at the boundary, so a malformed id never reaches the database as a failed cast
  // (a 500) and never comes back in the answer.
  it.each([
    ['letters', 'abc'],
    ['digits', '123'],
    ['a space', '%20'],
    ['forty characters', 'x'.repeat(40)],
    // The longest id the router hands on: one character more is Fastify's own answer (10.5, I30).
    ['a hundred characters', 'y'.repeat(100)],
    ['SQL text', encodeURIComponent("'; drop table orders; --")],
    ['a uuid with a letter that is not hexadecimal', '3f9b1c2e-6d4a-4b1e-9c7a-1a2b3c4d5e6g'],
    ['a uuid without its hyphens', '3f9b1c2e6d4a4b1e9c7a1a2b3c4d5e6f'],
    ['a uuid in braces', encodeURIComponent('{3f9b1c2e-6d4a-4b1e-9c7a-1a2b3c4d5e6f}')],
    ['a uuid with a version the standard does not have', '3f9b1c2e-6d4a-0b1e-9c7a-1a2b3c4d5e6f'],
    ['a uuid with a variant the standard does not have', '3f9b1c2e-6d4a-4b1e-1c7a-1a2b3c4d5e6f'],
  ])('refuses %s with 400 validation_error', async (_name, segment) => {
    const order = await anOrder();
    const before = await ctx.db.selectFrom('orders').select('id').execute();

    const response = await getRaw(segment);
    expectProblem(response, 400, 'validation_error');
    const decoded = decodeURIComponent(segment);
    if (decoded.length >= 6) expect(response.body).not.toContain(decoded);
    expect(response.body).not.toContain('drop table');

    // Nothing was dropped, and the real order still reads.
    expect(await ctx.db.selectFrom('orders').select('id').execute()).toEqual(before);
    expect((await detailOf(order.id)).id).toBe(order.id);
  });

  it('answers 404 order_not_found for an id that is well formed and unknown, without repeating it', async () => {
    await anOrder();
    for (const id of [randomUUID(), '00000000-0000-0000-0000-000000000000']) {
      const response = await getRaw(id);
      expectProblem(response, 404, 'order_not_found');
      expect(response.body).not.toContain(id);
    }
  });

  // Decided by running it (z.uuid() of Zod 4.6.7 and Postgres 18): the pattern is case-insensitive and
  // the database's `uuid` type reads either case, so an upper-case id is the same order, and the
  // answer carries the id in lower case, as it is stored.
  it('finds the order by an id written in upper case', async () => {
    const order = await anOrder();
    const detail = await detailOf(order.id.toUpperCase());
    expect(detail.id).toBe(order.id);
    expect(detail.id).toBe(detail.id.toLowerCase());
  });

  it('answers 404 not_found for a trailing path it has no route for', async () => {
    const order = await anOrder();
    expectProblem(await getRaw(`${order.id}/lines`), 404, 'not_found');
  });
});

// ---- no side effects ---------------------------------------------------------------------------------

// Everything a read must leave alone: the order tables, the keys, the jobs, every product's stock,
// every customer's counters and every order's statuses and deadline.
async function footprint() {
  const count = async (table: string): Promise<number> => {
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from ${sql.table(table)}`.execute(ctx.db);
    return rows[0]?.n ?? 0;
  };
  const stock = await ctx.db
    .selectFrom('products')
    .select(['id', 'in_stock'])
    .orderBy('id')
    .execute();
  const counters = await ctx.db
    .selectFrom('customers')
    .select(['id', 'completed_orders_count', 'abandoned_orders_count'])
    .orderBy('id')
    .execute();
  const statuses = await ctx.db
    .selectFrom('orders')
    .select(['id', 'payment_status', 'order_status', 'expires_at'])
    .orderBy('id')
    .execute();
  return {
    orders: await count('orders'),
    orderLines: await count('order_lines'),
    orderEvents: await count('order_events'),
    idempotencyKeys: await count('idempotency_keys'),
    attempts: await count('payment_attempts'),
    notifications: await count('email_notifications'),
    refunds: await count('refunds'),
    jobs: await count('pgboss.job'),
    stock,
    counters,
    statuses,
  };
}

describe('a read writes nothing', () => {
  it('leaves rows, events, jobs, stock and counters as they were after any series of reads', async () => {
    const s = await shop();
    await checked();
    const { order } = await createViaApi(s);
    const attempt = await startPayment(order.id);
    await succeed(attempt);
    const overdue = await makeOrder(ctx.db, {
      customer: s.customer,
      lines: [{ product: s.product, quantity: 1 }],
      expiresInSeconds: -1,
    });
    await checked();
    const before = await footprint();

    await detailOf(order.id);
    await detailOf(overdue.id);
    await detailOf(order.id.toUpperCase());
    expectProblem(await getRaw(randomUUID()), 404, 'order_not_found');
    expectProblem(await getRaw('abc'), 400, 'validation_error');

    expect(await footprint()).toEqual(before);
  });
});
