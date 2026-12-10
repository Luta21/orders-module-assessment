import { randomUUID } from 'node:crypto';
import { ERROR_CATALOGUE, ERROR_CODES, ProblemJson, type ErrorCode } from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { CustomerRow, ProductRow } from '../../src/db/types.ts';
import { buildApp } from '../../src/http/app.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { clearJobs, closeTestBoss, testBoss } from '../support/boss.ts';
import { closeTestDb, resetDb } from '../support/db.ts';
import { testConfig } from '../support/env.ts';
import { makeAttempt, makeCustomer, makeOrder, makeProduct } from '../support/factories.ts';
import { postWebhook, signedEvent } from '../support/webhook.ts';

// I30 (design section 9, "Error catalogue"): every failure of the API looks the same. Each row of the
// table provokes one status from a real route, over the real application and a real Postgres, and
// every answer is held to one envelope:
//   - the status is the catalogue's status for the code, and the body's `status` says it too;
//   - `application/problem+json`, with `type`, `title` (the catalogue's), `status`, `code` and
//     `requestId`, and the members the shared `ProblemJson` schema defines for that code;
//   - `x-request-id` is a UUID, equal to the body's `requestId`, and never the same twice;
//   - `Retry-After: 5` on a 503 and on nothing else;
//   - nothing of the request comes back (every request carries a canary string where the client
//     controls the text, and an address-shaped probe where the client names a key or fills an enum),
//     no stack, no SQL, no table or constraint name, no database host or port, no
//     file path, and a 5xx carries no `detail`.
// The answers Fastify itself gives before a route is reached (a path segment of 101 or more
// characters, a bad percent-encoding) are rows of the same table.
//
// Codes the catalogue has and no route can produce yet are listed in NOT_YET with the phase that
// will: the completeness test fails when one of them starts being provoked, so the list cannot go
// stale.
const NOT_YET: Record<string, string> = { refund_not_allowed: 'P9 (the refund route)' };

const CANARY = 'zz-canary-7e1c';
// An address-shaped value for the places the client names things (a query key, a member of a body, a
// value in an enum position): its local part must not come back in any answer, whatever the row.
const PROBE_LOCAL = 'env.probe.5b8d';
const PROBE = `${PROBE_LOCAL}@example.com`;
const PROBLEM_JSON = 'application/problem+json; charset=utf-8';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let ctx: TestApp; // the simulator is on
let plain: TestApp; // the simulator is off (the default)
let customer: CustomerRow;
let product: ProductRow;

beforeAll(async () => {
  ctx = await startTestApp({ configOverrides: { SIMULATOR_ENABLED: 'true' } });
  plain = await startTestApp();
});

afterAll(async () => {
  await plain.stop();
  await ctx.stop();
  await closeTestBoss();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(ctx.db);
  await clearJobs(ctx.db);
  customer = await makeCustomer(ctx.db, { email: 'envelope.buyer@example.com' });
  product = await makeProduct(ctx.db, { inStock: 5 });
  ctx.logs.length = 0;
});

// ---- requests --------------------------------------------------------------------------------------

const get = (url: string, app: TestApp = ctx) => app.app.inject({ method: 'GET', url });

const post = (
  url: string,
  payload: unknown,
  o: { headers?: Record<string, string>; app?: TestApp } = {},
) =>
  (o.app ?? ctx).app.inject({
    method: 'POST',
    url,
    payload: payload as object,
    headers: o.headers,
  });

const cart = (quantity = 1) => [{ productId: product.id, quantity }];
const orderBody = (extra: object = {}) => ({ email: customer.email, lines: cart(), ...extra });
const withKey = (key = randomUUID()) => ({ 'idempotency-key': key });

async function pendingOrder(o: { expiresInSeconds?: number } = {}) {
  return makeOrder(ctx.db, { customer, lines: [{ product, quantity: 1 }], ...o });
}

