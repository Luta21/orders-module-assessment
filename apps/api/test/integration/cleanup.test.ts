import { QUEUES } from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import pino from 'pino';
import type { Job } from 'pg-boss';
import { afterAll, afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { CustomerRow, Database, ProductRow } from '../../src/db/types.ts';
import {
  CLEANUP_CRON,
  IDEMPOTENCY_KEY_RETENTION,
  WEBHOOK_EVENT_RETENTION,
  cleanupEntry,
  runCleanup,
} from '../../src/jobs/handlers/cleanup.ts';
import { HANDLER_ENTRIES } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import { closeTestDb, resetDb, testDb } from '../support/db.ts';
import { testConfig } from '../support/env.ts';
import {
  makeAttempt,
  makeCustomer,
  makeEvent,
  makeNotification,
  makeOrder,
  makeProduct,
  makeRefund,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';

// I21 (design section 8 and the job table of section 10): the daily `maintenance.cleanup` job deletes
// idempotency keys older than 24 hours and webhook events older than 30 days, and nothing newer, and
// touches nothing else. Rows are aged by direct inserts whose `created_at` and `received_at` are the
// database's own clock minus an interval, so no test compares the database clock with the host's.
// The margins (a minute either side of each limit) are wide enough that the milliseconds the test
// takes cannot move a row across a limit.

const db = testDb();
let baseline: Baseline | undefined;
let customer: CustomerRow;
let product: ProductRow;

afterAll(async () => {
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(db);
  baseline = undefined;
  customer = await makeCustomer(db);
  product = await makeProduct(db, { inStock: 50 });
});

afterEach(async () => {
  if (baseline) await assertInvariants(db, baseline);
});

let sequence = 0;

// A key aged by `age` (a Postgres interval): `scope` and `key` are unique per call.
async function aKey(age: string, orderId: string | null = null): Promise<string> {
  const key = `key-${++sequence}`;
  await sql`
    insert into idempotency_keys (scope, key, request_hash, order_id, created_at)
    values (${`order.create:${customer.id}`}, ${key}, ${`hash-${sequence}`}, ${orderId},
            clock_timestamp() - ${age}::interval)`.execute(db);
  return key;
}

async function anEvent(age: string): Promise<string> {
  const id = `evt_${++sequence}`;
  await sql`
    insert into webhook_events (provider, event_id, received_at)
    values ('simulator', ${id}, clock_timestamp() - ${age}::interval)`.execute(db);
  return id;
}

const keysLeft = async (): Promise<string[]> =>
  (await db.selectFrom('idempotency_keys').select('key').orderBy('key').execute()).map(
    (row) => row.key,
  );

const eventsLeft = async (): Promise<string[]> =>
  (await db.selectFrom('webhook_events').select('event_id').orderBy('event_id').execute()).map(
    (row) => row.event_id,
  );

// Every row of the two tables, for "the kept rows are untouched" checks.
const keyRows = () => db.selectFrom('idempotency_keys').selectAll().orderBy('key').execute();
const eventRows = () => db.selectFrom('webhook_events').selectAll().orderBy('event_id').execute();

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

// ---- the idempotency keys ------------------------------------------------------------------------------

describe('I21: idempotency keys', () => {
  it('deletes the keys older than 24 hours and keeps the newer ones', async () => {
    const old = [await aKey('25 hours'), await aKey('24 hours 1 minute'), await aKey('40 days')];
    const kept = [
      await aKey('23 hours 59 minutes'),
      await aKey('1 minute'),
      await aKey('0 seconds'),
    ];
    const before = await keyRows();

    const result = await runCleanup(db);

    expect(result.idempotencyKeys).toBe(3);
    expect(await keysLeft()).toEqual([...kept].sort());
    // The kept rows are exactly what they were.
    expect(await keyRows()).toEqual(before.filter((row) => kept.includes(row.key)));
    expect(old.some((key) => kept.includes(key))).toBe(false);
  });

  it('deletes a key that names an order, and leaves the order and everything about it alone', async () => {
    const order = await makeOrder(db, { customer, lines: [{ product, quantity: 2 }] });
    const attempt = await makeAttempt(db, order);
    await makeEvent(db, order);
    await makeNotification(db, order);
    await makeRefund(db, order, attempt, { kind: 'unapplied_payment' });
    await aKey('2 days', order.id);
    baseline = await captureBaseline(db);
    const counts = await countsOfEverythingElse();
    const orderBefore = await db
      .selectFrom('orders')
      .selectAll()
      .where('id', '=', order.id)
      .executeTakeFirstOrThrow();

    expect((await runCleanup(db)).idempotencyKeys).toBe(1);

    expect(await keysLeft()).toEqual([]);
    expect(await countsOfEverythingElse()).toEqual(counts);
    expect(
      await db
        .selectFrom('orders')
        .selectAll()
        .where('id', '=', order.id)
        .executeTakeFirstOrThrow(),
    ).toEqual(orderBefore);
  });
});

// ---- the webhook events ------------------------------------------------------------------------------

describe('I21: webhook events', () => {
  it('deletes the events older than 30 days and keeps the newer ones', async () => {
    await anEvent('31 days');
    await anEvent('30 days 1 minute');
    await anEvent('1 year');
    const kept = [
      await anEvent('29 days 23 hours'),
      await anEvent('2 days'),
      await anEvent('25 hours'),
      await anEvent('1 day'),
      await anEvent('1 minute'),
    ];
    const before = await eventRows();

    const result = await runCleanup(db);

    expect(result.webhookEvents).toBe(3);
    expect(await eventsLeft()).toEqual([...kept].sort());
    expect(await eventRows()).toEqual(before.filter((row) => kept.includes(row.event_id)));
  });

  it('applies the limit of each table to that table: a 2-day-old event stays, a 2-day-old key goes', async () => {
    const key = await aKey('2 days');
    const event = await anEvent('2 days');

    expect(await runCleanup(db)).toEqual({ idempotencyKeys: 1, webhookEvents: 0 });

    expect(await keysLeft()).not.toContain(key);
    expect(await eventsLeft()).toEqual([event]);
  });

  it('keeps a 29-day-old event though a key of that age goes', async () => {
    await aKey('29 days');
    const event = await anEvent('29 days');

    await runCleanup(db);

    expect(await keysLeft()).toEqual([]);
    expect(await eventsLeft()).toEqual([event]);
  });
});

// ---- both together -----------------------------------------------------------------------------------

describe('a whole run', () => {
  it('returns what each delete removed, logs the counts, and finds nothing the second time', async () => {
    await aKey('25 hours');
    await aKey('3 days');
    const keptKey = await aKey('1 hour');
    await anEvent('31 days');
    const keptEvent = await anEvent('10 days');
    const { log, entries } = captureLog();

    expect(await runCleanup(db, log)).toEqual({ idempotencyKeys: 2, webhookEvents: 1 });

    const logged = entries();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 30, idempotencyKeys: 2, webhookEvents: 1 });
    expect(await keysLeft()).toEqual([keptKey]);
    expect(await eventsLeft()).toEqual([keptEvent]);

    const after = { keys: await keyRows(), events: await eventRows() };
    expect(await runCleanup(db)).toEqual({ idempotencyKeys: 0, webhookEvents: 0 });
    expect({ keys: await keyRows(), events: await eventRows() }).toEqual(after);
  });

  it('does nothing and says so when there is nothing to delete', async () => {
    expect(await runCleanup(db)).toEqual({ idempotencyKeys: 0, webhookEvents: 0 });
  });

  it('keeps every other table as it was, whatever the age of its rows', async () => {
    // A backdated order and its trail are not what the cleanup is for: only the two tables are.
    const order = await makeOrder(db, { customer, lines: [{ product, quantity: 1 }] });
    const attempt = await makeAttempt(db, order, { status: 'failed' });
    await makeEvent(db, order);
    await makeNotification(db, order, { status: 'sent' });
    await makeRefund(db, order, attempt, { kind: 'unapplied_payment', status: 'succeeded' });
    await sql`update orders set created_at = clock_timestamp() - interval '2 years'`.execute(db);
    await sql`update order_events set created_at = clock_timestamp() - interval '2 years'`.execute(
      db,
    );
    await aKey('2 days');
    await anEvent('2 years');
    baseline = await captureBaseline(db);
    const counts = await countsOfEverythingElse();

    await runCleanup(db);

    expect(await countsOfEverythingElse()).toEqual(counts);
  });
});

