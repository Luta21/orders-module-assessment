import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { QUEUES, type EventType } from '@orders/shared';
import { sql, type Transaction } from 'kysely';
import type { Job, PgBoss, SendOptions } from 'pg-boss';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { CustomerRow, Database, OrderRow, ProductRow, RefundRow } from '../../src/db/types.ts';
import { refundDlqEntry } from '../../src/jobs/handlers/refundDeadLetter.ts';
import { refundEntry } from '../../src/jobs/handlers/refund.ts';
import { HANDLER_ENTRIES, type HandlerContext } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { expireOrder } from '../../src/modules/orders/expire.ts';
import { lockOrder } from '../../src/modules/orders/lock.ts';
import { processRefund } from '../../src/modules/refunds/process.ts';
import { redriveRefund } from '../../src/modules/refunds/redrive.ts';
import { markRefundUnresolved } from '../../src/modules/refunds/unresolved.ts';
import { clearJobs, closeTestBoss, jobsOf, testBoss } from '../support/boss.ts';
import { closeTestDb, resetDb, testDb } from '../support/db.ts';
import { TEST_WEBHOOK_SECRET, testConfig } from '../support/env.ts';
import {
  makeAttempt,
  makeCustomer,
  makeNotification,
  makeOrder,
  makeProduct,
  makeRefund,
  type AttemptRow,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { waitForLockWait } from '../support/locks.ts';
import { freePort } from '../support/procs.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import { holdTransaction } from '../support/webhook.ts';

// I15 and I24, the recovery half (design section 7, "Refund unresolved", and section 8, "Refund"):
// what happens to a refund the library has given up on, and how a person puts it right.
//
//   markRefundUnresolved   the dead-letter handler's work: flag a refund that is still `requested`
//                          and not yet flagged, once, and touch nothing else (never the order);
//   redriveRefund          `npm run refund:redrive`: clear the flag and queue the same refund again
//                          (the same provider key), in one transaction under the order lock;
//   the command            a real process: its exit codes, its output, `npm run` from the root.
//
// The three are proven at function level against the shared database, with the real `processRefund`
// and a scripted provider for the rest of the story. What the real queue adds (the library's own
// dead-lettering) is the file of 9.5. Every race holds the order lock in a transaction of the test's
// own, waits on `pg_stat_activity` until the contenders are queued behind it, never on a timer, and
// ends the holder in a `finally`.

const db = testDb();
const holderDb = createDb(inject('databaseUrl'), { max: 2 });
const config = testConfig(inject('databaseUrl'), {});
const provider = new ScriptedRefundProvider();
const silent = pino({ level: 'silent' });

let producer: PgBoss;
let baseline: Baseline | undefined;

beforeAll(async () => {
  producer = await testBoss();
});

afterAll(async () => {
  await holderDb.destroy();
  await closeTestBoss();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(db);
  await clearJobs(db);
  provider.reset();
  baseline = undefined;
});

afterEach(async () => {
  provider.release();
  if (baseline) await assertInvariants(db, baseline);
});

function captureLog() {
  const lines: string[] = [];
  const log = pino(
    { level: 'trace' },
    {
      write(line: string) {
        lines.push(line);
      },
    },
  );
  return { log, lines, entries: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

function context(log: HandlerContext['log'] = silent): HandlerContext {
  return { db, config, log, email: new FakeEmailSender(), refund: provider };
}

const deps = (boss: PgBoss = producer) => ({ db, boss });

// ---- the rows ----------------------------------------------------------------------------------------

type Story = {
  customer: CustomerRow;
  order: OrderRow;
  product: ProductRow;
  attempt: AttemptRow;
  refund: RefundRow;
  /** The product's stock before the order was made. */
  stockBefore: number;
};

const stockOf = async (id: string): Promise<number> =>
  (
    await db
      .selectFrom('products')
      .select('in_stock')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).in_stock;

// An order whose refund has been requested and not yet carried out, as `requestRefund` leaves it:
// `refund_pending` / `confirmed`, its units still taken from stock, the succeeded attempt, the sent
// confirmation and one `requested` order refund of the total.
async function orderStory(o: { unresolved?: boolean } = {}): Promise<Story> {
  const customer = await makeCustomer(db);
  const product = await makeProduct(db, { inStock: 10 });
  const stockBefore = await stockOf(product.id);
  const order = await makeOrder(db, {
    customer,
    lines: [{ product, quantity: 2 }],
    paymentStatus: 'refund_pending',
  });
  const attempt = await makeAttempt(db, order, { status: 'succeeded' });
  await makeNotification(db, order, { status: 'sent' });
  const refund = await makeRefund(db, order, attempt, { unresolved: o.unresolved });
  baseline = await captureBaseline(db);
  return { customer, order, product, attempt, refund, stockBefore };
}

// A payment that could not be applied and is being refunded (design section 8): the refund names the
// unapplied attempt and touches no order state. `expired` is the late payment (the order was expired
// by `expireOrder`, so its stock is already back); `paid` is the duplicate payment (the order was
// paid by another attempt and holds its units).
async function unappliedStory(
  state: 'expired' | 'paid',
  o: { unresolved?: boolean } = {},
): Promise<Story> {
  const customer = await makeCustomer(db);
  const product = await makeProduct(db, { inStock: 10 });
  const stockBefore = await stockOf(product.id);
  let order: OrderRow;
  if (state === 'paid') {
    order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 2 }],
      paymentStatus: 'paid',
    });
    await makeAttempt(db, order, { status: 'succeeded' });
    await makeNotification(db, order, { status: 'sent' });
  } else {
    order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 2 }],
      expiresInSeconds: -5,
    });
  }
  const attempt = await makeAttempt(db, order, { status: 'succeeded_unapplied' });
  if (state === 'expired') {
    expect(await expireOrder(db, order.id)).toBe('expired');
    order = await orderRow(order.id);
  }
  const refund = await makeRefund(db, order, attempt, {
    kind: 'unapplied_payment',
    unresolved: o.unresolved,
  });
  baseline = await captureBaseline(db);
  return { customer, order, product, attempt, refund, stockBefore };
}