// A database error the API must answer with 503, raised by the database itself: a trigger on the
// insert of an order, which the creation reaches after it has reserved stock (so the rollback is
// real too). Created and removed inside the call, whatever happens.
async function withRetryableFailure<T>(
  sqlstate: '40P01' | '40001',
  run: () => Promise<T>,
): Promise<T> {
  await sql`
    create function envelope_force_retryable() returns trigger language plpgsql as $fn$
    begin raise exception 'forced' using errcode = ${sql.lit(sqlstate)}; end $fn$`.execute(ctx.db);
  await sql`
    create trigger envelope_force_retryable before insert on orders
    for each row execute function envelope_force_retryable()`.execute(ctx.db);
  try {
    return await run();
  } finally {
    await sql`drop trigger if exists envelope_force_retryable on orders`.execute(ctx.db);
    await sql`drop function if exists envelope_force_retryable()`.execute(ctx.db);
  }
}

// ---- the envelope -----------------------------------------------------------------------------------

const requestIds = new Set<string>();

// What must never appear in an answer: a stack frame, a file path, SQL, a catalogue of the database,
// the address of the database.
function leaks(text: string): string[] {
  const database = new URL(inject('databaseUrl'));
  const patterns: [string, RegExp][] = [
    ['a stack frame', /\bat\s+[^\s"]+\s+\(|\bat\s+\/|node:internal|\.tsx?:\d+/],
    ['a file path', /\/Users\/|\/home\/|node_modules|\/app\//],
    ['SQL', /\b(select|insert into|update|delete from)\b[^"]{0,80}\b(from|into|set|values)\b/i],
    [
      'a database message',
      /relation "|duplicate key|violates|constraint|sqlstate|syntax error at/i,
    ],
    ['a table', /"(orders|order_lines|customers|products|payment_attempts|email_notifications)"/],
    ['the database address', new RegExp(`${database.hostname}|:${database.port}\\b`)],
  ];
  return patterns.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

function expectEnvelope(
  response: LightMyRequestResponse,
  expected: { status: number; code: ErrorCode; absent?: string[] },
): Record<string, unknown> {
  expect(response.statusCode, response.body).toBe(expected.status);
  expect(response.headers['content-type']).toBe(PROBLEM_JSON);

  const body = response.json<Record<string, unknown>>();
  expect(body).toMatchObject({
    type: 'about:blank',
    title: ERROR_CATALOGUE[expected.code].title,
    status: expected.status,
    code: expected.code,
  });
  // The code is one of the catalogue's, and the catalogue gives it this very status.
  expect(ERROR_CODES).toContain(body.code);
  expect(ERROR_CATALOGUE[body.code as ErrorCode].status).toBe(response.statusCode);
  expect(ProblemJson.safeParse(body).success, response.body).toBe(true);

  const requestId = response.headers['x-request-id'];
  expect(requestId).toMatch(UUID);
  expect(body.requestId).toBe(requestId);
  expect(requestIds.has(requestId as string), 'a request id was reused').toBe(false);
  requestIds.add(requestId as string);

  expect(response.headers['retry-after']).toBe(expected.status === 503 ? '5' : undefined);
  if (expected.status >= 500) expect(body).not.toHaveProperty('detail');

  expect(leaks(response.body)).toEqual([]);
  for (const text of [CANARY, PROBE_LOCAL, ...(expected.absent ?? [])]) {
    expect(response.body).not.toContain(text);
  }
  return body;
}

// ---- the table --------------------------------------------------------------------------------------

type Row = {
  name: string;
  status: number;
  code: ErrorCode;
  provoke: () => Promise<LightMyRequestResponse>;
  absent?: string[];
};

const rows: Row[] = [
  // 400
  {
    name: 'a body that fails validation',
    status: 400,
    code: 'validation_error',
    provoke: () => post('/api/customers/lookup', { email: `not-an-email-${CANARY}` }),
  },
  {
    name: 'malformed JSON',
    status: 400,
    code: 'validation_error',
    provoke: () =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/customers/lookup',
        headers: { 'content-type': 'application/json' },
        payload: `{"email": "${CANARY}`,
      }),
  },
  {
    name: 'a content type the API does not read',
    status: 400,
    code: 'validation_error',
    provoke: () =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/customers/lookup',
        headers: { 'content-type': 'text/plain' },
        payload: `email=${CANARY}`,
      }),
  },
  {
    name: 'a body over the size limit',
    status: 400,
    code: 'validation_error',
    provoke: () =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/customers/lookup',
        headers: { 'content-type': 'application/json' },
        payload: `{"email":"${CANARY}${'a'.repeat(1_100_000)}"}`,
      }),
  },
  {
    name: 'a query parameter nobody defined',
    status: 400,
    code: 'validation_error',
    provoke: () => get(`/api/orders?${CANARY}=1&${encodeURIComponent(PROBE)}=1`),
  },
  {
    name: 'a member of the body nobody defined',
    status: 400,
    code: 'validation_error',
    provoke: () =>
      post('/api/customers/lookup', { email: customer.email, [CANARY]: 1, [PROBE]: 1 }),
  },
  {
    name: 'a member nobody defined inside a line of the cart',
    status: 400,
    code: 'validation_error',
    provoke: () =>
      post('/api/orders/quote', {
        email: customer.email,
        lines: [{ productId: product.id, quantity: 1, [PROBE]: 1 }],
      }),
  },
  {
    name: 'a value outside an enum (the payment status filter)',
    status: 400,
    code: 'validation_error',
    provoke: () => get(`/api/orders?paymentStatus=${encodeURIComponent(PROBE)}`),
  },
  {
    name: 'a value outside an enum (the order status filter)',
    status: 400,
    code: 'validation_error',
    provoke: () => get(`/api/orders?orderStatus=${encodeURIComponent(PROBE)}`),
  },
  {
    name: 'a value outside an enum (the simulator decision)',
    status: 400,
    code: 'validation_error',
    provoke: () => post('/api/simulator/payments/sim_any/decision', { decision: PROBE }),
  },
  {
    name: 'a value that fails a pattern (the cursor)',
    status: 400,
    code: 'validation_error',
    provoke: () => get(`/api/orders?cursor=${encodeURIComponent(PROBE)}`),
  },
  {
    name: 'a value of the wrong type (the lines of a cart)',
    status: 400,
    code: 'validation_error',
    provoke: () => post('/api/orders/quote', { email: customer.email, lines: PROBE }),
  },
  {
    name: 'an order id that is not a UUID',
    status: 400,
    code: 'validation_error',
    provoke: () => get(`/api/orders/${CANARY}`),
  },
  {
    name: 'a missing idempotency key',
    status: 400,
    code: 'idempotency_key_required',
    provoke: () => post('/api/orders', orderBody()),
  },
  {
    // Answered by Fastify before any route (FST_ERR_MAX_PARAM_LENGTH, 414 by default).
    name: 'a path segment of 101 characters',
    status: 400,
    code: 'validation_error',
    provoke: () => get(`/api/orders/${CANARY}${'a'.repeat(101 - CANARY.length)}`),
    absent: ['a'.repeat(30)],
  },
  {
    // Answered by Fastify before any route (FST_ERR_BAD_URL).
    name: 'a bad percent-encoding in the path',
    status: 400,
    code: 'validation_error',
    provoke: () => get(`/api/orders/%zz${CANARY}`),
    absent: ['%zz'],
  },
  // 401
  {
    name: 'a webhook with no signature',
    status: 401,
    code: 'invalid_signature',
    provoke: () =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/webhooks/payments',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ id: CANARY }),
      }),
  },
  // 404
  {
    name: 'an unknown route (GET)',
    status: 404,
    code: 'not_found',
    provoke: () => get(`/api/no-such-route-${CANARY}`),
  },
  {
    name: 'an unknown route (POST)',
    status: 404,
    code: 'not_found',
    provoke: () => post(`/api/no-such-route-${CANARY}`, { x: 1 }),
  },
  {
    name: 'an order that does not exist',
    status: 404,
    code: 'order_not_found',
    provoke: () => get(`/api/orders/${randomUUID()}`),
  },
  {
    name: 'a customer that does not exist (the lookup)',
    status: 404,
    code: 'customer_not_found',
    provoke: () => post('/api/customers/lookup', { email: `nobody-${CANARY}@example.com` }),
  },
  {
    name: 'a customer that does not exist (the list)',
    status: 404,
    code: 'customer_not_found',
    provoke: () => get(`/api/orders?customerId=${CANARY}`),
  },
  {
    name: 'a payment reference the simulator does not know',
    status: 404,
    code: 'unknown_payment_reference',
    provoke: () => post(`/api/simulator/payments/sim_${CANARY}/decision`, { decision: 'approve' }),
  },
  {
    name: 'a payment reference the webhook does not know',
    status: 404,
    code: 'unknown_payment_reference',
    provoke: () =>
      postWebhook(
        ctx.app,
        signedEvent({ providerReference: `sim_${CANARY}`, amountMinor: 100, currency: 'GBP' }),
      ),
  },
  {
    name: 'the simulator route while the simulator is off',
    status: 404,
    code: 'not_found',
    provoke: () =>
      post(
        `/api/simulator/payments/sim_${CANARY}/decision`,
        { decision: 'approve' },
        { app: plain },
      ),
  },
  // 409
  {
    name: 'a payment attempt on an order past its deadline',
    status: 409,
    code: 'payment_not_allowed',
    provoke: async () =>
      post(`/api/orders/${(await pendingOrder({ expiresInSeconds: -5 })).id}/payment-attempts`, {}),
  },
  {
    name: 'more units than there are in stock',
    status: 409,
    code: 'insufficient_stock',
    provoke: () => post('/api/orders', orderBody({ lines: cart(6) }), { headers: withKey() }),
  },
  {
    name: 'a total the customer did not see',
    status: 409,
    code: 'price_changed',
    provoke: () =>
      post('/api/orders', orderBody({ expectedTotalMinor: 1 }), { headers: withKey() }),
  },
  {
    name: 'a decision on an attempt that is closed',
    status: 409,
    code: 'attempt_closed',
    provoke: async () => {
      const attempt = await makeAttempt(ctx.db, await pendingOrder(), { status: 'cancelled' });
      return post(`/api/simulator/payments/${attempt.provider_reference}/decision`, {
        decision: 'approve',
      });
    },
  },
  {
    name: 'the opposite decision on a reference that was decided',
    status: 409,
    code: 'decision_already_made',
    provoke: async () => {
      const attempt = await makeAttempt(ctx.db, await pendingOrder());
      const url = `/api/simulator/payments/${attempt.provider_reference}/decision`;
      expect((await post(url, { decision: 'approve' })).statusCode).toBe(202);
      return post(url, { decision: 'decline' });
    },
  },
  // 422
  {
    name: 'an address nobody registered',
    status: 422,
    code: 'customer_email_unknown',
    provoke: () =>
      post('/api/orders/quote', { email: `nobody-${CANARY}@example.com`, lines: cart() }),
    absent: ['nobody-'],
  },
  {
    name: 'a product with no price in the currency',
    status: 422,
    code: 'product_not_purchasable',
    provoke: async () => {
      const unpriced = await makeProduct(ctx.db, { priceGbpMinor: null });
      return post('/api/orders/quote', {
        email: customer.email,
        lines: [{ productId: unpriced.id, quantity: 1 }],
      });
    },
  },
  {
    name: 'a coupon that does not exist',
    status: 422,
    code: 'coupon_invalid',
    provoke: () =>
      post('/api/orders', orderBody({ couponCode: `NO-SUCH-${CANARY}` }), { headers: withKey() }),
  },
  {
    name: 'an idempotency key used for another cart',
    status: 422,
    code: 'idempotency_key_reuse',
    provoke: async () => {
      const key = randomUUID();
      expect((await post('/api/orders', orderBody(), { headers: withKey(key) })).statusCode).toBe(
        201,
      );
      return post('/api/orders', orderBody({ lines: cart(2) }), { headers: withKey(key) });
    },
  },
  // 503
  {
    name: 'a deadlock the database rolled back',
    status: 503,
    code: 'service_unavailable',
    provoke: () =>
      withRetryableFailure('40P01', () => post('/api/orders', orderBody(), { headers: withKey() })),
  },
  {
    name: 'a serialization failure the database rolled back',
    status: 503,
    code: 'service_unavailable',
    provoke: () =>
      withRetryableFailure('40001', () => post('/api/orders', orderBody(), { headers: withKey() })),
  },
];