// ---- the constants --------------------------------------------------------------------------------------

describe('the limits', () => {
  it('are 24 hours for a key and 30 days for a webhook event, and the job runs daily', () => {
    expect(IDEMPOTENCY_KEY_RETENTION).toBe('24 hours');
    expect(WEBHOOK_EVENT_RETENTION).toBe('30 days');
    expect(CLEANUP_CRON).toBe('17 3 * * *');
  });
});

// ---- the job ------------------------------------------------------------------------------------------

describe('the maintenance.cleanup entry', () => {
  const job = (): Job => ({ id: 'job-1', name: QUEUES.cleanup, data: {} }) as Job;
  const config = testConfig(inject('databaseUrl'));

  it('is the entry of the cleanup queue, once in the shipped registry, on its daily cron', () => {
    expect(cleanupEntry.queue).toBe(QUEUES.cleanup);
    expect(HANDLER_ENTRIES.filter((entry) => entry.queue === QUEUES.cleanup)).toEqual([
      cleanupEntry,
    ]);
    expect(cleanupEntry.schedule?.cron(config)).toBe('17 3 * * *');
  });

  it('runs the cleanup with the context, and logs the counts under the context logger', async () => {
    await aKey('2 days');
    await anEvent('40 days');
    const { log, entries } = captureLog();

    await expect(
      cleanupEntry.handle([job()], {
        db,
        config,
        log,
        email: new FakeEmailSender(),
        refund: new ScriptedRefundProvider(),
      }),
    ).resolves.toBeUndefined();

    expect(await keysLeft()).toEqual([]);
    expect(await eventsLeft()).toEqual([]);
    expect(entries()).toHaveLength(1);
    expect(entries()[0]).toMatchObject({ idempotencyKeys: 1, webhookEvents: 1 });
  });

  it('lets a failure reach the library: the next day is the retry', async () => {
    const { log } = captureLog();
    const closed: Kysely<Database> = createDb(inject('databaseUrl'), { max: 1 });
    await sql`select 1`.execute(closed);
    await closed.destroy();

    await expect(
      cleanupEntry.handle([job()], {
        db: closed,
        config,
        log,
        email: new FakeEmailSender(),
        refund: new ScriptedRefundProvider(),
      }),
    ).rejects.toThrow();
  });
});

// The number of rows in every table the cleanup must not touch.
async function countsOfEverythingElse(): Promise<Record<string, number>> {
  const tables = [
    'customers',
    'products',
    'orders',
    'order_lines',
    'payment_attempts',
    'order_events',
    'refunds',
    'email_notifications',
    'discount_coupons',
    'simulator_decisions',
  ] as const;
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const row = await db
      .selectFrom(table)
      .select(({ fn }) => fn.countAll().as('n'))
      .executeTakeFirstOrThrow();
    counts[table] = Number(row.n);
  }
  return counts;
}
