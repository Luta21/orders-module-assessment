import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { CustomerRow, Database, OrderRow, ProductRow } from '../../src/db/types.ts';
import { sweepExpired } from '../../src/jobs/handlers/sweep.ts';
import { expireOrder } from '../../src/modules/orders/expire.ts';
import { closeTestDb, resetDb, testDb } from '../support/db.ts';
import {
  makeAttempt,
  makeCustomer,
  makeNotification,
  makeOrder,
  makeProduct,
  makeRefund,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';

// I10, the sweeper (design section 8, "Expiry"): the cron job that is the guarantee behind the
// delayed per-order job. It reads the ids of the overdue `pending` orders in batches with a plain
// read, expires each one with `expireOrder` in a transaction of its own, isolates a failure so one
// bad order cannot block the rest, and only after the loop throws if any failed. The function needs a
// real database, so it has no unit file; the worker that runs it as a job is in expiryWorker.test.ts.
// The invariant checker runs after every test, so the stock and the counters are proved, not only
// the statuses.

const db = testDb(); // five connections: assertions
let racers: Kysely<Database>; // a pool of its own for the sweeps that run side by side
let baseline: Baseline | undefined;
let customer: CustomerRow;
let a: ProductRow;
let b: ProductRow;

const EMAIL = 'sweep-buyer@example.com';

beforeAll(() => {
  racers = createDb(inject('databaseUrl'), { max: 8 });
});

afterAll(async () => {
  await racers.destroy();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(db);
  baseline = undefined;
  customer = await makeCustomer(db, { email: EMAIL });
  a = await makeProduct(db, { id: 'prod_sw_a', inStock: 1000 });
  b = await makeProduct(db, { id: 'prod_sw_b', inStock: 1000 });
});

afterEach(async () => {
  if (baseline) await assertInvariants(db, baseline);
});

// Takes the baseline of the invariant checker once the orders of the test exist: it takes each
// order's effect back out, so it gives the same baseline before or after a factory order is made.
async function checked(): Promise<void> {
  baseline = await captureBaseline(db);
}

// An overdue pending order for one unit of `product`. A larger `secondsOverdue` is an earlier
// deadline, and the sweeper reads in deadline order, so it is read first.
function overdue(product: ProductRow, secondsOverdue = 5): Promise<OrderRow> {
  return makeOrder(db, {
    customer,
    lines: [{ product, quantity: 1 }],
    expiresInSeconds: -secondsOverdue,
  });
}

async function stockOf(product: ProductRow): Promise<number> {
  const row = await db
    .selectFrom('products')
    .select('in_stock')
    .where('id', '=', product.id)
    .executeTakeFirstOrThrow();
  return row.in_stock;
}

const abandonedOf = async (): Promise<number> =>
  (
    await db
      .selectFrom('customers')
      .select('abandoned_orders_count')
      .where('id', '=', customer.id)
      .executeTakeFirstOrThrow()
  ).abandoned_orders_count;

async function statusesOf(ids: string[]): Promise<Map<string, string>> {
  const rows = await db
    .selectFrom('orders')
    .select(['id', 'payment_status'])
    .where('id', 'in', ids)
    .execute();
  return new Map(rows.map((row) => [row.id, row.payment_status]));
}

const eventCount = async (type: string): Promise<number> =>
  Number(
    (
      await db
        .selectFrom('order_events')
        .select(({ fn }) => fn.countAll().as('n'))
        .where('type', '=', type as never)
        .executeTakeFirstOrThrow()
    ).n,
  );

// Everything an expiry could touch on the given orders, for "nothing changed" checks.
async function footprint(ids: string[]) {
  return {
    orders: await db
      .selectFrom('orders')
      .select(['id', 'payment_status', 'order_status', 'expires_at', 'expired_at', 'paid_at'])
      .where('id', 'in', ids)
      .orderBy('id')
      .execute(),
    attempts: await db
      .selectFrom('payment_attempts')
      .select(['id', 'status', 'completed_at'])
      .where('order_id', 'in', ids)
      .orderBy('id')
      .execute(),
    events: await db
      .selectFrom('order_events')
      .select(['order_id', 'type'])
      .where('order_id', 'in', ids)
      .orderBy('id')
      .execute(),
  };
}

// A trigger that refuses every UPDATE of one product row, created and dropped inside the test: the
// expiry of an order that holds that product fails, and no other does.
async function refusingProduct<T>(productId: string, run: () => Promise<T>): Promise<T> {
  await sql`
    create function refuse_sweep_update() returns trigger language plpgsql as $$
    begin raise exception 'refused on purpose'; end $$`.execute(db);
  await sql`
    create trigger refuse_sweep_update before update on products
    for each row when (old.id = ${sql.lit(productId)}) execute function refuse_sweep_update()`.execute(
    db,
  );
  try {
    return await run();
  } finally {
    await sql`drop trigger refuse_sweep_update on products`.execute(db);
    await sql`drop function refuse_sweep_update()`.execute(db);
  }
}

// A clock that fails the test, instead of hanging it, once a run has read it too often: a run that
// reads the same failing orders again would never end.
function guardedClock(limit = 50): () => number {
  let reads = 0;
  return () => {
    if (++reads > limit) throw new Error('the sweep did not end');
    return 0;
  };
}

// A pool of its own whose sessions never use an index, so a query with no ORDER BY returns rows in the
// order they were written, whatever the planner would otherwise have picked.
function withoutIndexScans(): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        connectionString: inject('databaseUrl'),
        max: 2,
        options: '-c enable_indexscan=off -c enable_bitmapscan=off -c enable_indexonlyscan=off',
      }),
    }),
  });
}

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
  return { log, lines, entries: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

// ---- what it expires ---------------------------------------------------------------------------

describe('I10: the sweeper expires what is overdue', () => {
  it('clears 250 overdue orders in one run, in three batches of up to 100', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 250; i++) ids.push((await overdue(i % 2 === 0 ? a : b, 5 + (i % 7))).id);
    const notDue = await makeOrder(db, { customer, lines: [{ product: a, quantity: 1 }] });
    await checked();
    expect([await stockOf(a), await stockOf(b)]).toEqual([1000 - 125 - 1, 1000 - 125]);

    const result = await sweepExpired(db);

    expect(result).toEqual({ expired: 250, noop: 0, failed: 0, batches: 3 });
    const statuses = await statusesOf(ids);
    expect([...statuses.values()].every((status) => status === 'expired')).toBe(true);
    expect(statuses.size).toBe(250);
    // Everything went back except the unit the order that is not due still holds.
    expect([await stockOf(a), await stockOf(b)]).toEqual([999, 1000]);
    expect(await abandonedOf()).toBe(250);
    expect(await eventCount('order_expired')).toBe(250);
    expect((await statusesOf([notDue.id])).get(notDue.id)).toBe('pending');
  }, 120_000);

  it('touches only overdue pending orders, and leaves paid, refunds and expired orders as they are', async () => {
    const mine = [await overdue(a), await overdue(b), await overdue(a, 600)];
    await makeAttempt(db, mine[0]!);
    const others: OrderRow[] = [];
    const notDue = await makeOrder(db, {
      customer,
      lines: [{ product: a, quantity: 1 }],
      expiresInSeconds: 600,
    });
    await makeAttempt(db, notDue);
    others.push(notDue);
    for (const status of ['paid', 'refund_pending', 'refunded', 'expired'] as const) {
      const order = await makeOrder(db, {
        customer,
        lines: [{ product: b, quantity: 1 }],
        paymentStatus: status,
        expiresInSeconds: -60,
      });
      if (status !== 'expired') {
        const attempt = await makeAttempt(db, order, { status: 'succeeded' });
        await makeNotification(db, order);
        if (status === 'refund_pending') await makeRefund(db, order, attempt);
      }
      others.push(order);
    }
    await checked();
    const before = await footprint(others.map((order) => order.id));

    // `noop` stays 0: a sweeper that read paid or refunded orders would only find out in `expireOrder`.
    expect(await sweepExpired(db)).toEqual({ expired: 3, noop: 0, failed: 0, batches: 1 });

    expect(await footprint(others.map((order) => order.id))).toEqual(before);
    const statuses = await statusesOf(mine.map((order) => order.id));
    expect([...statuses.values()]).toEqual(['expired', 'expired', 'expired']);
    const attempt = await db
      .selectFrom('payment_attempts')
      .select('status')
      .where('order_id', '=', mine[0]!.id)
      .executeTakeFirstOrThrow();
    expect(attempt.status).toBe('cancelled');
  });

  it('finds nothing the second time, and changes nothing', async () => {
    const ids = [(await overdue(a)).id, (await overdue(b)).id];
    await checked();
    expect(await sweepExpired(db)).toMatchObject({ expired: 2, batches: 1 });
    const after = await footprint(ids);

    expect(await sweepExpired(db)).toEqual({ expired: 0, noop: 0, failed: 0, batches: 0 });

    expect(await footprint(ids)).toEqual(after);
    expect(await abandonedOf()).toBe(2);
  });

  it('expires each order once when two sweeps run side by side over the same list', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) ids.push((await overdue(i % 2 === 0 ? a : b, 5 + i)).id);
    await checked();

    // Neither sweep expires anything until both have read the list, so both hold all 30 ids and race
    // on every one of them: for each order exactly one of the two wins.
    const gate = Promise.withResolvers<void>();
    let arrived = 0;
    const gated = () => {
      let first = true;
      return async (database: Kysely<Database>, orderId: string) => {
        if (first) {
          first = false;
          if (++arrived === 2) gate.resolve();
          await gate.promise;
        }
        return expireOrder(database, orderId);
      };
    };
    const [one, two] = await Promise.all([
      sweepExpired(racers, { expire: gated() }),
      sweepExpired(racers, { expire: gated() }),
    ]);

    expect(one.expired + two.expired).toBe(30);
    expect(one.noop + two.noop).toBe(30);
    expect(one.failed + two.failed).toBe(0);
    expect(await abandonedOf()).toBe(30);
    expect(await eventCount('order_expired')).toBe(30);
    expect([await stockOf(a), await stockOf(b)]).toEqual([1000, 1000]);
  });
});

