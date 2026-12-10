import { randomUUID } from 'node:crypto';
import { QUEUES } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import pino from 'pino';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import type { Database } from '../../src/db/types.ts';
import {
  createProducerBoss,
  createWorkerBoss,
  ensureQueues,
  installBossSchema,
} from '../../src/jobs/boss.ts';
import { enqueue } from '../../src/jobs/enqueue.ts';
import { HANDLER_ENTRIES, registerHandlers } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import { verifySignature } from '../../src/modules/payments/webhookSignature.ts';
import type { DeliveryData } from '../../src/modules/simulator/decisions.ts';
import { deliveryEntry } from '../../src/modules/simulator/delivery.ts';
import {
  startHttpStub,
  type HttpStub,
  type StubAnswer,
  type StubRequest,
} from '../support/httpStub.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { freePort } from '../support/procs.ts';

// I29: the webhook delivery job through the real queue and the real library, against a real HTTP
// listener. A private database, because a registered consumer would otherwise take jobs written by
// other files (and pg-boss owns the `pgboss` schema of a database). The retry timings are the
// test overrides of the configuration, so a retry takes about a second.

const SECRET = 'delivery-test-webhook-secret-0000000';
const PATH = '/api/webhooks/payments';

let priv: PrivateDatabase;
let config: Config;
let port: number;
let db: Kysely<Database>;
let producer: PgBoss;
let worker: PgBoss;
let stub: HttpStub | undefined;

beforeAll(async () => {
  priv = await createPrivateDatabase('delivery');
  // One port for the whole file: the worker is told where to post when it starts, and a test that
  // starts the receiver late starts it on that same port.
  port = await freePort();
  config = loadConfig({
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: SECRET,
    WEBHOOK_TARGET_URL: `http://127.0.0.1:${port}${PATH}`,
    SUPERVISE_SECONDS: '1',
    JOB_RETRY_BASE_SECONDS: '1',
    JOB_RETRY_MAX_DELAY_SECONDS: '1',
    JOB_RETRY_LIMIT: '8',
    CALL_TIMEOUT_SECONDS: '1',
  });
  db = createDb(priv.url, { max: 4 });
  await installBossSchema(priv.url);
  producer = await createProducerBoss(config);
  await ensureQueues(producer, config);
  worker = await createWorkerBoss(config);
  await registerHandlers(
    worker,
    // The shipped entry, polling twice a second so a test does not wait on the default.
    [{ ...deliveryEntry, work: { pollingIntervalSeconds: 0.5 } }],
    {
      db,
      config,
      log: pino({ level: 'silent' }),
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    },
  );
}, 120_000);

afterEach(async () => {
  await stub?.stop();
  stub = undefined;
  await sql`delete from pgboss.job where name = ${QUEUES.webhookDelivery}`.execute(db);
});

afterAll(async () => {
  await stub?.stop();
  await worker.stop({ graceful: false, timeout: 1000 });
  await producer.stop({ graceful: false, timeout: 1000 });
  await db.destroy();
  await priv.drop();
}, 120_000);

const delivery = (over: Partial<DeliveryData> = {}): DeliveryData => ({
  eventId: `evt_${randomUUID()}`,
  type: 'payment.succeeded',
  providerReference: `sim_pay_${randomUUID().replaceAll('-', '').slice(0, 24)}`,
  amountMinor: 4_500,
  currency: 'EUR',
  createdAt: new Date().toISOString(),
  ...over,
});

const send = (data: DeliveryData): Promise<string> =>
  db.transaction().execute((trx) => enqueue(producer, trx, QUEUES.webhookDelivery, data));

async function jobRow(id: string): Promise<{ state: string; retryCount: number }> {
  const { rows } = await sql<{ state: string; retry_count: number }>`
    select state::text as state, retry_count from pgboss.job where id = ${id}`.execute(db);
  const row = rows[0];
  if (row === undefined) throw new Error(`job ${id} not found`);
  return { state: row.state, retryCount: row.retry_count };
}

