import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { CustomerRow, Database, OrderRow, ProductRow } from '../../src/db/types.ts';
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
import { waitForLockWait } from '../support/locks.ts';
import { holdTransaction } from '../support/webhook.ts';

// I10 and I25 at function level (design section 7, "Expire" row, and section 8, "Expiry"):
// `expireOrder` is the one function that expires an order, one short transaction of guarded writes.
// It is called here directly; the delayed job, the sweeper and the real worker are the next task.
// The races are made deterministic with a lock the test holds, never a sleep: a transaction owns the
// order row, the callers are started and `pg_stat_activity` shows them queued behind it, and only then
// does the holder let go. The invariant checker runs after every test that built orders.

const db = testDb(); // five connections: assertions and the lock-wait poll
let racers: Kysely<Database>; // a pool of its own for the callers and the holders
let baseline: Baseline | undefined;
let customer: CustomerRow;
let a: ProductRow;
let b: ProductRow;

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
  customer = await makeCustomer(db);
  // Ids that sort a before b, so a test can tell ascending from the order the lines were written in.
  a = await makeProduct(db, { id: 'prod_exp_a', inStock: 10 });
  b = await makeProduct(db, { id: 'prod_exp_b', inStock: 10 });
});

afterEach(async () => {
  if (baseline) await assertInvariants(db, baseline);
});

// Takes the baseline of the invariant checker once the orders of the test exist: it takes each
// order's effect back out, so it gives the same baseline before or after a factory order is made.
async function checked(): Promise<void> {
  baseline = await captureBaseline(db);
}

const OVERDUE = -5; // seconds: the deadline passed five seconds ago

