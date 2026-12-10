import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { OrderDetailDto, QUEUES, StartAttemptResponse } from '@orders/shared';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { sql, type Kysely } from 'kysely';
import pino from 'pino';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/types.ts';
import { buildApp } from '../../src/http/app.ts';
import {
  createProducerBoss,
  createWorkerBoss,
  ensureQueues,
  installBossSchema,
} from '../../src/jobs/boss.ts';
import { emailEntry } from '../../src/jobs/handlers/emailConfirmation.ts';
import { emailDlqEntry } from '../../src/jobs/handlers/emailDeadLetter.ts';
import { registerHandlers } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import { TEST_WEBHOOK_SECRET } from '../support/env.ts';
import { makeCustomer, makeProduct } from '../support/factories.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import { postWebhook, signedEvent } from '../support/webhook.ts';

// I19 (design sections 9 and 14): an email address appears nowhere it should not. One scenario is run
// once, in `beforeAll`, over a real API, a real worker and a private database, and then asserted
// from four sides: what the API logged, what the worker logged, what the API answered, and what is
// stored. The scenario touches every route that takes or could echo an address, and ends with the
// two ways a confirmation fails, a permanent refusal and a temporary one that is retried until it
// is dead-lettered, each with a reply that quotes the recipient, which is what a real SMTP server
// does.
//
// Where an address is allowed to be (the design stores it in exactly three places):
//   customers.email, orders.customer_email (the snapshot) and email_notifications.to_email,
// and the create and detail answers carry the order's snapshot and its notifications for the staff
// screen. Nothing else may hold one: not a log line, not an error body, not an event, not
// `last_error`, not an idempotency or webhook row, and not a job's data or output (the `pgboss`
// schema is scanned as well, because that is where job data and job output live).
//
// The addresses are probes: each has a local part that occurs nowhere else, and the checks look for
// that local part, so an address cut in half or quoted inside a longer text is still found.

const PROBE = 'pii.probe.7f3a@example.com';
const UNKNOWN = 'pii.unknown.9c2b@example.com';
// Not an address (no top-level domain): the request is a 400, and its text must not come back.
const MALFORMED = 'pii.malformed.4d1e@example';
const NEEDLES = [PROBE, UNKNOWN, MALFORMED].map((address) => address.split('@')[0] as string);

// The three columns of the design, as `schema.table.column`.
const ADDRESS_COLUMNS = [
  'public.customers.email',
  'public.email_notifications.to_email',
  'public.orders.customer_email',
];

type Answer = { label: string; status: number; body: string; carriesAddress: boolean };

let priv: PrivateDatabase;
let config: Config;
let db: Kysely<Database>;
let producer: PgBoss;
let workerBoss: PgBoss;
let api: FastifyInstance;
const apiLines: string[] = [];
const workerLines: string[] = [];
const answers: Answer[] = [];
const sender = new FakeEmailSender();

// What the scenario made, for the assertions.
const made = {
  customerId: '',
  permanent: { orderId: '', notificationId: '' },
  temporary: { orderId: '', notificationId: '' },
  sent: { orderId: '', notificationId: '' },
};

// What a nodemailer refusal looks like, with the recipient quoted in both the message and the reply.
const smtpError = (responseCode: number, reply: string): Error =>
  Object.assign(new Error(`Command failed: ${reply}`), {
    code: 'EENVELOPE',
    response: reply,
    responseCode,
  });