// Polls until `check` returns something other than false or undefined. The deadline is generous and
// no assertion depends on how long a retry took.
async function eventually<T>(
  check: () => Promise<T | false | undefined> | T | false | undefined,
  timeoutMs = 40_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const untilState = (id: string, wanted: string) =>
  eventually(async () => {
    const row = await jobRow(id);
    return row.state === wanted ? row : undefined;
  });

const startStub = async (
  handler: (request: StubRequest, n: number) => StubAnswer,
  options: { port?: number } = {},
): Promise<HttpStub> => {
  stub = await startHttpStub(handler, options);
  return stub;
};

const verifies = (request: StubRequest): boolean =>
  verifySignature(
    SECRET,
    String(request.headers['payment-signature']),
    Buffer.from(request.body),
    Math.floor(request.at / 1000),
    config.webhookToleranceSeconds,
  ).ok;

describe('the shipped registry', () => {
  it('works the webhook delivery queue with the delivery entry', () => {
    expect(HANDLER_ENTRIES).toContain(deliveryEntry);
    expect(HANDLER_ENTRIES.filter((entry) => entry.queue === QUEUES.webhookDelivery)).toHaveLength(
      1,
    );
  });
});

describe('I29: the delivery of a signed webhook', () => {
  it('delivers a decision to the configured URL, signed, and completes the job', async () => {
    const data = delivery();
    await startStub(() => ({ status: 200 }), { port });
    const id = await send(data);
    await untilState(id, 'completed');

    expect(stub!.requests).toHaveLength(1);
    const [request] = stub!.requests;
    expect(request).toMatchObject({ method: 'POST', path: PATH });
    expect(request!.headers['content-type']).toBe('application/json');
    expect(JSON.parse(request!.body)).toEqual({
      id: data.eventId,
      type: 'payment.succeeded',
      createdAt: data.createdAt,
      data: {
        providerReference: data.providerReference,
        amountMinor: 4_500,
        currency: 'EUR',
      },
    });
    expect(verifies(request!)).toBe(true);
    expect((await jobRow(id)).retryCount).toBe(0);
  });

  it('retries while nothing is listening, and delivers the same event once the receiver is up', async () => {
    const data = delivery({ type: 'payment.failed', failureReason: 'declined_by_simulated_bank' });
    const id = await send(data); // nothing listens on the port: connection refused

    // The first attempts fail and the library counts them (observed in the table, no sleeps).
    await eventually(async () => ((await jobRow(id)).retryCount >= 2 ? true : undefined));
    expect(await jobRow(id)).toMatchObject({ state: expect.stringMatching(/^(retry|active)$/) });

    await startStub(() => ({ status: 200 }), { port });
    await untilState(id, 'completed');

    // The receiver saw one request: the attempts before it never reached anything. It carries the
    // event as decided, with a signature that is fresh at the time it was sent.
    expect(stub!.requests).toHaveLength(1);
    expect(JSON.parse(stub!.requests[0]!.body)).toMatchObject({
      id: data.eventId,
      type: 'payment.failed',
      data: { failureReason: 'declined_by_simulated_bank' },
    });
    expect(verifies(stub!.requests[0]!)).toBe(true);
    expect((await jobRow(id)).retryCount).toBeGreaterThanOrEqual(2);
  });

  it.each([401, 404, 422])(
    'treats a %i as permanent: exactly one request, and the job ends completed',
    async (status) => {
      await startStub(() => ({ status, body: 'refused' }), { port });
      const id = await send(delivery());
      const row = await untilState(id, 'completed');

      expect(stub!.requests).toHaveLength(1);
      expect(row.retryCount).toBe(0);
    },
  );

  it('retries a 503 twice and then delivers: three requests with the same body and event id', async () => {
    const data = delivery();
    await startStub((_request, n) => ({ status: n <= 2 ? 503 : 200 }), { port });
    const id = await send(data);
    const row = await untilState(id, 'completed');

    expect(stub!.requests).toHaveLength(3);
    expect(row.retryCount).toBe(2);
    const bodies = stub!.requests.map((request) => request.body);
    expect(new Set(bodies).size).toBe(1);
    expect((JSON.parse(bodies[0]!) as { id: string }).id).toBe(data.eventId);
    // Every attempt is signed at its own time, so each verifies at its own time.
    expect(stub!.requests.every(verifies)).toBe(true);
  });

  it('cuts a call that never answers at the call timeout, and retries it', async () => {
    const data = delivery();
    await startStub((_request, n) => (n === 1 ? 'hang' : { status: 200 }), { port });
    const id = await send(data);
    const row = await untilState(id, 'completed');

    expect(stub!.requests).toHaveLength(2);
    expect(row.retryCount).toBe(1);
    expect(stub!.requests[1]!.body).toBe(stub!.requests[0]!.body);
  });

  it('retries a 429', async () => {
    await startStub((_request, n) => ({ status: n === 1 ? 429 : 200 }), { port });
    const id = await send(delivery());
    const row = await untilState(id, 'completed');

    expect(stub!.requests).toHaveLength(2);
    expect(row.retryCount).toBe(1);
  });

  // The case that closes I29 end to end, "a retried delivery reaches the real API and the order
  // becomes paid exactly once", needs the webhook route and the payment outcome, which are task
  // 6.5. It is written there (paymentFlow.test.ts), over this same worker and listener setup.
});
