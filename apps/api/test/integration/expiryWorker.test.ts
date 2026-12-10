import { randomUUID } from 'node:crypto';
import { QUEUES } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import pino from 'pino';
import type { Job, PgBoss } from 'pg-boss';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { CustomerRow, Database, ProductRow } from '../../src/db/types.ts';
import {
  createProducerBoss,
  createWorkerBoss,
  ensureQueues,
  installBossSchema,
} from '../../src/jobs/boss.ts';
import { expireEntry } from '../../src/jobs/handlers/expire.ts';
import { sweepEntry } from '../../src/jobs/handlers/sweep.ts';
import { HANDLER_ENTRIES, registerHandlers } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import { createOrder } from '../../src/modules/orders/orders.service.ts';
import { resetDb } from '../support/db.ts';
import { makeCustomer, makeOrder, makeProduct } from '../support/factories.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';

// I10, through the real queue and the real library (design sections 8 and 10): the delayed
// `order.expire` job written by `createOrder` expires its order at the deadline, and the cron
// sweeper is the backstop for an order that has no job. A private database, because a registered
// consumer would take the jobs written by every other file, and pg-boss owns the `pgboss` schema of
// a database. The order lives two seconds (`ORDER_EXPIRY_SECONDS`) and the workers poll twice a second.
// The first group registers only the expiry entry, so no sweeper can be what expires the order.

const SECRET = 'expiry-worker-test-webhook-secret-0';

let priv: PrivateDatabase;
let config: Config;
let db: Kysely<Database>;
let producer: PgBoss;
let customer: CustomerRow;
let product: ProductRow;

beforeAll(async () => {
  priv = await createPrivateDatabase('expiry');
  config = loadConfig({
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: SECRET,
    LOG_LEVEL: 'silent',
    ORDER_EXPIRY_SECONDS: '2',
    // Every five minutes, so a tick that fires during the file is rare; one that does is harmless.
    SWEEP_CRON: '*/5 * * * *',
    SUPERVISE_SECONDS: '1',
    JOB_RETRY_BASE_SECONDS: '1',
    JOB_RETRY_MAX_DELAY_SECONDS: '1',
    JOB_RETRY_LIMIT: '3',
  });
  db = createDb(priv.url, { max: 6 });
  await migrateToLatest(db);
  await installBossSchema(priv.url);
  producer = await createProducerBoss(config);
  await ensureQueues(producer, config);
}, 120_000);

beforeEach(async () => {
  await resetDb(db);
  await sql`delete from pgboss.job`.execute(db);
  customer = await makeCustomer(db, { email: 'expiry-buyer@example.com' });
  product = await makeProduct(db, { inStock: 10 });
});

afterAll(async () => {
  await producer.stop({ graceful: false, timeout: 1000 });
  await db.destroy();
  await priv.drop();
}, 120_000);