// An order for 2 of a and 3 of b, the lines written b first.
function orderOf(
  o: { expiresInSeconds?: number; paymentStatus?: OrderRow['payment_status'] } = {},
) {
  return makeOrder(db, {
    customer,
    lines: [
      { product: b, quantity: 3 },
      { product: a, quantity: 2 },
    ],
    expiresInSeconds: OVERDUE,
    ...o,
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

const orderRow = (id: string) =>
  db.selectFrom('orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const attemptRows = (orderId: string) =>
  db
    .selectFrom('payment_attempts')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();

const eventRows = (orderId: string) =>
  db
    .selectFrom('order_events')
    .select(['type', 'actor', 'data'])
    .where('order_id', '=', orderId)
    .orderBy('id')
    .execute();

const abandonedOf = async (): Promise<number> =>
  (
    await db
      .selectFrom('customers')
      .select('abandoned_orders_count')
      .where('id', '=', customer.id)
      .executeTakeFirstOrThrow()
  ).abandoned_orders_count;

// Everything an expiry could touch, for "nothing changed" checks.
async function footprint() {
  return {
    orders: await db
      .selectFrom('orders')
      .select(['id', 'payment_status', 'order_status', 'expires_at', 'expired_at', 'paid_at'])
      .orderBy('id')
      .execute(),
    attempts: await db
      .selectFrom('payment_attempts')
      .select(['id', 'status', 'completed_at'])
      .orderBy('id')
      .execute(),
    stock: await db.selectFrom('products').select(['id', 'in_stock']).orderBy('id').execute(),
    customers: await db
      .selectFrom('customers')
      .select(['id', 'completed_orders_count', 'abandoned_orders_count'])
      .orderBy('id')
      .execute(),
    events: await db
      .selectFrom('order_events')
      .select(['order_id', 'type'])
      .orderBy('id')
      .execute(),
  };
}

// The order's own row, locked by a transaction of its own until released.
function holdOrder(orderId: string, whileHeld?: (trx: Kysely<Database>) => Promise<void>) {
  return holdTransaction(racers, async (trx) => {
    await trx.selectFrom('orders').select('id').where('id', '=', orderId).forUpdate().execute();
    if (whileHeld) await whileHeld(trx);
  });
}

// ---- I10: the order --------------------------------------------------------------------------

describe('I10: an overdue pending order is expired', () => {
  it('cancels it, puts both products back, counts it for the customer and writes one event', async () => {
    const order = await orderOf();
    await checked();
    expect([await stockOf(a), await stockOf(b)]).toEqual([8, 7]);

    expect(await expireOrder(db, order.id)).toBe('expired');

    const expired = await orderRow(order.id);
    expect(expired).toMatchObject({ payment_status: 'expired', order_status: 'cancelled' });
    expect(expired.expired_at).toBeInstanceOf(Date);
    // The instant it was judged at is not before the deadline it was judged against (compared in
    // the database, never with the host's clock).
    const { rows } = await sql<{ judged_after_deadline: boolean }>`
      select expired_at >= expires_at as judged_after_deadline from orders where id = ${order.id}`.execute(
      db,
    );
    expect(rows[0]?.judged_after_deadline).toBe(true);
    expect([await stockOf(a), await stockOf(b)]).toEqual([10, 10]);
    expect(await abandonedOf()).toBe(1);
    expect(await eventRows(order.id)).toEqual([
      { type: 'order_expired', actor: 'system', data: {} },
    ]);
    // The order's own figures are what they were: only its state changed.
    expect(expired).toMatchObject({
      total_minor: order.total_minor,
      expires_at: order.expires_at,
      customer_id: customer.id,
    });
  });

  it('does it once: the second call answers noop and changes nothing', async () => {
    const order = await orderOf();
    await checked();
    expect(await expireOrder(db, order.id)).toBe('expired');
    const after = await footprint();

    expect(await expireOrder(db, order.id)).toBe('noop');

    expect(await footprint()).toEqual(after);
    expect(await abandonedOf()).toBe(1);
    expect(await eventRows(order.id)).toHaveLength(1);
  });

  it('does it once when two calls arrive together, queued behind the order lock', async () => {
    const order = await orderOf();
    await checked();
    const held = await holdOrder(order.id);

    const first = expireOrder(racers, order.id);
    const second = expireOrder(racers, order.id);
    try {
      await waitForLockWait(db, { minWaiters: 2 });
    } finally {
      await held.release('commit');
    }

    expect((await Promise.all([first, second])).sort()).toEqual(['expired', 'noop']);
    expect([await stockOf(a), await stockOf(b)]).toEqual([10, 10]);
    expect(await abandonedOf()).toBe(1);
    expect(await eventRows(order.id)).toHaveLength(1);
  });

  it('touches only its own order: another order of the customer, overdue or not, is left alone', async () => {
    const mine = await orderOf();
    const later = await orderOf({ expiresInSeconds: 600 });
    const overdueToo = await orderOf();
    await makeAttempt(db, later);
    await checked();

    expect(await expireOrder(db, mine.id)).toBe('expired');

    expect(await orderRow(later.id)).toMatchObject({ payment_status: 'pending' });
    expect(await orderRow(overdueToo.id)).toMatchObject({ payment_status: 'pending' });
    expect((await attemptRows(later.id)).map((row) => row.status)).toEqual(['initiated']);
    expect(await abandonedOf()).toBe(1);
    // Three orders held 2 + 2 + 2 of a and 3 + 3 + 3 of b; one has gone back.
    expect([await stockOf(a), await stockOf(b)]).toEqual([10 - 4, 10 - 6]);
  });

  it('gives back the units of a backorder product, which was below zero', async () => {
    const backordered = await makeProduct(db, {
      id: 'prod_exp_back',
      inStock: 0,
      allowBackorder: true,
    });
    const order = await makeOrder(db, {
      customer,
      lines: [
        { product: backordered, quantity: 3 },
        { product: a, quantity: 1 },
      ],
      expiresInSeconds: OVERDUE,
    });
    await checked();
    expect(await stockOf(backordered)).toBe(-3);

    expect(await expireOrder(db, order.id)).toBe('expired');

    expect(await stockOf(backordered)).toBe(0);
    expect(await stockOf(a)).toBe(10);
  });
});

describe('I10: what is not expired', () => {
  it('leaves a pending order that is not yet due, though a payment attempt is open on it', async () => {
    const order = await orderOf({ expiresInSeconds: 3600 });
    await makeAttempt(db, order);
    await checked();
    const before = await footprint();

    expect(await expireOrder(db, order.id)).toBe('noop');

    expect(await footprint()).toEqual(before);
  });

  it.each([
    ['paid', 'paid'],
    ['refund_pending', 'refund_pending'],
    ['refunded', 'refunded'],
    ['expired', 'expired'],
  ] as const)(
    'leaves a %s order alone even when its deadline is behind it',
    async (_label, status) => {
      const order = await orderOf({ paymentStatus: status });
      if (status !== 'expired') {
        const attempt = await makeAttempt(db, order, { status: 'succeeded' });
        await makeNotification(db, order);
        if (status === 'refund_pending') await makeRefund(db, order, attempt);
      }
      await checked();
      const before = await footprint();

      expect(await expireOrder(db, order.id)).toBe('noop');

      expect(await footprint()).toEqual(before);
    },
  );

  it('answers noop for an id that is not an order', async () => {
    await orderOf();
    await checked();
    const before = await footprint();

    expect(await expireOrder(db, randomUUID())).toBe('noop');

    expect(await footprint()).toEqual(before);
  });
});

// ---- I25: the attempt --------------------------------------------------------------------------

describe('I25: an open attempt does not outlive its order', () => {
  it('cancels it, stamps its completion and names it in the event', async () => {
    const order = await orderOf();
    const open = await makeAttempt(db, order);
    await checked();

    expect(await expireOrder(db, order.id)).toBe('expired');

    const [attempt] = await attemptRows(order.id);
    expect(attempt).toMatchObject({ id: open.id, status: 'cancelled' });
    expect(attempt?.completed_at).toBeInstanceOf(Date);
    // The order and its attempt were closed at the same instant, the one the deadline was judged at.
    const { rows } = await sql<{ same: boolean }>`
      select a.completed_at = o.expired_at as same
      from payment_attempts a join orders o on o.id = a.order_id
      where o.id = ${order.id}`.execute(db);
    expect(rows[0]?.same).toBe(true);
    expect(await eventRows(order.id)).toEqual([
      { type: 'order_expired', actor: 'system', data: { cancelledAttemptId: open.id } },
    ]);
    // [open-attempt] of the invariant checker holds in afterEach.
  });

  it('leaves attempts that are already closed as they were', async () => {
    const order = await orderOf();
    const failed = await makeAttempt(db, order, { status: 'failed', failureReason: 'declined' });
    const unapplied = await makeAttempt(db, order, { status: 'succeeded_unapplied' });
    const open = await makeAttempt(db, order);
    await checked();
    const closedBefore = (await attemptRows(order.id)).filter((row) => row.id !== open.id);

    expect(await expireOrder(db, order.id)).toBe('expired');

    const after = await attemptRows(order.id);
    expect(after.filter((row) => row.id !== open.id)).toEqual(closedBefore);
    expect(after.find((row) => row.id === failed.id)?.status).toBe('failed');
    expect(after.find((row) => row.id === unapplied.id)?.status).toBe('succeeded_unapplied');
    expect(after.find((row) => row.id === open.id)?.status).toBe('cancelled');
  });

  it('names no attempt in the event when none was open', async () => {
    const order = await orderOf();
    await makeAttempt(db, order, { status: 'failed' });
    await checked();

    expect(await expireOrder(db, order.id)).toBe('expired');

    expect(await eventRows(order.id)).toEqual([
      { type: 'order_expired', actor: 'system', data: {} },
    ]);
  });
});

// ---- the clock, the order of writes, and failure ---------------------------------------------------

describe('how the deadline is judged', () => {
  it('reads the clock after the lock: a deadline that passes while the call waits is a deadline passed', async () => {
    const order = await orderOf({ expiresInSeconds: 3600 });
    await checked();
    // The holder owns the order and moves its deadline to one second ahead of the database clock,
    // inside its transaction, so the call (which starts before it commits) sees the old hour ahead
    // and is queued. A decision read from `now()` (the call's own start), or from a clock read before
    // the lock, finds the order still in time; only a reading after the lock sees it overdue.
    let deadline = '';
    const held = await holdOrder(order.id, async (trx) => {
      const { rows } = await sql<{ d: string }>`
        update orders set expires_at = clock_timestamp() + interval '1 second'
        where id = ${order.id}
        returning expires_at::text as d`.execute(trx);
      deadline = rows[0]?.d ?? '';
    });

    const expiring = expireOrder(racers, order.id);
    try {
      await waitForLockWait(db);
      const until = Date.now() + 10_000;
      for (;;) {
        const { rows } = await sql<{ past: boolean }>`
          select clock_timestamp() > ${deadline}::timestamptz as past`.execute(db);
        if (rows[0]?.past) break;
        if (Date.now() > until) throw new Error('the deadline did not pass');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      await held.release('commit');
    }

    expect(await expiring).toBe('expired');
    expect(await orderRow(order.id)).toMatchObject({ payment_status: 'expired' });
    // It is stamped with the instant it was judged at, which is after the deadline (compared in the
    // database): a stamp taken at the start of the call would come before it.
    const { rows } = await sql<{ after: boolean }>`
      select expired_at >= expires_at as after from orders where id = ${order.id}`.execute(db);
    expect(rows[0]?.after).toBe(true);
  });
});

type WriteLog = { writes: string[]; db: Kysely<Database> };

// A Kysely over a pool of its own that records every write the database was sent: the table, and for
// a product the id.
function recordingDb(): WriteLog {
  const writes: string[] = [];
  const logged = new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: inject('databaseUrl'), max: 2 }),
    }),
    log(event) {
      if (event.level !== 'query') return;
      const match = /^(?:update|insert into) "(\w+)"/.exec(event.query.sql);
      if (match === null) return;
      const table = match[1] ?? '';
      const id =
        table === 'products'
          ? event.query.parameters.find((p): p is string => typeof p === 'string')
          : undefined;
      writes.push(id === undefined ? table : `${table}:${id}`);
    },
  });
  return { writes, db: logged };
}