// ---- failure -------------------------------------------------------------------------------------

describe('one order that cannot be expired does not stop the others', () => {
  it('finishes every batch, then throws naming the count, and the next run takes the order', async () => {
    const bad = await makeProduct(db, { id: 'prod_sw_bad', inStock: 10 });
    // The failing order has the earliest deadline, so it is read first, in the first of three
    // batches of two: a run that stopped at the first failure, or threw at the end of the first
    // batch, would leave the rest pending.
    const failing = await overdue(bad, 100);
    const rest: OrderRow[] = [];
    for (let i = 0; i < 4; i++) rest.push(await overdue(a, 50 - i));
    await checked();
    const { log, entries, lines } = captureLog();

    await refusingProduct(bad.id, async () => {
      await expect(sweepExpired(db, { batchSize: 2, log, clock: guardedClock() })).rejects.toThrow(
        'sweep: 1 order(s) could not be expired',
      );
    });

    expect((await statusesOf([failing.id])).get(failing.id)).toBe('pending');
    const statuses = await statusesOf(rest.map((order) => order.id));
    expect([...statuses.values()]).toEqual(['expired', 'expired', 'expired', 'expired']);
    expect(await abandonedOf()).toBe(4);
    expect(await stockOf(a)).toBe(1000);
    expect(await stockOf(bad)).toBe(9);
    // The failure is logged with the order's id and the kind of error, and nothing else: not the
    // message (which may quote a row) and not the customer.
    const failure = entries().find((line) => line.orderId === failing.id);
    expect(failure).toMatchObject({ level: 50, orderId: failing.id });
    expect(Object.keys(failure ?? {}).sort()).toEqual(
      ['errorName', 'hostname', 'level', 'msg', 'orderId', 'pid', 'time'].sort(),
    );
    expect(lines.join('\n')).not.toContain('refused on purpose');

    // Nothing is stuck: with the trigger gone the next run expires it, and finds nothing wrong.
    expect(await sweepExpired(db)).toEqual({ expired: 1, noop: 0, failed: 0, batches: 1 });
    expect((await statusesOf([failing.id])).get(failing.id)).toBe('expired');
    expect(await abandonedOf()).toBe(5);
  });

  it('does not loop forever over orders that keep failing: each is tried once per run', async () => {
    const bad = await makeProduct(db, { id: 'prod_sw_bad2', inStock: 10 });
    const ids = [
      (await overdue(bad, 30)).id,
      (await overdue(bad, 20)).id,
      (await overdue(bad, 10)).id,
    ];
    await checked();
    const tried: string[] = [];

    await refusingProduct(bad.id, async () => {
      await expect(
        sweepExpired(db, {
          batchSize: 2,
          clock: guardedClock(),
          expire: (database, orderId) => {
            tried.push(orderId);
            return expireOrder(database, orderId);
          },
        }),
      ).rejects.toThrow('sweep: 3 order(s) could not be expired');
    });

    expect(tried).toEqual(ids);
    expect([...(await statusesOf(ids)).values()]).toEqual(['pending', 'pending', 'pending']);
  });
});