function captureLog() {
  const lines: string[] = [];
  const log = pino(
    { level: 'info' },
    {
      write(line: string) {
        lines.push(line);
      },
    },
  );
  return { log, entries: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

// Polls until `check` returns something other than false or undefined. The deadline is generous and
// no assertion depends on how long a tick took.
async function eventually<T>(
  check: () => Promise<T | false | undefined> | T | false | undefined,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function jobState(id: string): Promise<{ state: string; retryCount: number }> {
  const { rows } = await sql<{ state: string; retry_count: number }>`
    select state::text as state, retry_count from pgboss.job where id = ${id}`.execute(db);
  const row = rows[0];
  if (row === undefined) throw new Error(`job ${id} not found`);
  return { state: row.state, retryCount: row.retry_count };
}

const untilState = (id: string, wanted: string) =>
  eventually(async () => {
    const row = await jobState(id);
    return row.state === wanted ? row : undefined;
  });

const orderRow = (id: string) =>
  db.selectFrom('orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

async function stockOf(p: ProductRow): Promise<number> {
  const row = await db
    .selectFrom('products')
    .select('in_stock')
    .where('id', '=', p.id)
    .executeTakeFirstOrThrow();
  return row.in_stock;
}

const poll = { pollingIntervalSeconds: 0.5 } as const;

// ---- the delayed job alone ---------------------------------------------------------------------------

describe('the delayed order.expire job, with no sweeper running', () => {
  let worker: PgBoss;
  let captured: ReturnType<typeof captureLog>;

  beforeAll(async () => {
    captured = captureLog();
    worker = await createWorkerBoss(config);
    await registerHandlers(worker, [{ ...expireEntry, work: poll }], {
      db,
      config,
      log: captured.log,
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    });
  }, 60_000);

  afterAll(async () => {
    await worker.stop({ graceful: false, timeout: 1000 });
  }, 60_000);

  it('expires an unpaid order at its deadline: stock back, count up, trail written, job completed', async () => {
    const created = await createOrder(
      { db, boss: producer, config },
      {
        idempotencyKey: randomUUID(),
        body: { email: customer.email, lines: [{ productId: product.id, quantity: 3 }] },
      },
    );
    const orderId = created.order.id;
    expect(await stockOf(product)).toBe(7);
    const { rows: before } = await sql<{ id: string; state: string }>`
      select id, state::text as state from pgboss.job
      where name = ${QUEUES.expire} and data->>'orderId' = ${orderId}`.execute(db);
    expect(before).toHaveLength(1);
    const jobId = before[0]!.id;

    // Only the job can have done this: the sweeper is not registered in this group.
    await eventually(async () => {
      const row = await orderRow(orderId);
      return row.payment_status === 'expired' ? row : undefined;
    });
    await untilState(jobId, 'completed');

    const order = await orderRow(orderId);
    expect(order).toMatchObject({ payment_status: 'expired', order_status: 'cancelled' });
    expect(await stockOf(product)).toBe(10);
    const owner = await db
      .selectFrom('customers')
      .select('abandoned_orders_count')
      .where('id', '=', customer.id)
      .executeTakeFirstOrThrow();
    expect(owner.abandoned_orders_count).toBe(1);
    const events = await db
      .selectFrom('order_events')
      .select(['type', 'actor'])
      .where('order_id', '=', orderId)
      .where('type', '=', 'order_expired')
      .execute();
    expect(events).toEqual([{ type: 'order_expired', actor: 'system' }]);
    // Within seconds of the deadline, in the database's own clock: it was the job, not a later tick.
    const { rows } = await sql<{ lateness: number }>`
      select extract(epoch from expired_at - expires_at)::float8 as lateness
      from orders where id = ${orderId}`.execute(db);
    expect(rows[0]?.lateness).toBeGreaterThanOrEqual(0);
    expect(rows[0]?.lateness).toBeLessThan(5);
    expect(await jobState(jobId)).toEqual({ state: 'completed', retryCount: 0 });
  }, 60_000);

  it('does nothing for an order that was paid in the meantime, and completes the job', async () => {
    const paid = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      paymentStatus: 'paid',
      expiresInSeconds: -5,
    });
    const jobId = (await producer.send(QUEUES.expire, { orderId: paid.id })) as string;

    await untilState(jobId, 'completed');

    expect(await orderRow(paid.id)).toMatchObject({ payment_status: 'paid', expired_at: null });
    expect(await stockOf(product)).toBe(9);
  });

  it('completes a poison job with no retry and logs it once, with the job id and nothing from its data', async () => {
    const before = captured.entries().length;
    const jobId = (await producer.send(QUEUES.expire, { orderId: 'not-a-uuid' })) as string;

    const done = await untilState(jobId, 'completed');
    // The retry base is a second: a retry would have shown by now.
    await new Promise((resolve) => setTimeout(resolve, 2500));

    expect(done.retryCount).toBe(0);
    expect(await jobState(jobId)).toEqual({ state: 'completed', retryCount: 0 });
    const logged = captured.entries().slice(before);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 50, jobId, queue: QUEUES.expire });
    expect(JSON.stringify(logged[0])).not.toContain('not-a-uuid');
  }, 60_000);
});

// ---- the handler on its own --------------------------------------------------------------------------

describe('the order.expire handler', () => {
  const job = (data: unknown): Job => ({ id: randomUUID(), name: QUEUES.expire, data }) as Job;

  it.each([
    ['no orderId', {}],
    ['an orderId that is not a string', { orderId: 5 }],
    ['an orderId that is not a uuid', { orderId: 'ORD-100001' }],
    ['no data at all', null],
    ['a list', [randomUUID()]],
  ])('completes without error and writes nothing for a job with %s', async (_label, data) => {
    const { log, entries } = captureLog();
    const order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      expiresInSeconds: -5,
    });

    await expect(
      expireEntry.handle([job(data)], {
        db,
        config,
        log,
        email: new FakeEmailSender(),
        refund: new ScriptedRefundProvider(),
      }),
    ).resolves.toBeUndefined();

    expect(entries()).toHaveLength(1);
    expect(entries()[0]).toMatchObject({ level: 50 });
    expect((await orderRow(order.id)).payment_status).toBe('pending');
  });

  it('expires the order named in each job of a fetch, and leaves the others', async () => {
    const { log } = captureLog();
    const first = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      expiresInSeconds: -5,
    });
    const second = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 2 }],
      expiresInSeconds: -5,
    });
    const third = await makeOrder(db, { customer, lines: [{ product, quantity: 1 }] });

    await expireEntry.handle([job({ orderId: first.id }), job({ orderId: second.id })], {
      db,
      config,
      log,
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    });

    expect((await orderRow(first.id)).payment_status).toBe('expired');
    expect((await orderRow(second.id)).payment_status).toBe('expired');
    expect((await orderRow(third.id)).payment_status).toBe('pending');
  });

  it('lets a failure of the expiry reach the library, which retries the job', async () => {
    const { log } = captureLog();
    const order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      expiresInSeconds: -5,
    });
    // Used once before it is closed: Kysely opens its pool lazily, and a pool never opened would be
    // opened afresh by the next query.
    const closed = createDb(priv.url, { max: 1 });
    await sql`select 1`.execute(closed);
    await closed.destroy();

    await expect(
      expireEntry.handle([job({ orderId: order.id })], {
        db: closed,
        config,
        log,
        email: new FakeEmailSender(),
        refund: new ScriptedRefundProvider(),
      }),
    ).rejects.toThrow();
    expect((await orderRow(order.id)).payment_status).toBe('pending');
  });
});

