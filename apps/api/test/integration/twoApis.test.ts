import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  OrderDetailDto,
  ProblemJson,
  QUEUES,
  QuoteResponse,
  StartAttemptResponse,
} from '@orders/shared';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { CustomerRow, Database, ProductRow } from '../../src/db/types.ts';
import { clearJobs, closeTestBoss, jobsOf } from '../support/boss.ts';
import { closeTestDb, resetDb, testDb } from '../support/db.ts';
import { TEST_WEBHOOK_SECRET } from '../support/env.ts';
import { makeCustomer, makeProduct } from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { freePort, spawnProcess, type SpawnedProcess } from '../support/procs.ts';
import { signedEvent, WEBHOOK_URL } from '../support/webhook.ts';

// I28 (design section 13, AR2 and AR3): two real API processes on two ports against one database,
// and no worker. Nothing a request needs may live in a process: the idempotency key, the open
// attempt, the webhook dedupe and the order lock are all rows in the database, so a request answered
// by one process must be consistent with what the other one did. The processes are the real
// `server.ts` under native type stripping, started through `spawnProcess`; the requests are real HTTP.
//
// No worker runs, so what a request leaves for a worker (the expiry, the confirmation email) is
// found as rows in `pgboss.job`. `GET /orders/:id` does not exist before P10, so the order is read from
// the database; the read-over-HTTP half of this case is I17.

const SERVER = path.resolve(import.meta.dirname, '../../src/server.ts');
const EMAIL = 'two-apis-buyer@example.com';
const PROBLEM_JSON = 'application/problem+json; charset=utf-8';

type Api = { name: 'A' | 'B'; port: number; proc: SpawnedProcess };

let db: Kysely<Database>;
let customer: CustomerRow;
let product: ProductRow;
let a: Api;
let b: Api;
let baseline: Baseline;

async function startApi(name: Api['name']): Promise<Api> {
  const port = await freePort();
  const proc = await spawnProcess(SERVER, {
    DATABASE_URL: inject('databaseUrl'),
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    API_PORT: String(port),
    SIMULATOR_ENABLED: 'true',
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
  });
  return { name, port, proc };
}

// Ready is 200 only once the process has started its pg-boss producer, a moment after the port
// opens; an order cannot be created before that.
async function waitUntilReady(api: Api, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await fetch(`http://127.0.0.1:${api.port}/api/health/ready`, {
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 200) return;
    if (Date.now() > deadline) throw new Error(`API ${api.name} not ready after ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

beforeAll(async () => {
  db = testDb();
  await resetDb(db);
  await clearJobs(db);
  customer = await makeCustomer(db, { email: EMAIL });
  product = await makeProduct(db, { inStock: 10 });
  baseline = await captureBaseline(db);

  // Two processes, started side by side: each must come up on its own, in either order.
  [a, b] = await Promise.all([startApi('A'), startApi('B')]);
  await Promise.all([a, b].map((api) => api.proc.waitForLog(/api listening/, 20_000)));
  await Promise.all([a, b].map((api) => waitUntilReady(api)));
}, 120_000);

afterAll(async () => {
  // A safety net: the test below stops both with SIGTERM and checks the exit code; if it did not
  // run, or failed half way, nothing may be left listening.
  await Promise.all([a, b].map((api) => api?.proc.stop('SIGKILL')));
  await closeTestBoss();
  await closeTestDb();
});

function request(
  api: Api,
  method: 'GET' | 'POST',
  route: string,
  init: { body?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  return fetch(`http://127.0.0.1:${api.port}${route}`, {
    method,
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(15_000),
  });
}