// ---- the keyset cursor ----------------------------------------------------------------------------

describe('the cursor of the read', () => {
  it('walks orders whose deadline is the same instant, one to a batch, and takes every one', async () => {
    const ids = [(await overdue(a)).id, (await overdue(b)).id, (await overdue(a)).id];
    await sql`
      update orders set expires_at = (select min(expires_at) from orders where id in (${sql.join(ids)}))
      where id in (${sql.join(ids)})`.execute(db);
    await checked();

    // The tie is broken by id: a cursor on the deadline alone would step past the other two.
    expect(await sweepExpired(db, { batchSize: 1, clock: guardedClock() })).toEqual({
      expired: 3,
      noop: 0,
      failed: 0,
      batches: 3,
    });
    expect([...(await statusesOf(ids)).values()]).toEqual(['expired', 'expired', 'expired']);
  });

  it('is carried as the database text, so deadlines one microsecond apart are two places in the list', async () => {
    const bad = await makeProduct(db, { id: 'prod_sw_bad4', inStock: 10 });
    const first = await overdue(bad, 30);
    const second = await overdue(bad, 30);
    const healthy = await overdue(a, 5);
    // The second deadline is exactly one microsecond after the first. A cursor that went through a
    // JavaScript Date would round the first to the millisecond, below itself, and read it again.
    await sql`
      update orders set expires_at = (select expires_at from orders where id = ${first.id})
        + interval '1 microsecond'
      where id = ${second.id}`.execute(db);
    await checked();
    const tried: string[] = [];

    await refusingProduct(bad.id, async () => {
      await expect(
        sweepExpired(db, {
          batchSize: 1,
          clock: guardedClock(),
          expire: (database, orderId) => {
            tried.push(orderId);
            return expireOrder(database, orderId);
          },
        }),
      ).rejects.toThrow('sweep: 2 order(s) could not be expired');
    });

    expect(tried).toEqual([first.id, second.id, healthy.id]);
    expect((await statusesOf([healthy.id])).get(healthy.id)).toBe('expired');
  });

  it('reads in deadline order whatever the database does to find the rows', async () => {
    // Each order is more overdue than the one before it, so the order the rows were written in is the
    // reverse of their deadline order. On sessions that never use an index, a read with no ORDER BY
    // returns them as written, and a cursor over the wrong order would step past some of them.
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push((await overdue(i % 2 === 0 ? a : b, 10 + 10 * i)).id);
    await checked();
    const scanning = withoutIndexScans();
    try {
      expect(await sweepExpired(scanning, { batchSize: 3, clock: guardedClock() })).toEqual({
        expired: 8,
        noop: 0,
        failed: 0,
        batches: 3,
      });
    } finally {
      await scanning.destroy();
    }
    expect([...(await statusesOf(ids)).values()].every((status) => status === 'expired')).toBe(
      true,
    );
  });
});