async function eventually<T>(
  check: () => Promise<T | false | undefined>,
  what: string,
  timeoutMs = 40_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not reached within ${timeoutMs} ms`);
    await sleep(100);
  }
}

// Sends a request to the API and keeps the answer for the assertions. `carriesAddress` is true only
// for the two answers that show the order's snapshot by design.
async function call(
  label: string,
  request: InjectOptions,
  o: { carriesAddress?: boolean } = {},
): Promise<LightMyRequestResponse> {
  const response = await api.inject(request);
  answers.push({
    label,
    status: response.statusCode,
    body: response.body,
    carriesAddress: o.carriesAddress ?? false,
  });
  return response;
}

async function placeOrder(productId: string, label: string): Promise<OrderDetailDto> {
  const response = await call(
    label,
    {
      method: 'POST',
      url: '/api/orders',
      headers: { 'idempotency-key': randomUUID() },
      // The address as a customer types it: upper case, with spaces round it.
      payload: { email: ` ${PROBE.toUpperCase()} `, lines: [{ productId, quantity: 1 }] },
    },
    { carriesAddress: true },
  );
  expect(response.statusCode, response.body).toBe(201);
  return OrderDetailDto.parse(response.json());
}

// An attempt through the route and a signed success through the webhook, as the delivery job posts it.
async function pay(orderId: string, o: { viaSimulator: boolean }): Promise<void> {
  const started = await call(`attempt ${orderId}`, {
    method: 'POST',
    url: `/api/orders/${orderId}/payment-attempts`,
  });
  expect(started.statusCode, started.body).toBe(201);
  const { attempt } = StartAttemptResponse.parse(started.json());
  if (o.viaSimulator) {
    const decision = await call(`decision ${orderId}`, {
      method: 'POST',
      url: `/api/simulator/payments/${attempt.providerReference}/decision`,
      payload: { decision: 'approve' },
    });
    expect(decision.statusCode, decision.body).toBe(202);
  }
  const webhook = await postWebhook(
    api,
    signedEvent({
      providerReference: attempt.providerReference,
      amountMinor: attempt.amountMinor,
      currency: attempt.currency,
    }),
  );
  answers.push({
    label: `webhook ${orderId}`,
    status: webhook.statusCode,
    body: webhook.body,
    carriesAddress: false,
  });
  expect(webhook.statusCode, webhook.body).toBe(200);
  expect(webhook.json<{ result: string }>().result).toBe('applied');
}

const notificationOf = (orderId: string) =>
  db
    .selectFrom('email_notifications')
    .selectAll()
    .where('order_id', '=', orderId)
    .executeTakeFirstOrThrow();

const untilNotification = (orderId: string, status: 'sent' | 'dead') =>
  eventually(async () => {
    const row = await notificationOf(orderId);
    return row.status === status ? row : undefined;
  }, `the notification of order ${orderId} to be ${status}`);

beforeAll(async () => {
  priv = await createPrivateDatabase('pii');
  // Test timings for the retries (the overrides of the configuration): one attempt and three
  // retries a second apart, so a temporary failure reaches the dead-letter handler within seconds.
  config = loadConfig({
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    SIMULATOR_ENABLED: 'true',
    // Everything the API could log at any level is captured.
    LOG_LEVEL: 'trace',
    SUPERVISE_SECONDS: '1',
    JOB_RETRY_BASE_SECONDS: '1',
    JOB_RETRY_MAX_DELAY_SECONDS: '1',
    JOB_RETRY_LIMIT: '3',
    CALL_TIMEOUT_SECONDS: '1',
  });
  db = createDb(priv.url, { max: 8 });
  await migrateToLatest(db);
  await installBossSchema(priv.url);
  producer = await createProducerBoss(config);
  await ensureQueues(producer, config);

  api = buildApp({
    config,
    db,
    boss: producer,
    ports: { payment: new SimulatedPaymentProvider() },
    readiness: async () => {},
    lifecycle: { draining: false },
    logStream: { write: (message: string) => void apiLines.push(message.trimEnd()) },
  });
  await api.ready();

  workerBoss = await createWorkerBoss(config);
  const workerLog = pino(
    { level: 'trace' },
    { write: (line: string) => void workerLines.push(line) },
  );
  const work = { pollingIntervalSeconds: 0.5 };
  await registerHandlers(
    workerBoss,
    [
      { ...emailEntry, work },
      { ...emailDlqEntry, work },
    ],
    { db, config, log: workerLog, email: sender, refund: new ScriptedRefundProvider() },
  );

  // ---- the scenario ---------------------------------------------------------------------------------
  const customer = await makeCustomer(db, { email: PROBE, name: 'Probe Customer' });
  const product = await makeProduct(db, { inStock: 100 });
  made.customerId = customer.id;

  // What the shop does before an order: identify the customer, list the catalogue, price a cart.
  const lookup = await call('lookup', {
    method: 'POST',
    url: '/api/customers/lookup',
    payload: { email: PROBE.toUpperCase() },
  });
  expect(lookup.statusCode, lookup.body).toBe(200);
  const catalogue = await call('products', {
    method: 'GET',
    url: `/api/products?customerId=${customer.id}`,
  });
  expect(catalogue.statusCode, catalogue.body).toBe(200);
  const quote = await call('quote', {
    method: 'POST',
    url: '/api/orders/quote',
    payload: { email: PROBE, lines: [{ productId: product.id, quantity: 1 }] },
  });
  expect(quote.statusCode, quote.body).toBe(200);

  // Order one: the simulated bank's decision and the signed webhook, then a permanent refusal that
  // quotes the recipient. The simulator's delivery job has no consumer here and stays in its queue,
  // which puts its data in the scan.
  sender.failNext(1, smtpError(550, `550 5.1.1 <${PROBE}> user unknown`));
  const permanent = await placeOrder(product.id, 'create');
  await pay(permanent.id, { viaSimulator: true });
  made.permanent = {
    orderId: permanent.id,
    notificationId: (await notificationOf(permanent.id)).id,
  };
  await untilNotification(permanent.id, 'dead');

  // Order two: a temporary error that never ends, so the job is retried until the library gives up
  // and hands it to the dead-letter handler.
  sender.failAlways(smtpError(451, `451 4.3.0 <${PROBE}> mailbox busy, try later (${PROBE})`));
  const temporary = await placeOrder(product.id, 'create again');
  await pay(temporary.id, { viaSimulator: false });
  made.temporary = {
    orderId: temporary.id,
    notificationId: (await notificationOf(temporary.id)).id,
  };
  await untilNotification(temporary.id, 'dead');
  await eventually(async () => {
    const { rows } = await sql<{ state: string }>`
      select state::text as state from pgboss.job where name = ${QUEUES.emailDlq}`.execute(db);
    return rows.length === 1 && rows[0]?.state === 'completed' ? true : undefined;
  }, 'the dead-letter job to complete');

  // Order three: the sender works again, the address is used for a real send.
  sender.reset();
  const sent = await placeOrder(product.id, 'create a third time');
  await pay(sent.id, { viaSimulator: false });
  made.sent = { orderId: sent.id, notificationId: (await notificationOf(sent.id)).id };
  await untilNotification(sent.id, 'sent');
  expect(sender.sent.map((message) => message.to)).toEqual([PROBE]);

  // The reads: the list, and the detail (which shows the snapshot and the notifications by design).
  const list = await call('list', { method: 'GET', url: `/api/orders?customerId=${customer.id}` });
  expect(list.statusCode, list.body).toBe(200);
  const detail = await call(
    'detail',
    { method: 'GET', url: `/api/orders/${permanent.id}` },
    { carriesAddress: true },
  );
  expect(detail.statusCode, detail.body).toBe(200);

  // The ways an address can arrive in a request that is then refused: an address nobody registered
  // (a lookup, a quote, an order), a text that is not an address (a lookup, a quote), and an address
  // in the query string of a read (the request is a 400 and the log line must not hold the query).
  const unknownLookup = await call('lookup unknown', {
    method: 'POST',
    url: '/api/customers/lookup',
    payload: { email: UNKNOWN },
  });
  expect(unknownLookup.statusCode, unknownLookup.body).toBe(404);
  const unknownQuote = await call('quote unknown', {
    method: 'POST',
    url: '/api/orders/quote',
    payload: { email: UNKNOWN, lines: [{ productId: product.id, quantity: 1 }] },
  });
  expect(unknownQuote.statusCode, unknownQuote.body).toBe(422);
  const unknownOrder = await call('create unknown', {
    method: 'POST',
    url: '/api/orders',
    headers: { 'idempotency-key': randomUUID() },
    payload: { email: UNKNOWN, lines: [{ productId: product.id, quantity: 1 }] },
  });
  expect(unknownOrder.statusCode, unknownOrder.body).toBe(422);
  const malformedLookup = await call('lookup malformed', {
    method: 'POST',
    url: '/api/customers/lookup',
    payload: { email: MALFORMED },
  });
  expect(malformedLookup.statusCode, malformedLookup.body).toBe(400);
  const malformedQuote = await call('quote malformed', {
    method: 'POST',
    url: '/api/orders/quote',
    payload: { email: MALFORMED, lines: [{ productId: product.id, quantity: 1 }] },
  });
  expect(malformedQuote.statusCode, malformedQuote.body).toBe(400);
  const inQuery = await call('query string', {
    method: 'GET',
    url: `/api/orders?customerId=${customer.id}&probe=${encodeURIComponent(PROBE)}`,
  });
  expect(inQuery.statusCode, inQuery.body).toBe(400);
}, 180_000);

afterAll(async () => {
  await api.close();
  await workerBoss.stop({ graceful: false, timeout: 1000 });
  await producer.stop({ graceful: false, timeout: 1000 });
  await db.destroy();
  await priv.drop();
}, 120_000);

// ---- helpers for the assertions ------------------------------------------------------------------------

const holdsNeedle = (text: string): string[] =>
  NEEDLES.filter((needle) => text.toLowerCase().includes(needle));

// Every column of every base table of the two schemas, whatever its type (`::text` reads them all), is
// searched for each probe; the answer is `schema.table.column` for every column that holds one. It is
// generic on purpose: a column added later is covered without a new line.
async function columnsHoldingAnAddress(): Promise<string[]> {
  const { rows: columns } = await sql<{
    table_schema: string;
    table_name: string;
    column_name: string;
  }>`
    select c.table_schema, c.table_name, c.column_name
    from information_schema.columns c
    join information_schema.tables t
      on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema in ('public', 'pgboss') and t.table_type = 'BASE TABLE'
    order by c.table_schema, c.table_name, c.ordinal_position`.execute(db);

  const holding = new Set<string>();
  for (const column of columns) {
    for (const needle of NEEDLES) {
      const { rows } = await sql<{ hit: boolean }>`
        select exists (
          select 1 from ${sql.id(column.table_schema, column.table_name)}
          where strpos(lower(${sql.ref(column.column_name)}::text), ${needle}) > 0
        ) as hit`.execute(db);
      if (rows[0]?.hit) {
        holding.add(`${column.table_schema}.${column.table_name}.${column.column_name}`);
      }
    }
  }
  return [...holding].sort();
}

// ---- I19 -----------------------------------------------------------------------------------------------

describe('I19: no address in logs, answers or storage', () => {
  it('the API logged every request, and no line holds an address or the query string of a request', () => {
    const entries = apiLines.map(
      (line) => JSON.parse(line) as { msg?: string; req?: { method: string; path: string } },
    );
    // The log was on and saw the scenario (a log that said nothing would prove nothing).
    const paths = new Set(entries.flatMap((entry) => (entry.req ? [entry.req.path] : [])));
    expect(paths).toContain('/api/customers/lookup');
    expect(paths).toContain('/api/orders/quote');
    expect(paths).toContain('/api/webhooks/payments');
    // The read with the address in its query string is logged by its path alone.
    expect(paths).toContain('/api/orders');
    for (const line of apiLines) expect(line).not.toMatch(/probe=|customerId=|\?/);

    expect(apiLines.flatMap(holdsNeedle)).toEqual([]);
  });

  it('the worker logged the jobs it handled, and no line holds an address', () => {
    const text = workerLines.join('\n');
    // The log was on: it names the notifications of both failures and the one that was sent.
    for (const { notificationId } of [made.permanent, made.temporary, made.sent]) {
      expect(text).toContain(notificationId);
    }
    expect(text).toContain('confirmation email will be retried');
    expect(text).toContain('job handler failed');
    expect(workerLines.flatMap(holdsNeedle)).toEqual([]);
  });

  it('no answer holds an address, except the two that show the order record by design', () => {
    expect(answers.map((answer) => answer.label)).toEqual(
      expect.arrayContaining(['lookup', 'quote', 'products', 'list', 'query string']),
    );
    const byLabel = (label: string) => answers.find((answer) => answer.label === label);
    // The refusals are the refusals meant: the checks below read the right answers.
    expect(byLabel('lookup unknown')?.status).toBe(404);
    expect(byLabel('quote unknown')?.status).toBe(422);
    expect(byLabel('create unknown')?.status).toBe(422);
    expect(byLabel('lookup malformed')?.status).toBe(400);
    expect(byLabel('quote malformed')?.status).toBe(400);
    expect(byLabel('query string')?.status).toBe(400);

    for (const answer of answers.filter((entry) => !entry.carriesAddress)) {
      expect(holdsNeedle(answer.body), `the answer "${answer.label}"`).toEqual([]);
    }
    // The two answers that do carry it show the registered address, in the form it was stored in.
    for (const answer of answers.filter((entry) => entry.carriesAddress)) {
      expect(answer.body.toLowerCase(), `the answer "${answer.label}"`).toContain(PROBE);
    }
  });

  it('the address is stored in the three columns of the design and nowhere else, job tables included', async () => {
    // Where the scan finds the probes is exactly where the design keeps the address: the same list
    // proves that the scan can see an address when one is there.
    expect(await columnsHoldingAnAddress()).toEqual(ADDRESS_COLUMNS);
  });

  it('a failed send leaves the class and the code on the row and on the job, with the address replaced', async () => {
    const dead = await notificationOf(made.permanent.orderId);
    expect(dead).toMatchObject({ status: 'dead', attempts: 1, to_email: PROBE });
    const permanentError = dead.last_error as { class: string; smtpCode: number; text: string };
    expect(permanentError).toMatchObject({ class: 'EENVELOPE', smtpCode: 550 });
    expect(permanentError.text).toContain('[recipient]');
    expect(holdsNeedle(permanentError.text)).toEqual([]);

    const exhausted = await notificationOf(made.temporary.orderId);
    // One attempt and three retries: the budget of this test's configuration.
    expect(exhausted).toMatchObject({ status: 'dead', attempts: 4 });
    const temporaryError = exhausted.last_error as {
      class: string;
      smtpCode: number;
      text: string;
    };
    expect(temporaryError).toMatchObject({ class: 'EENVELOPE', smtpCode: 451 });
    expect(temporaryError.text).toContain('[recipient]');
    expect(holdsNeedle(temporaryError.text)).toEqual([]);

    // The job of the exhausted notification failed, and what the library kept of its error is the
    // class and the code the handler threw, never the server's reply.
    const { rows } = await sql<{ state: string; output: unknown }>`
      select state::text as state, output from pgboss.job
      where name = ${QUEUES.email} and data->>'notificationId' = ${made.temporary.notificationId}`.execute(
      db,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe('failed');
    const recorded = JSON.stringify(rows[0]?.output);
    expect(recorded).toContain('EENVELOPE');
    expect(recorded).toContain('451');
    expect(recorded).not.toContain('mailbox busy');
    expect(holdsNeedle(recorded)).toEqual([]);
  });
});