function postJson(api: Api, route: string, body: unknown, headers: Record<string, string> = {}) {
  return request(api, 'POST', route, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const cart = () => ({ email: EMAIL, lines: [{ productId: product.id, quantity: 2 }] });

async function bodyOf(response: Response, status: number): Promise<unknown> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return JSON.parse(text);
}

async function problemCode(response: Response, status: number): Promise<string> {
  const parsed = ProblemJson.parse(await bodyOf(response, status));
  expect(response.headers.get('content-type')).toBe(PROBLEM_JSON);
  return parsed.code;
}

describe('I28: two API processes, one database, no worker', () => {
  it('serves one order, one attempt and one payment across both processes', async () => {
    const key = randomUUID();

    // Create on A.
    const created = OrderDetailDto.parse(
      await bodyOf(await postJson(a, '/api/orders', cart(), { 'idempotency-key': key }), 201),
    );
    expect(created).toMatchObject({ paymentStatus: 'pending', orderStatus: 'pending' });

    // The same key and request on B is the same order, and the stock was reserved once: the claim of
    // the key is a row, not a memory of process A.
    const replayed = OrderDetailDto.parse(
      await bodyOf(await postJson(b, '/api/orders', cart(), { 'idempotency-key': key }), 201),
    );
    expect(replayed.id).toBe(created.id);
    expect(replayed.totalMinor).toBe(created.totalMinor);
    expect(await db.selectFrom('orders').select('id').execute()).toHaveLength(1);
    expect(
      await db.selectFrom('products').select('in_stock').where('id', '=', product.id).execute(),
    ).toEqual([{ in_stock: 8 }]);

    // A quote on B needs nothing from A, and prices the cart as the order was priced.
    const quote = QuoteResponse.parse(
      await bodyOf(await postJson(b, '/api/orders/quote', cart()), 200),
    );
    expect(quote.totalMinor).toBe(created.totalMinor);

    // Start the payment on A; B answers a second start with the attempt A made.
    const started = StartAttemptResponse.parse(
      await bodyOf(await request(a, 'POST', `/api/orders/${created.id}/payment-attempts`), 201),
    );
    const again = StartAttemptResponse.parse(
      await bodyOf(await request(b, 'POST', `/api/orders/${created.id}/payment-attempts`), 200),
    );
    expect(again.attempt.id).toBe(started.attempt.id);
    expect(again.attempt.providerReference).toBe(started.attempt.providerReference);
    expect(await db.selectFrom('payment_attempts').select('id').execute()).toHaveLength(1);

    // The bank's signed success for the attempt A created arrives at B: the order is paid.
    const event = signedEvent({
      providerReference: started.attempt.providerReference,
      amountMinor: started.attempt.amountMinor,
      currency: started.attempt.currency,
    });
    const webhookInit = { body: event.rawBody, headers: event.headers };
    const applied = await bodyOf(await request(b, 'POST', WEBHOOK_URL, webhookInit), 200);
    expect(applied).toEqual({ result: 'applied' });

    const paid = await db
      .selectFrom('orders')
      .select(['payment_status', 'order_status', 'paid_at'])
      .where('id', '=', created.id)
      .executeTakeFirstOrThrow();
    expect(paid).toMatchObject({ payment_status: 'paid', order_status: 'confirmed' });
    expect(paid.paid_at).toBeInstanceOf(Date);
    expect(
      await db
        .selectFrom('customers')
        .select('completed_orders_count')
        .where('id', '=', customer.id)
        .execute(),
    ).toEqual([{ completed_orders_count: 1 }]);

    // A payment can no longer be started, on either process (B did the payment; A must see it).
    expect(
      await problemCode(
        await request(b, 'POST', `/api/orders/${created.id}/payment-attempts`),
        409,
      ),
    ).toBe('payment_not_allowed');
    expect(
      await problemCode(
        await request(a, 'POST', `/api/orders/${created.id}/payment-attempts`),
        409,
      ),
    ).toBe('payment_not_allowed');

    // The same signed event delivered to A, the process that never saw it, is a duplicate: the
    // dedupe is the row B committed. Nothing changes.
    expect(await bodyOf(await request(a, 'POST', WEBHOOK_URL, webhookInit), 200)).toEqual({
      result: 'duplicate',
    });
    expect(await db.selectFrom('webhook_events').select('event_id').execute()).toEqual([
      { event_id: event.eventId },
    ]);
    expect(
      await db
        .selectFrom('customers')
        .select('completed_orders_count')
        .where('id', '=', customer.id)
        .execute(),
    ).toEqual([{ completed_orders_count: 1 }]);
    const trail = await db.selectFrom('order_events').select('type').orderBy('id').execute();
    expect(trail.map((row) => row.type)).toEqual([
      'order_created',
      'payment_attempt_started',
      'payment_succeeded',
    ]);

    // The work left for a worker is in the queue, once each, though none runs.
    const expire = await jobsOf(db, QUEUES.expire);
    expect(expire.map((job) => job.data)).toEqual([{ orderId: created.id }]);
    const email = await jobsOf(db, QUEUES.email);
    expect(email).toHaveLength(1);
    expect(email[0]?.data).toMatchObject({ orderId: created.id });
    expect(await jobsOf(db, QUEUES.refund)).toEqual([]);

    // The rows add up whichever process wrote them: stock, counters, one succeeded attempt and one
    // notification for the paid order (the invariant checker of design section 13).
    await assertInvariants(db, baseline);

    // Logs carry ids, never the customer's address (design section 14), whichever process answered.
    expect(a.proc.output()).not.toContain(EMAIL);
    expect(b.proc.output()).not.toContain(EMAIL);
  });

  it('stops both processes on SIGTERM and each exits 0', async () => {
    const codes = await Promise.all([a.proc.stop('SIGTERM'), b.proc.stop('SIGTERM')]);
    expect(codes).toEqual([0, 0]);
  });
});