describe('the order of the writes (the lock order of design section 6)', () => {
  it('writes the order, then its attempts, then the products in ascending id, then the customer, then the event', async () => {
    const order = await orderOf();
    await makeAttempt(db, order);
    await checked();
    const { writes, db: logged } = recordingDb();
    try {
      expect(await expireOrder(logged, order.id)).toBe('expired');
    } finally {
      await logged.destroy();
    }

    expect(writes).toEqual([
      'orders',
      'payment_attempts',
      'products:prod_exp_a',
      'products:prod_exp_b',
      'customers',
      'order_events',
    ]);
  });

  it('writes nothing at all when the order is not due', async () => {
    const order = await orderOf({ expiresInSeconds: 3600 });
    await checked();
    const { writes, db: logged } = recordingDb();
    try {
      expect(await expireOrder(logged, order.id)).toBe('noop');
    } finally {
      await logged.destroy();
    }

    expect(writes).toEqual([]);
  });

  it('lets two orders with the same products expire side by side 10 times with no deadlock', async () => {
    // Ten rounds of two orders hold 50 units of a and 60 of b: more than a fresh product has.
    await sql`update products set in_stock = 100`.execute(db);
    const rounds: [string, string][] = [];
    for (let round = 0; round < 10; round++) {
      const first = await orderOf();
      const second = await makeOrder(db, {
        customer,
        lines: [
          { product: a, quantity: 1 },
          { product: b, quantity: 1 },
        ],
        expiresInSeconds: OVERDUE,
      });
      rounds.push([first.id, second.id]);
    }
    await checked();

    for (const [first, second] of rounds) {
      // A deadlock would reject one of these with SQLSTATE 40P01, and Promise.all would fail the test.
      expect(await Promise.all([expireOrder(racers, first), expireOrder(racers, second)])).toEqual([
        'expired',
        'expired',
      ]);
    }
    expect([await stockOf(a), await stockOf(b)]).toEqual([100, 100]);
    expect(await abandonedOf()).toBe(20);
  });
});