// ---- the budget ----------------------------------------------------------------------------------

describe('the run-time budget', () => {
  it('stops after the batch that used it up, leaves the rest for the next tick, and does not fail', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await overdue(a, 50 - i)).id);
    await checked();
    // The clock reads 0 when the run starts and is past the budget once the first batch is done.
    let reads = 0;
    const clock = () => (reads++ === 0 ? 0 : 60_000);

    const result = await sweepExpired(db, { batchSize: 2, budgetMs: 50_000, clock });

    expect(result).toEqual({ expired: 2, noop: 0, failed: 0, batches: 1 });
    const statuses = await statusesOf(ids);
    expect(ids.map((id) => statuses.get(id))).toEqual([
      'expired',
      'expired',
      'pending',
      'pending',
      'pending',
    ]);
    // The next tick has the whole budget again.
    expect(await sweepExpired(db, { batchSize: 2 })).toMatchObject({ expired: 3, batches: 2 });
  });

  it('counts a budget used up exactly as used up', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await overdue(a, 50 - i)).id);
    await checked();
    let reads = 0;
    const clock = () => (reads++ === 0 ? 1_000 : 51_000); // exactly 50 000 ms after the start

    expect(await sweepExpired(db, { batchSize: 2, budgetMs: 50_000, clock })).toEqual({
      expired: 2,
      noop: 0,
      failed: 0,
      batches: 1,
    });
  });

  it('keeps going while the clock is inside the budget', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await overdue(a, 50 - i)).id);
    await checked();

    const result = await sweepExpired(db, { batchSize: 2, budgetMs: 50_000, clock: () => 49_999 });

    expect(result).toEqual({ expired: 5, noop: 0, failed: 0, batches: 3 });
  });
});

describe('the options', () => {
  it.each([[0], [-1], [1.5], [Number.NaN], [Number.MAX_SAFE_INTEGER + 1]])(
    'refuses a batch size of %s, and reads nothing',
    async (batchSize) => {
      const order = await overdue(a);
      await checked();

      await expect(sweepExpired(db, { batchSize })).rejects.toBeInstanceOf(RangeError);

      expect((await statusesOf([order.id])).get(order.id)).toBe('pending');
    },
  );
});

// ---- logs ----------------------------------------------------------------------------------------

describe('what the sweeper logs', () => {
  it('names orders by id and never writes an address', async () => {
    const bad = await makeProduct(db, { id: 'prod_sw_bad3', inStock: 10 });
    const failing = await overdue(bad, 20);
    await overdue(a, 10);
    await checked();
    const { log, lines } = captureLog();

    await refusingProduct(bad.id, async () => {
      await expect(sweepExpired(db, { batchSize: 1, log, clock: guardedClock() })).rejects.toThrow(
        'sweep: 1 order(s) could not be expired',
      );
    });

    expect(lines.length).toBeGreaterThan(0);
    const text = lines.join('\n');
    expect(text).toContain(failing.id);
    expect(text).not.toContain(EMAIL);
    expect(text).not.toContain('@');
    expect(text).not.toContain(customer.name);
  });
});