// ---- the sweeper as the backstop -------------------------------------------------------------------------

describe('the orders.sweep-expired job, for an order that has no job of its own', () => {
  let worker: PgBoss;
  let captured: ReturnType<typeof captureLog>;

  beforeAll(async () => {
    captured = captureLog();
    worker = await createWorkerBoss(config);
    await registerHandlers(worker, [{ ...sweepEntry, work: poll }], {
      db,
      config,
      log: captured.log,
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    });
  }, 60_000);

  afterAll(async () => {
    await worker.stop({ graceful: false, timeout: 1000 });
  }, 60_000);

  it('is scheduled with the configured cron, once', async () => {
    expect(await worker.getSchedules(QUEUES.sweep)).toMatchObject([{ cron: '*/5 * * * *' }]);
  });

  it('expires an overdue order when one job is sent by hand, and reports the counts', async () => {
    const order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 2 }],
      expiresInSeconds: -5,
    });
    // No `order.expire` job exists for it: it was made by the factory, not by `createOrder`.
    const { rows } = await sql`select 1 from pgboss.job where name = ${QUEUES.expire}`.execute(db);
    expect(rows).toHaveLength(0);

    const jobId = (await producer.send(QUEUES.sweep, {})) as string;
    await untilState(jobId, 'completed');

    expect(await orderRow(order.id)).toMatchObject({ payment_status: 'expired' });
    expect(await stockOf(product)).toBe(10);
    const summary = captured
      .entries()
      .find((line) => typeof line.expired === 'number' && line.queue === QUEUES.sweep);
    expect(summary).toMatchObject({ expired: 1, noop: 0, failed: 0, batches: 1, level: 30 });
  }, 60_000);

  it('fails the job when an order could not be expired, after expiring the others', async () => {
    const bad = await makeProduct(db, { id: 'prod_ew_bad', inStock: 10 });
    const failing = await makeOrder(db, {
      customer,
      lines: [{ product: bad, quantity: 1 }],
      expiresInSeconds: -50,
    });
    const fine = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 1 }],
      expiresInSeconds: -5,
    });
    await sql`
      create function refuse_ew_update() returns trigger language plpgsql as $$
      begin raise exception 'refused on purpose'; end $$`.execute(db);
    await sql`
      create trigger refuse_ew_update before update on products
      for each row when (old.id = ${sql.lit(bad.id)}) execute function refuse_ew_update()`.execute(
      db,
    );
    let jobId: string;
    try {
      jobId = (await producer.send(QUEUES.sweep, {})) as string;
      // The sweep queue never retries: the next tick is the retry, so the one failure is final.
      const failed = await untilState(jobId, 'failed');
      expect(failed.retryCount).toBe(0);
    } finally {
      await sql`drop trigger refuse_ew_update on products`.execute(db);
      await sql`drop function refuse_ew_update()`.execute(db);
    }

    expect((await orderRow(failing.id)).payment_status).toBe('pending');
    expect((await orderRow(fine.id)).payment_status).toBe('expired');
    const logged = captured.entries().find((line) => line.msg === 'job handler failed');
    expect(logged).toMatchObject({ queue: QUEUES.sweep, jobIds: [jobId] });
  }, 60_000);
});

// ---- the shipped registry --------------------------------------------------------------------------------

describe('the shipped registry', () => {
  it('holds the expiry entry and the sweeper entry once each', () => {
    expect(HANDLER_ENTRIES.filter((entry) => entry.queue === QUEUES.expire)).toEqual([expireEntry]);
    expect(HANDLER_ENTRIES.filter((entry) => entry.queue === QUEUES.sweep)).toEqual([sweepEntry]);
  });

  it('feeds the sweeper from the configured cron, and gives the expiry no schedule', () => {
    expect(sweepEntry.schedule?.cron(config)).toBe(config.sweepCron);
    expect(
      sweepEntry.schedule?.cron(
        loadConfig({
          DATABASE_URL: priv.url,
          PAYMENT_WEBHOOK_SECRET: SECRET,
          SWEEP_CRON: '*/2 * * * *',
        }),
      ),
    ).toBe('*/2 * * * *');
    expect(expireEntry.schedule).toBeUndefined();
  });
});