describe('a write that fails leaves nothing behind', () => {
  // A trigger that refuses every UPDATE of one table, created and dropped inside the test: the
  // later writes of the expiry fail after the earlier ones were made.
  it.each([
    ['the stock', 'products'],
    ['the counter', 'customers'],
  ] as const)('rolls everything back when %s cannot be written', async (_what, table) => {
    const order = await orderOf();
    const open = await makeAttempt(db, order);
    await checked();
    const before = await footprint();
    const name = `refuse_${table}_update`;
    await sql`
      create function ${sql.id(name)}() returns trigger language plpgsql as $$
      begin raise exception 'refused on purpose'; end $$`.execute(db);
    await sql`
      create trigger ${sql.id(name)} before update on ${sql.table(table)}
      for each row execute function ${sql.id(name)}()`.execute(db);
    try {
      await expect(expireOrder(db, order.id)).rejects.toThrow('refused on purpose');
    } finally {
      await sql`drop trigger ${sql.id(name)} on ${sql.table(table)}`.execute(db);
      await sql`drop function ${sql.id(name)}()`.execute(db);
    }

    expect(await footprint()).toEqual(before);
    expect(await orderRow(order.id)).toMatchObject({ payment_status: 'pending', expired_at: null });
    expect((await attemptRows(order.id)).map((row) => [row.id, row.status])).toEqual([
      [open.id, 'initiated'],
    ]);
    expect(await eventRows(order.id)).toEqual([]);
  });
});