describe('I30: every failure is a problem+json with a catalogue code and a request id', () => {
  it.each(rows)('$status $code: $name', async (row) => {
    const response = await row.provoke();
    const body = expectEnvelope(response, row);
    expect(body.code).toBe(row.code);
    // The log keeps the code of the failure and nothing the client named (the probe sits in a query
    // key, a body member or an enum position in some rows, and in no path).
    expect(ctx.logs.join('\n')).not.toContain(PROBE_LOCAL);
  });

  // What a validation problem copies from the validation issue: `path` is the position in the schema
  // (property names and array indices, so a member nobody defined is reported at its parent) and
  // `message` is a fixed sentence about the schema. Neither is ever built from the client's keys or
  // values, so a probe sent as a key or in an enum position is nowhere in the body.
  it.each([
    {
      name: 'an unknown member of the body',
      provoke: () => post('/api/customers/lookup', { email: customer.email, [PROBE]: 1 }),
      errors: [{ path: '', message: 'Unrecognized member' }],
    },
    {
      name: 'an unknown member inside a line',
      provoke: () =>
        post('/api/orders/quote', {
          email: customer.email,
          lines: [{ productId: product.id, quantity: 1, [PROBE]: 1 }],
        }),
      errors: [{ path: 'lines.0', message: 'Unrecognized member' }],
    },
    {
      name: 'an unknown query parameter',
      provoke: () => get(`/api/orders?${encodeURIComponent(PROBE)}=1`),
      errors: [{ path: '', message: 'Unrecognized member' }],
    },
    {
      name: 'a value outside an enum',
      provoke: () => get(`/api/orders?orderStatus=${encodeURIComponent(PROBE)}`),
      errors: [
        { path: 'orderStatus', message: expect.stringMatching(/^Invalid option: expected one of/) },
      ],
    },
  ])('a validation error names the schema position, not the client’s key: $name', async (c) => {
    const response = await c.provoke();
    const body = expectEnvelope(response, {
      status: 400,
      code: 'validation_error',
      absent: [PROBE],
    });
    expect(body.errors).toEqual(c.errors);
    for (const issue of body.errors as Record<string, unknown>[]) {
      expect(Object.keys(issue).sort()).toEqual(['message', 'path']);
    }
  });

  it('every code a route can produce today is provoked by a row, and the rest are listed with their phase', () => {
    const provoked = new Set(rows.map((row) => row.code));
    const missing = ERROR_CODES.filter((code) => !provoked.has(code) && !(code in NOT_YET));
    // 500 is provoked below, outside the table, because it needs an application of its own.
    expect(missing).toEqual(['internal_error']);
    for (const code of Object.keys(NOT_YET)) {
      expect(provoked.has(code as ErrorCode), `${code} is provoked now: take it off NOT_YET`).toBe(
        false,
      );
    }
  });

  it('a failure that is nobody’s fault is a 500 with no detail, no Retry-After and a log line of the error class', async () => {
    // An application over a pool that has been ended: the first query throws a plain Error.
    const url = inject('databaseUrl');
    const db = createDb(url, { max: 1 });
    // Kysely opens its pool on first use and `destroy()` does nothing before that.
    await sql`select 1`.execute(db);
    await db.destroy();
    const lines: string[] = [];
    const app = buildApp({
      config: testConfig(url, { LOG_LEVEL: 'info' }),
      db,
      boss: await testBoss(),
      ports: { payment: new SimulatedPaymentProvider() },
      readiness: async () => {},
      lifecycle: { draining: false },
      logStream: { write: (message: string) => void lines.push(message.trimEnd()) },
    });
    await app.ready();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/customers/lookup',
        payload: { email: 'envelope.private@example.com' },
      });
      const body = expectEnvelope(response, { status: 500, code: 'internal_error' });
      expect(Object.keys(body).sort()).toEqual(
        ['code', 'requestId', 'status', 'title', 'type'].sort(),
      );

      // The log line says what failed (the class of the error and the request) and not who asked.
      const failed = lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.msg === 'request failed');
      expect(failed).toMatchObject({
        level: 50,
        errorCode: 'internal_error',
        err: { type: 'Error' },
        reqId: response.headers['x-request-id'],
      });
      expect(lines.join('\n').toLowerCase()).not.toContain('envelope.private');
    } finally {
      await app.close();
    }
  });
});