const refundRow = (id: string) =>
  db.selectFrom('refunds').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const orderRow = (id: string) =>
  db.selectFrom('orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const eventsOf = (orderId: string, type?: EventType) => {
  const query = db
    .selectFrom('order_events')
    .select(['type', 'actor', 'data'])
    .where('order_id', '=', orderId);
  return (type === undefined ? query : query.where('type', '=', type)).orderBy('id').execute();
};

const eventTypes = async (orderId: string) => (await eventsOf(orderId)).map((e) => e.type);

// The refund part of the trail (an order that was expired first has its `order_expired` before them).
const refundEventTypes = async (orderId: string) =>
  (await eventTypes(orderId)).filter((type) => type.startsWith('refund_'));

const allEvents = async () => (await db.selectFrom('order_events').selectAll().execute()).length;

const refundJobs = () => jobsOf(db, QUEUES.refund);

// The database clock, as the database's own text with its microseconds, so a bracket around a write
// is compared in SQL and never through a JavaScript `Date` or the host clock.
async function dbNow(): Promise<string> {
  const { rows } = await sql<{ t: string }>`select clock_timestamp()::text as t`.execute(db);
  return rows[0]?.t ?? '';
}

async function isBetween(refundId: string, from: string, to: string): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`
    select unresolved_at >= ${from}::timestamptz and unresolved_at <= ${to}::timestamptz as ok
    from refunds where id = ${refundId}`.execute(db);
  return rows[0]?.ok === true;
}

// Holds the order's row lock in a transaction of its own while `body` runs, and ends it whatever
// happened: an assertion that fails must not leave the lock held, or the next test's reset would wait
// on it and the whole file would hang instead of failing.
async function whileOrderIsLocked(
  orderId: string,
  body: (release: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const holder = await holdTransaction(holderDb, async (trx: Transaction<Database>) => {
    await lockOrder(trx, orderId);
  });
  try {
    await body(() => holder.release('commit'));
  } finally {
    await holder.release('rollback');
  }
}

// A call that a test starts and awaits later: a rejection that arrives while the test is still
// waiting on the lock must not count as unhandled.
function started<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

// Installs a trigger that refuses a write, runs `body`, and removes it whatever happened.
async function whileRefusing(
  table: 'refunds' | 'order_events',
  when: string,
  body: () => Promise<void>,
): Promise<void> {
  await sql`
    create function refuse_write() returns trigger language plpgsql as $$
    begin
      raise exception 'the write was refused';
    end $$`.execute(db);
  await sql`
    create trigger refuse_write before ${sql.raw(when)} on ${sql.table(table)}
    for each row execute function refuse_write()`.execute(db);
  try {
    await body();
  } finally {
    await sql`drop trigger if exists refuse_write on ${sql.table(table)}`.execute(db);
    await sql`drop function if exists refuse_write()`.execute(db);
  }
}

// A producer that cannot queue the refund job: `send` answers null (what pg-boss does when it writes
// no row) or throws. Everything else goes to the real producer.
function failingProducer(mode: 'null' | 'throw'): PgBoss {
  return new Proxy(producer, {
    get(target, prop) {
      if (prop === 'send') {
        return (name: string, data: object, options: SendOptions) => {
          if (name !== QUEUES.refund) return target.send(name, data, options);
          return mode === 'null'
            ? Promise.resolve(null)
            : Promise.reject(new Error('the job producer is unavailable'));
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
}

// ---- markRefundUnresolved ----------------------------------------------------------------------------

describe('markRefundUnresolved (the dead-letter handler’s work)', () => {
  it('flags a requested refund at the database clock and writes one event, touching nothing else', async () => {
    const { refund, order, product } = await orderStory();
    const orderBefore = await orderRow(order.id);
    const refundBefore = await refundRow(refund.id);
    const from = await dbNow();

    const result = await markRefundUnresolved(context(), refund.id);

    const to = await dbNow();
    expect(result).toBe('flagged');
    expect(await isBetween(refund.id, from, to)).toBe(true);
    // Only the flag moved: the refund is still waiting for an answer, with its key and its amount.
    expect(await refundRow(refund.id)).toEqual({
      ...refundBefore,
      unresolved_at: (await refundRow(refund.id)).unresolved_at,
    });
    expect((await refundRow(refund.id)).unresolved_at).not.toBeNull();
    // The order is not reverted to paid: the provider may already have moved the money (C18).
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(orderBefore).toMatchObject({
      payment_status: 'refund_pending',
      order_status: 'confirmed',
    });
    expect(await stockOf(product.id)).toBe(8);
    expect(await eventsOf(order.id)).toEqual([
      {
        type: 'refund_unresolved',
        actor: 'system',
        data: { refundId: refund.id, kind: 'order', reason: 'retries_exhausted' },
      },
    ]);
    expect(await refundJobs()).toEqual([]);
  });

  it.each([['expired' as const], ['paid' as const]])(
    'flags an unapplied-payment refund of a %s order and leaves the order alone',
    async (state) => {
      const { refund, order, product } = await unappliedStory(state);
      const orderBefore = await orderRow(order.id);
      const stockBefore = await stockOf(product.id);

      expect(await markRefundUnresolved(context(), refund.id)).toBe('flagged');

      expect((await refundRow(refund.id)).unresolved_at).not.toBeNull();
      expect((await refundRow(refund.id)).status).toBe('requested');
      expect(await orderRow(order.id)).toEqual(orderBefore);
      expect(await stockOf(product.id)).toBe(stockBefore);
      expect(await eventsOf(order.id, 'refund_unresolved')).toEqual([
        {
          type: 'refund_unresolved',
          actor: 'system',
          data: { refundId: refund.id, kind: 'unapplied_payment', reason: 'retries_exhausted' },
        },
      ]);
    },
  );

  it('reads the clock after it has the lock, not when its transaction began', async () => {
    const { refund, order } = await orderStory();
    let from = '';

    await whileOrderIsLocked(order.id, async (release) => {
      const marking = started(markRefundUnresolved(context(), refund.id));
      await waitForLockWait(db, { minWaiters: 1 });
      // The transaction of the call began before this reading; the flag must come after it.
      from = await dbNow();
      await release();
      expect(await marking).toBe('flagged');
    });

    expect(await isBetween(refund.id, from, await dbNow())).toBe(true);
  });

  it('answers unchanged the second time, with no second event and the flag where it was', async () => {
    const { refund, order } = await orderStory();
    expect(await markRefundUnresolved(context(), refund.id)).toBe('flagged');
    const flagged = await refundRow(refund.id);

    expect(await markRefundUnresolved(context(), refund.id)).toBe('unchanged');

    expect(await refundRow(refund.id)).toEqual(flagged);
    expect(await eventsOf(order.id)).toHaveLength(1);
  });

  it('answers unchanged for a refund that was flagged by someone else', async () => {
    const { refund, order } = await orderStory({ unresolved: true });
    const before = await refundRow(refund.id);

    expect(await markRefundUnresolved(context(), refund.id)).toBe('unchanged');

    expect(await refundRow(refund.id)).toEqual(before);
    expect(await eventsOf(order.id)).toEqual([]);
  });

  it('answers unchanged for a refund that succeeded in the meantime, and writes nothing', async () => {
    const { refund, order } = await orderStory();
    expect(await processRefund(context(), refund.id)).toBe('succeeded');
    const settled = await refundRow(refund.id);
    const orderBefore = await orderRow(order.id);
    const events = await eventTypes(order.id);

    expect(await markRefundUnresolved(context(), refund.id)).toBe('unchanged');

    expect(await refundRow(refund.id)).toEqual(settled);
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await eventTypes(order.id)).toEqual(events);
  });

  it('answers unchanged for a refund that was declined, and writes nothing', async () => {
    const { refund, order } = await orderStory();
    provider.script({ kind: 'declined', reason: 'card_closed' });
    expect(await processRefund(context(), refund.id)).toBe('declined');
    const settled = await refundRow(refund.id);
    const events = await eventTypes(order.id);

    expect(await markRefundUnresolved(context(), refund.id)).toBe('unchanged');

    expect(await refundRow(refund.id)).toEqual(settled);
    expect(await eventTypes(order.id)).toEqual(events);
  });

  it('answers unchanged for a declined unapplied-payment refund, which is already flagged', async () => {
    const { refund, order } = await unappliedStory('expired');
    provider.script({ kind: 'declined', reason: 'card_closed' });
    expect(await processRefund(context(), refund.id)).toBe('unresolved');
    const settled = await refundRow(refund.id);
    expect(settled).toMatchObject({ status: 'failed' });
    expect(settled.unresolved_at).not.toBeNull();

    expect(await markRefundUnresolved(context(), refund.id)).toBe('unchanged');

    expect(await refundRow(refund.id)).toEqual(settled);
    expect(await eventsOf(order.id, 'refund_unresolved')).toHaveLength(1);
  });

  it('answers unchanged for an id that is no refund, and writes nothing anywhere', async () => {
    await orderStory();
    const events = await allEvents();

    expect(await markRefundUnresolved(context(), randomUUID())).toBe('unchanged');

    expect(await allEvents()).toBe(events);
  });

  it('judges the refund after the lock: a success that was queued first wins, and nothing is flagged', async () => {
    const { refund, order, product, stockBefore } = await orderStory();

    await whileOrderIsLocked(order.id, async (release) => {
      // The apply of the success queues first, then the dead-letter delivery, which has read the
      // refund as `requested` before it waited.
      const applying = started(processRefund(context(), refund.id));
      await waitForLockWait(db, { minWaiters: 1 });
      const marking = started(markRefundUnresolved(context(), refund.id));
      await waitForLockWait(db, { minWaiters: 2 });
      await release();
      expect(await applying).toBe('succeeded');
      expect(await marking).toBe('unchanged');
    });

    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect(await eventTypes(order.id)).toEqual(['refund_succeeded']);
    expect(await stockOf(product.id)).toBe(stockBefore);
  });

  it('lets a late success that queued after the flag apply, and clears the flag', async () => {
    const { refund, order, product, stockBefore } = await orderStory();

    await whileOrderIsLocked(order.id, async (release) => {
      const marking = started(markRefundUnresolved(context(), refund.id));
      await waitForLockWait(db, { minWaiters: 1 });
      const applying = started(processRefund(context(), refund.id));
      await waitForLockWait(db, { minWaiters: 2 });
      await release();
      expect(await marking).toBe('flagged');
      expect(await applying).toBe('succeeded');
    });

    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect((await orderRow(order.id)).payment_status).toBe('refunded');
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(await eventTypes(order.id)).toEqual(['refund_unresolved', 'refund_succeeded']);
  });

  it('writes the flag and the event together: a refused event leaves no flag', async () => {
    const { refund, order } = await orderStory();
    const before = await refundRow(refund.id);

    await whileRefusing('order_events', 'insert', async () => {
      await expect(markRefundUnresolved(context(), refund.id)).rejects.toThrow(/refused/);
    });

    expect(await refundRow(refund.id)).toEqual(before);
    expect(await eventsOf(order.id)).toEqual([]);
  });

  it('keeps no transaction open once it has answered', async () => {
    const { refund } = await orderStory();
    await markRefundUnresolved(context(), refund.id);
    await markRefundUnresolved(context(), refund.id);
    await markRefundUnresolved(context(), randomUUID());

    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and state like 'idle in transaction%'`.execute(db);
    expect(rows[0]?.n).toBe(0);
  });
});

// ---- the late answer after the flag (design section 7: the refund stays `requested`) -------------------

describe('a late answer after the refund was flagged', () => {
  it('applies a success to an order refund: refunded once, units back once, flag cleared', async () => {
    const { refund, order, product, stockBefore } = await orderStory();
    expect(await markRefundUnresolved(context(), refund.id)).toBe('flagged');

    // Between the flag and the late answer the order is still waiting, never `paid`.
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: 'refund_pending',
      order_status: 'confirmed',
    });
    expect((await refundRow(refund.id)).status).toBe('requested');
    expect(await stockOf(product.id)).toBe(stockBefore - 2);

    expect(await processRefund(context(), refund.id)).toBe('succeeded');

    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: 'refunded',
      order_status: 'refunded',
    });
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(await eventTypes(order.id)).toEqual(['refund_unresolved', 'refund_succeeded']);
  });

  it('applies a success to an unapplied-payment refund and leaves the order and its stock alone', async () => {
    const { refund, order, product } = await unappliedStory('expired');
    expect(await markRefundUnresolved(context(), refund.id)).toBe('flagged');
    const orderBefore = await orderRow(order.id);
    const stockBefore = await stockOf(product.id);

    expect(await processRefund(context(), refund.id)).toBe('succeeded');

    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await stockOf(product.id)).toBe(stockBefore);
  });
});

// ---- refundDlqEntry ----------------------------------------------------------------------------------

const dlqJob = (data: unknown, id = 'job-1'): Job => ({ id, name: QUEUES.refundDlq, data }) as Job;

describe('refundDlqEntry', () => {
  it('is registered once, on the refund dead-letter queue, with the shipped registry', () => {
    expect(HANDLER_ENTRIES.filter((entry) => entry.queue === QUEUES.refundDlq)).toEqual([
      refundDlqEntry,
    ]);
    expect(HANDLER_ENTRIES.filter((entry) => entry.queue === QUEUES.refund)).toEqual([refundEntry]);
    expect(refundDlqEntry.work).toBeUndefined();
  });

  it('flags the refund named by the job, and logs the id and the outcome', async () => {
    const { refund, order } = await orderStory();
    const { log, entries } = captureLog();

    await refundDlqEntry.handle([dlqJob({ refundId: refund.id })], context(log));

    expect((await refundRow(refund.id)).unresolved_at).not.toBeNull();
    expect(await eventsOf(order.id, 'refund_unresolved')).toHaveLength(1);
    const handled = entries().filter((entry) => entry.refundId === refund.id);
    expect(handled.map((entry) => entry.outcome)).toEqual(['flagged']);
  });

  it('handles the same delivery twice with one flag and one event (at-least-once)', async () => {
    const { refund, order } = await orderStory();
    const { log, entries } = captureLog();

    await refundDlqEntry.handle([dlqJob({ refundId: refund.id })], context(log));
    await refundDlqEntry.handle([dlqJob({ refundId: refund.id }, 'job-2')], context(log));

    expect(await eventsOf(order.id, 'refund_unresolved')).toHaveLength(1);
    expect(entries().map((entry) => entry.outcome)).toEqual(['flagged', 'unchanged']);
  });

  it('handles every job of a batch', async () => {
    const a = await orderStory();
    const b = await unappliedStory('expired');
    // The second story replaced the baseline; both orders are consistent with the final one.

    await refundDlqEntry.handle(
      [dlqJob({ refundId: a.refund.id }, 'job-a'), dlqJob({ refundId: b.refund.id }, 'job-b')],
      context(),
    );

    expect((await refundRow(a.refund.id)).unresolved_at).not.toBeNull();
    expect((await refundRow(b.refund.id)).unresolved_at).not.toBeNull();
  });

  it('completes a job with no valid refund id, logging the job id and nothing of the data', async () => {
    const { refund } = await orderStory();
    const { log, entries, lines } = captureLog();
    const bad = [
      dlqJob({}, 'job-a'),
      dlqJob({ refundId: 'nope-not-an-id' }, 'job-b'),
      dlqJob({ refundId: 42 }, 'job-c'),
      dlqJob(null, 'job-d'),
    ];

    await expect(refundDlqEntry.handle(bad, context(log))).resolves.toBeUndefined();

    const errors = entries().filter((entry) => entry.level === 50);
    expect(errors.map((entry) => entry.jobId)).toEqual(['job-a', 'job-b', 'job-c', 'job-d']);
    expect(lines.join('\n')).not.toContain('nope-not-an-id');
    expect((await refundRow(refund.id)).unresolved_at).toBeNull();
    expect(await allEvents()).toBe(0);
  });

  it('rethrows a failed write, so the library retries on the dead-letter queue’s budget', async () => {
    const { refund } = await orderStory();

    await whileRefusing('order_events', 'insert', async () => {
      await expect(
        refundDlqEntry.handle([dlqJob({ refundId: refund.id })], context()),
      ).rejects.toThrow(/refused/);
    });

    expect((await refundRow(refund.id)).unresolved_at).toBeNull();
    // Delivered again once the fault is gone, it flags the refund.
    await refundDlqEntry.handle([dlqJob({ refundId: refund.id })], context());
    expect((await refundRow(refund.id)).unresolved_at).not.toBeNull();
  });
});

// ---- redriveRefund -----------------------------------------------------------------------------------

describe('redriveRefund: a flagged order refund', () => {
  it('clears the flag, writes one event and queues one job for the same refund', async () => {
    const { refund, order } = await orderStory({ unresolved: true });
    const before = await refundRow(refund.id);
    const orderBefore = await orderRow(order.id);
    expect(before.unresolved_at).not.toBeNull();

    expect(await redriveRefund(deps(), refund.id)).toBe('redriven');

    // Everything but the flag is as it was: the key, the amount, the attempt, the creation time.
    expect(await refundRow(refund.id)).toEqual({
      ...before,
      status: 'requested',
      unresolved_at: null,
      failure_reason: null,
      completed_at: null,
    });
    // The order is not touched: it was `refund_pending` and stays so until the worker answers.
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await eventsOf(order.id)).toEqual([
      {
        type: 'refund_redriven',
        actor: 'system',
        data: { refundId: refund.id, kind: 'order' },
      },
    ]);
    const jobs = await refundJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toEqual({ refundId: refund.id });
  });

  it('is finished by the worker with the same provider key, once: the whole recovery of I15', async () => {
    const { refund, order, product, stockBefore } = await orderStory();
    // The first answers never came: the library gave up, the handler flagged the refund.
    provider.script('unavailable', 'unavailable');
    await expect(processRefund(context(), refund.id)).rejects.toThrow();
    await expect(processRefund(context(), refund.id)).rejects.toThrow();
    expect(await markRefundUnresolved(context(), refund.id)).toBe('flagged');
    expect((await orderRow(order.id)).payment_status).toBe('refund_pending');

    // The provider has recovered; a person re-drives the refund.
    expect(await redriveRefund(deps(), refund.id)).toBe('redriven');
    expect(await processRefund(context(), refund.id)).toBe('succeeded');

    expect(provider.calls.map((call) => call.idempotencyKey)).toEqual([
      refund.id,
      refund.id,
      refund.id,
    ]);
    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: 'refunded',
      order_status: 'refunded',
    });
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(await eventTypes(order.id)).toEqual([
      'refund_unresolved',
      'refund_redriven',
      'refund_succeeded',
    ]);

    // Done is done: a second re-drive finds nothing to do, and a second job is skipped.
    expect(await redriveRefund(deps(), refund.id)).toBe('not_redrivable');
    expect(await processRefund(context(), refund.id)).toBe('skipped');
    expect(provider.calls).toHaveLength(3);
    expect(await stockOf(product.id)).toBe(stockBefore);
  });
});

describe('redriveRefund: a flagged unapplied-payment refund', () => {
  it('puts a requested one back in the queue without touching the order', async () => {
    const { refund, order } = await unappliedStory('expired', { unresolved: true });
    const orderBefore = await orderRow(order.id);

    expect(await redriveRefund(deps(), refund.id)).toBe('redriven');

    expect(await refundRow(refund.id)).toMatchObject({ status: 'requested', unresolved_at: null });
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await eventsOf(order.id, 'refund_redriven')).toEqual([
      {
        type: 'refund_redriven',
        actor: 'system',
        data: { refundId: refund.id, kind: 'unapplied_payment' },
      },
    ]);
    expect((await refundJobs()).map((job) => job.data)).toEqual([{ refundId: refund.id }]);
  });

  it('makes a declined one requested again, clearing the failure, and the worker then completes it', async () => {
    const { refund, order, product } = await unappliedStory('expired');
    provider.script({ kind: 'declined', reason: 'card_closed' });
    expect(await processRefund(context(), refund.id)).toBe('unresolved');
    const declined = await refundRow(refund.id);
    expect(declined).toMatchObject({
      status: 'failed',
      failure_reason: 'card_closed',
    });
    expect(declined.unresolved_at).not.toBeNull();
    expect(declined.completed_at).not.toBeNull();
    const orderBefore = await orderRow(order.id);
    const stockBefore = await stockOf(product.id);

    expect(await redriveRefund(deps(), refund.id)).toBe('redriven');

    expect(await refundRow(refund.id)).toEqual({
      ...declined,
      status: 'requested',
      unresolved_at: null,
      failure_reason: null,
      completed_at: null,
    });
    expect((await refundJobs()).map((job) => job.data)).toEqual([{ refundId: refund.id }]);

    // The same refund, the same key: the provider now answers and the refund completes once.
    expect(await processRefund(context(), refund.id)).toBe('succeeded');
    expect(provider.calls.map((call) => call.idempotencyKey)).toEqual([refund.id, refund.id]);
    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await stockOf(product.id)).toBe(stockBefore);
    expect(await refundEventTypes(order.id)).toEqual([
      'refund_unresolved',
      'refund_redriven',
      'refund_succeeded',
    ]);
  });
});

describe('redriveRefund: a refund that cannot be re-driven', () => {
  async function expectUntouched(refundId: string, orderId: string, run: () => Promise<void>) {
    const refundBefore = await refundRow(refundId);
    const orderBefore = await orderRow(orderId);
    const events = await allEvents();
    const jobs = await refundJobs();

    await run();

    expect(await refundRow(refundId)).toEqual(refundBefore);
    expect(await orderRow(orderId)).toEqual(orderBefore);
    expect(await allEvents()).toBe(events);
    expect(await refundJobs()).toEqual(jobs);
  }

  it('refuses an order refund that is requested and not flagged (the worker has it)', async () => {
    const { refund, order } = await orderStory();
    await expectUntouched(refund.id, order.id, async () => {
      expect(await redriveRefund(deps(), refund.id)).toBe('not_redrivable');
    });
  });

  it('refuses an unapplied-payment refund that is requested and not flagged', async () => {
    const { refund, order } = await unappliedStory('paid');
    await expectUntouched(refund.id, order.id, async () => {
      expect(await redriveRefund(deps(), refund.id)).toBe('not_redrivable');
    });
  });

  it('refuses a succeeded order refund', async () => {
    const { refund, order } = await orderStory({ unresolved: true });
    expect(await processRefund(context(), refund.id)).toBe('succeeded');
    await expectUntouched(refund.id, order.id, async () => {
      expect(await redriveRefund(deps(), refund.id)).toBe('not_redrivable');
    });
  });

  it('refuses a succeeded unapplied-payment refund', async () => {
    const { refund, order } = await unappliedStory('expired', { unresolved: true });
    expect(await processRefund(context(), refund.id)).toBe('succeeded');
    await expectUntouched(refund.id, order.id, async () => {
      expect(await redriveRefund(deps(), refund.id)).toBe('not_redrivable');
    });
  });

  it('refuses an order refund that the provider declined: that is an answer, not a fault', async () => {
    const { refund, order } = await orderStory({ unresolved: true });
    provider.script({ kind: 'declined', reason: 'card_closed' });
    expect(await processRefund(context(), refund.id)).toBe('declined');
    expect(await refundRow(refund.id)).toMatchObject({ status: 'failed', unresolved_at: null });
    await expectUntouched(refund.id, order.id, async () => {
      expect(await redriveRefund(deps(), refund.id)).toBe('not_redrivable');
    });
  });

  it('refuses a failed unapplied-payment refund that carries no flag', async () => {
    const { refund, order } = await unappliedStory('expired');
    // Not reachable through the worker, which always flags a declined unapplied refund; the guard
    // still decides on the flag, not on the status alone.
    await sql`
      update refunds set status = 'failed', failure_reason = 'card_closed', completed_at = now()
      where id = ${refund.id}`.execute(db);

    await expectUntouched(refund.id, order.id, async () => {
      expect(await redriveRefund(deps(), refund.id)).toBe('not_redrivable');
    });
  });

  it('answers unknown for an id that is no refund, and writes nothing', async () => {
    await orderStory({ unresolved: true });
    const events = await allEvents();

    expect(await redriveRefund(deps(), randomUUID())).toBe('unknown');

    expect(await allEvents()).toBe(events);
    expect(await refundJobs()).toEqual([]);
  });
});

describe('redriveRefund: races and failures', () => {
  it('gives one redriven and one not_redrivable to two re-drives at once, with one job and one event', async () => {
    const { refund, order } = await orderStory({ unresolved: true });

    let results: string[] = [];
    await whileOrderIsLocked(order.id, async (release) => {
      const first = started(redriveRefund(deps(), refund.id));
      const second = started(redriveRefund(deps(), refund.id));
      await waitForLockWait(db, { minWaiters: 2 });
      await release();
      results = await Promise.all([first, second]);
    });

    expect([...results].sort()).toEqual(['not_redrivable', 'redriven']);
    expect(await refundJobs()).toHaveLength(1);
    expect(await eventsOf(order.id, 'refund_redriven')).toHaveLength(1);
  });

  it('judges the refund after the lock: a success that queued first wins, and the re-drive finds nothing', async () => {
    const { refund, order, product, stockBefore } = await orderStory({ unresolved: true });

    await whileOrderIsLocked(order.id, async (release) => {
      const applying = started(processRefund(context(), refund.id));
      await waitForLockWait(db, { minWaiters: 1 });
      const redriving = started(redriveRefund(deps(), refund.id));
      await waitForLockWait(db, { minWaiters: 2 });
      await release();
      expect(await applying).toBe('succeeded');
      expect(await redriving).toBe('not_redrivable');
    });

    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect(await refundJobs()).toEqual([]);
    expect(await eventTypes(order.id)).toEqual(['refund_succeeded']);
    expect(await stockOf(product.id)).toBe(stockBefore);
  });

  it.each([['null' as const], ['throw' as const]])(
    'rolls the whole re-drive back when the producer %s: the flag stays, no event, no job',
    async (mode) => {
      const { refund, order } = await orderStory({ unresolved: true });
      const before = await refundRow(refund.id);

      await expect(redriveRefund(deps(failingProducer(mode)), refund.id)).rejects.toThrow();

      expect(await refundRow(refund.id)).toEqual(before);
      expect(await eventsOf(order.id)).toEqual([]);
      expect(await refundJobs()).toEqual([]);
      // And it can be done once the producer works again.
      expect(await redriveRefund(deps(), refund.id)).toBe('redriven');
      expect(await refundJobs()).toHaveLength(1);
    },
  );

  it('rolls the flag back with it when the event is refused, and queues no job', async () => {
    const { refund, order } = await orderStory({ unresolved: true });
    const before = await refundRow(refund.id);

    await whileRefusing('order_events', 'insert', async () => {
      await expect(redriveRefund(deps(), refund.id)).rejects.toThrow(/refused/);
    });

    expect(await refundRow(refund.id)).toEqual(before);
    expect(await eventsOf(order.id)).toEqual([]);
    expect(await refundJobs()).toEqual([]);
  });

  it('keeps no job when the commit itself fails: the job and the reset stand or fall together', async () => {
    const { refund, order } = await orderStory({ unresolved: true });
    const before = await refundRow(refund.id);
    // A constraint trigger that refuses at commit: every statement of the re-drive succeeds, and the
    // transaction still fails at the end. A job written outside that transaction (through the pool,
    // say) would already be committed and would stay behind, for a worker to find the refund still
    // flagged and skip it, and the re-drive would be lost.
    await sql`
      create function refuse_redrive() returns trigger language plpgsql as $$
      begin
        raise exception 'redrive refused at commit';
      end $$`.execute(db);
    await sql`
      create constraint trigger refuse_redrive_at_commit
      after update on refunds
      deferrable initially deferred
      for each row execute function refuse_redrive()`.execute(db);
    try {
      await expect(redriveRefund(deps(), refund.id)).rejects.toThrow(/redrive refused at commit/);
      expect(await refundRow(refund.id)).toEqual(before);
      expect(await eventsOf(order.id)).toEqual([]);
      expect(await refundJobs()).toEqual([]);
    } finally {
      await sql`drop trigger if exists refuse_redrive_at_commit on refunds`.execute(db);
      await sql`drop function if exists refuse_redrive()`.execute(db);
    }

    // Nothing of the failed try is left: the same call, run again, goes through.
    expect(await redriveRefund(deps(), refund.id)).toBe('redriven');
    expect(await refundJobs()).toHaveLength(1);
  });

  it('keeps no transaction open once it has answered', async () => {
    const { refund } = await orderStory({ unresolved: true });
    await redriveRefund(deps(), refund.id);
    await redriveRefund(deps(), refund.id);
    await redriveRefund(deps(), randomUUID());

    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and state like 'idle in transaction%'`.execute(db);
    expect(rows[0]?.n).toBe(0);
  });
});

// ---- the command --------------------------------------------------------------------------------------

const SCRIPT = path.resolve(import.meta.dirname, '../../src/scripts/redriveRefund.ts');
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

type Ran = { code: number; stdout: string; stderr: string; output: string };

// Runs a command to its end in a child process that sees only the variables passed here and PATH
// (and HOME, which npm wants). A process that does not end within a minute is killed and fails the
// test with what it printed, so a command that hangs fails and does not stall the file.
function run(
  command: string,
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        env: { PATH: process.env.PATH ?? '', ...env },
        ...(cwd === undefined ? {} : { cwd }),
        timeout: 60_000,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        const output = `${stdout}${stderr}`;
        if (error === null) return resolve({ code: 0, stdout, stderr, output });
        if (typeof error.code === 'number' && !error.killed) {
          return resolve({ code: error.code, stdout, stderr, output });
        }
        reject(new Error(`${command} did not exit on its own (${String(error.code)}):\n${output}`));
      },
    );
  });
}

const scriptEnv = (databaseUrl = inject('databaseUrl')): Record<string, string> => ({
  DATABASE_URL: databaseUrl,
  PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
  LOG_LEVEL: 'silent',
});

const runScript = (args: string[], env = scriptEnv()) =>
  run(process.execPath, [SCRIPT, ...args], env);

describe('refund:redrive, the command', () => {
  it('prints redriven and exits 0 for a flagged refund, which is then queued with one job', async () => {
    const { customer, refund, order } = await orderStory({ unresolved: true });

    const ran = await runScript([refund.id]);

    expect(ran.code).toBe(0);
    expect(ran.stdout).toBe(`redriven ${refund.id}\n`);
    expect(ran.stderr).toBe('');
    expect(ran.output).not.toContain(customer.email);
    expect(await refundRow(refund.id)).toMatchObject({ status: 'requested', unresolved_at: null });
    expect((await refundJobs()).map((job) => job.data)).toEqual([{ refundId: refund.id }]);
    expect(await eventTypes(order.id)).toEqual(['refund_redriven']);
  });

  it('exits 1 and says not_redrivable for a refund that is not flagged, and changes nothing', async () => {
    const { customer, refund, order } = await orderStory();
    const before = await refundRow(refund.id);

    const ran = await runScript([refund.id]);

    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe('');
    expect(ran.stderr).toMatch(new RegExp(`^not_redrivable ${refund.id}\\b.*\\n$`));
    expect(ran.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(ran.output).not.toContain(customer.email);
    expect(await refundRow(refund.id)).toEqual(before);
    expect(await eventsOf(order.id)).toEqual([]);
    expect(await refundJobs()).toEqual([]);
  });

  it('exits 1 and says unknown for a well-formed id that is no refund', async () => {
    await orderStory({ unresolved: true });
    const unknown = randomUUID();

    const ran = await runScript([unknown]);

    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe('');
    expect(ran.stderr).toMatch(new RegExp(`^unknown ${unknown}\\b.*\\n$`));
    expect(await refundJobs()).toEqual([]);
  });

  it.each([
    ['an argument that is not a UUID', ['abc']],
    ['a UUID with a character too many', [`${randomUUID()}0`]],
    ['no argument', []],
    ['two arguments', [randomUUID(), randomUUID()]],
  ] as const)(
    'exits 2 with the usage for %s, before it needs the database',
    async (_name, args) => {
      // The database is unreachable on purpose: a bad invocation must be refused without it.
      const port = await freePort();
      const ran = await runScript([...args], scriptEnv(`postgres://u:p@127.0.0.1:${port}/none`));

      expect(ran.code).toBe(2);
      expect(ran.stdout).toBe('');
      expect(ran.stderr).toMatch(/^usage: npm run refund:redrive -- <refundId>/);
      expect(ran.stderr.trimEnd().split('\n')).toHaveLength(1);
    },
  );

  it('exits 1 and says it failed, without the password, when the database cannot be reached', async () => {
    const port = await freePort();

    const ran = await runScript(
      [randomUUID()],
      scriptEnv(`postgres://orders:hunter2-password@127.0.0.1:${port}/none`),
    );

    expect(ran.code).toBe(1);
    expect(ran.stderr).toMatch(/^redrive failed: /);
    expect(ran.output).not.toContain('hunter2-password');
  });

  it('reports a login the server refuses by its class and code, never by its message', async () => {
    const url = new URL(inject('databaseUrl'));
    url.username = 'nobody-user';
    url.password = 'wrong-password-xyz';

    const ran = await runScript([randomUUID()], scriptEnv(url.toString()));

    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe('');
    expect(ran.stderr).toMatch(/^redrive failed: \w+ \(28(P01|000)\)\n$/);
    expect(ran.output).not.toContain('nobody-user');
    expect(ran.output).not.toContain('wrong-password-xyz');
  });

  it('is reached by npm run from the repository root, with the id after --', async () => {
    const { customer, refund } = await orderStory({ unresolved: true });

    const ran = await run(
      'npm',
      ['run', 'refund:redrive', '--', refund.id],
      { ...scriptEnv(), HOME: process.env.HOME ?? '' },
      REPO_ROOT,
    );

    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain(`redriven ${refund.id}`);
    expect(ran.output).not.toContain(customer.email);
    expect((await refundRow(refund.id)).unresolved_at).toBeNull();
    expect(await refundJobs()).toHaveLength(1);
  });

  it('hands an argument that looks like an npm flag to the script, which refuses it', async () => {
    // Without the `--` in the root script, npm would take `--version` for its own flag.
    const ran = await run(
      'npm',
      ['run', 'refund:redrive', '--', '--version'],
      { ...scriptEnv(), HOME: process.env.HOME ?? '' },
      REPO_ROOT,
    );

    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain('usage: npm run refund:redrive -- <refundId>');
  });
});
