import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES, type EventType } from '@orders/shared';
import { sql, type Transaction } from 'kysely';
import type { Job } from 'pg-boss';
import pino from 'pino';
import { afterAll, afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { CustomerRow, Database, OrderRow, ProductRow, RefundRow } from '../../src/db/types.ts';
import { refundEntry } from '../../src/jobs/handlers/refund.ts';
import { HANDLER_ENTRIES, type HandlerContext } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { loadOrderDetail } from '../../src/modules/orders/detail.ts';
import { expireOrder } from '../../src/modules/orders/expire.ts';
import { lockOrder } from '../../src/modules/orders/lock.ts';
import { ProviderUnavailable, type RefundProvider } from '../../src/modules/payments/ports.ts';
import { processRefund } from '../../src/modules/refunds/process.ts';
import { requestRefund } from '../../src/modules/refunds/refunds.service.ts';
import { clearJobs, closeTestBoss, jobsOf, testBoss } from '../support/boss.ts';
import { closeTestDb, resetDb, testDb } from '../support/db.ts';
import { testConfig } from '../support/env.ts';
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
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import { holdTransaction } from '../support/webhook.ts';

// I15 and I24 at function level (design section 8, "Refund", and section 7, the four refund rows):
// `processRefund` is called directly, with a scripted provider, so each case is one call and one
// answer. What the real queue adds (retries on the library's budget, the dead-letter handler, the
// redrive command) is proven in the files of 9.4 and 9.5.
//
// Every race holds the order lock in a transaction of the test's own and waits on `pg_stat_activity`
// until the contenders are queued behind it, never on a timer, and ends the holder in a `finally`.

const db = testDb();
const holderDb = createDb(inject('databaseUrl'), { max: 2 });
const config = testConfig(inject('databaseUrl'), {});
const provider = new ScriptedRefundProvider();

let baseline: Baseline | undefined;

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

const silent = pino({ level: 'silent' });
function context(
  o: {
    log?: HandlerContext['log'];
    refund?: RefundProvider;
    config?: HandlerContext['config'];
  } = {},
): HandlerContext {
  return {
    db,
    config: o.config ?? config,
    log: o.log ?? silent,
    email: new FakeEmailSender(),
    refund: o.refund ?? provider,
  };
}

// ---- the rows ----------------------------------------------------------------------------------------

type Line = { product: ProductRow; quantity: number };

type Story = {
  customer: CustomerRow;
  order: OrderRow;
  attempt: AttemptRow;
  refund: RefundRow;
  /** Each product's stock before the order was made, by product id. */
  before: Map<string, number>;
};

const stockOf = async (id: string): Promise<number> =>
  (
    await db
      .selectFrom('products')
      .select('in_stock')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).in_stock;

async function stocks(ids: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  for (const id of ids) map.set(id, await stockOf(id));
  return map;
}

// An order whose refund has been requested and not yet carried out, as `requestRefund` leaves it:
// `refund_pending` / `confirmed`, its units still taken from stock, the succeeded attempt, the sent
// confirmation, one `requested` refund of the order's total. The invariant baseline is taken once
// the rows exist (see invariants.ts).
async function refundStory(
  o: { lines?: Line[]; unresolved?: boolean; customer?: CustomerRow } = {},
): Promise<Story> {
  const customer = o.customer ?? (await makeCustomer(db));
  const lines = o.lines ?? [{ product: await makeProduct(db, { inStock: 10 }), quantity: 2 }];
  const before = await stocks(lines.map((line) => line.product.id));
  const order = await makeOrder(db, { customer, lines, paymentStatus: 'refund_pending' });
  const attempt = await makeAttempt(db, order, { status: 'succeeded' });
  await makeNotification(db, order, { status: 'sent' });
  const refund = await makeRefund(db, order, attempt, { unresolved: o.unresolved });
  baseline = await captureBaseline(db);
  return { customer, order, attempt, refund, before };
}

// A payment that could not be applied and is being refunded (design section 8, "Payments that could
// not be applied"): the refund names the unapplied attempt and touches no order state. `expired` is
// the late payment (the order was expired by `expireOrder`, so its stock is already back); `paid` is
// the duplicate payment (the order was paid by another attempt and holds its units).
async function unappliedStory(
  state: 'expired' | 'paid',
  o: { unresolved?: boolean; amountMinor?: number } = {},
): Promise<Story & { unapplied: AttemptRow }> {
  const customer = await makeCustomer(db);
  const product = await makeProduct(db, { inStock: 10 });
  const before = await stocks([product.id]);
  let order: OrderRow;
  let paidAttempt: AttemptRow | undefined;
  if (state === 'paid') {
    order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 2 }],
      paymentStatus: 'paid',
    });
    paidAttempt = await makeAttempt(db, order, { status: 'succeeded' });
    await makeNotification(db, order, { status: 'sent' });
  } else {
    order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 2 }],
      expiresInSeconds: -5,
    });
  }
  const unapplied = await makeAttempt(db, order, {
    status: 'succeeded_unapplied',
    amountMinor: o.amountMinor ?? order.total_minor,
  });
  if (state === 'expired') {
    expect(await expireOrder(db, order.id)).toBe('expired');
    order = await db
      .selectFrom('orders')
      .selectAll()
      .where('id', '=', order.id)
      .executeTakeFirstOrThrow();
  }
  const refund = await makeRefund(db, order, unapplied, {
    kind: 'unapplied_payment',
    amountMinor: o.amountMinor ?? unapplied.amount_minor,
    unresolved: o.unresolved,
  });
  baseline = await captureBaseline(db);
  return { customer, order, attempt: paidAttempt ?? unapplied, unapplied, refund, before };
}

const refundRow = (id: string) =>
  db.selectFrom('refunds').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const orderRow = (id: string) =>
  db.selectFrom('orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const customerRow = (id: string) =>
  db.selectFrom('customers').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const eventsOf = (orderId: string, type?: EventType) => {
  const query = db
    .selectFrom('order_events')
    .select(['type', 'actor', 'data'])
    .where('order_id', '=', orderId);
  return (type === undefined ? query : query.where('type', '=', type)).orderBy('id').execute();
};

const count = async (table: string): Promise<number> => {
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from ${sql.table(table)}`.execute(db);
  return rows[0]?.n ?? 0;
};

const idleInTransaction = async (): Promise<number> => {
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from pg_stat_activity
    where datname = current_database() and pid <> pg_backend_pid()
      and state like 'idle in transaction%'`.execute(db);
  return rows[0]?.n ?? 0;
};

// Installs a trigger that refuses a write, runs `body`, and removes it whatever happened.
async function whileRefusing(
  on: { table: 'refunds' | 'order_events'; when: string },
  body: () => Promise<void>,
): Promise<void> {
  await sql`
    create function refuse_write() returns trigger language plpgsql as $$
    begin
      raise exception 'the write was refused';
    end $$`.execute(db);
  await sql`
    create trigger refuse_write before ${sql.raw(on.when)} on ${sql.table(on.table)}
    for each row execute function refuse_write()`.execute(db);
  try {
    await body();
  } finally {
    await sql`drop trigger if exists refuse_write on ${sql.table(on.table)}`.execute(db);
    await sql`drop function if exists refuse_write()`.execute(db);
  }
}

// A promise that ends with whatever it ends with, or with 'pending' if it has not ended in `ms`:
// a call that should have been cut fails the assertion instead of hanging the file.
const settled = (promise: Promise<unknown>, ms = 3000): Promise<unknown> =>
  Promise.race([
    promise.then(
      (value) => ({ resolved: value }),
      (error: unknown) => error,
    ),
    sleep(ms).then(() => 'pending' as const),
  ]);

// ---- success of an order refund ----------------------------------------------------------------------

describe('processRefund, an order refund that succeeds', () => {
  it('calls the provider once, with the refund id as the key, the attempt reference, the amount and currency', async () => {
    const { refund, attempt, order } = await refundStory();

    await processRefund(context(), refund.id);

    expect(provider.calls).toEqual([
      {
        idempotencyKey: refund.id,
        providerReference: attempt.provider_reference,
        amountMinor: order.total_minor,
        currency: order.currency,
      },
    ]);
  });

  it('settles the refund, the order and the trail, and answers succeeded', async () => {
    const { refund, order } = await refundStory();

    const result = await processRefund(context(), refund.id);

    expect(result).toBe('succeeded');
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'succeeded',
      provider_reference: `scripted_ref_${refund.id}`,
      failure_reason: null,
      unresolved_at: null,
    });
    expect((await refundRow(refund.id)).completed_at).not.toBeNull();
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: 'refunded',
      order_status: 'refunded',
    });
    expect((await orderRow(order.id)).refunded_at).not.toBeNull();
    // The paid time is history and stays.
    expect((await orderRow(order.id)).paid_at).toEqual(order.paid_at);

    const events = await eventsOf(order.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: 'refund_succeeded',
      actor: 'provider',
      data: {
        refundId: refund.id,
        kind: 'order',
        amountMinor: order.total_minor,
        currency: order.currency,
      },
    });
  });

  it('stamps the refund and the order with the same instant', async () => {
    const { refund, order } = await refundStory();
    await processRefund(context(), refund.id);
    const { rows } = await sql<{ same: boolean }>`
      select o.refunded_at = r.completed_at as same
      from orders o join refunds r on r.order_id = o.id
      where o.id = ${order.id}`.execute(db);
    expect(rows[0]?.same).toBe(true);
  });

  it('puts each line of a two-product order back, exactly', async () => {
    const a = await makeProduct(db, { inStock: 10 });
    const b = await makeProduct(db, { inStock: 7 });
    const { refund, before } = await refundStory({
      lines: [
        { product: a, quantity: 3 },
        { product: b, quantity: 5 },
      ],
    });
    expect(await stockOf(a.id)).toBe(7);
    expect(await stockOf(b.id)).toBe(2);

    await processRefund(context(), refund.id);

    expect(await stocks([a.id, b.id])).toEqual(before);
    expect(await stockOf(a.id)).toBe(10);
    expect(await stockOf(b.id)).toBe(7);
  });

  it('brings a backorder product from below zero back up, adding and never assigning', async () => {
    const backorder = await makeProduct(db, { inStock: 1, allowBackorder: true });
    const { refund } = await refundStory({ lines: [{ product: backorder, quantity: 4 }] });
    expect(await stockOf(backorder.id)).toBe(-3);

    await processRefund(context(), refund.id);

    expect(await stockOf(backorder.id)).toBe(1);
  });

  it('adds to the stock as it is now when another sale has moved it since', async () => {
    const product = await makeProduct(db, { inStock: 10 });
    const { refund } = await refundStory({ lines: [{ product, quantity: 2 }] });
    // Another customer buys 5 after this order: 10 - 2 - 5 = 3.
    await db
      .updateTable('products')
      .set({ in_stock: sql<number>`in_stock - 5` })
      .where('id', '=', product.id)
      .execute();
    expect(await stockOf(product.id)).toBe(3);
    // The sale that took the 5 is part of the baseline of this test.
    baseline = await captureBaseline(db);

    await processRefund(context(), refund.id);

    expect(await stockOf(product.id)).toBe(5);
  });

  it('leaves the customer counters, the confirmation and the queues alone (C9, C11)', async () => {
    const { refund, order, customer } = await refundStory();
    const counters = await customerRow(customer.id);
    const notifications = await count('email_notifications');
    const attempts = await count('payment_attempts');

    await processRefund(context(), refund.id);

    expect(await customerRow(customer.id)).toEqual(counters);
    expect(await count('email_notifications')).toBe(notifications);
    expect(await count('payment_attempts')).toBe(attempts);
    expect(await count('pgboss.job')).toBe(0);
    expect((await eventsOf(order.id)).map((event) => event.type)).toEqual(['refund_succeeded']);
  });

  it('shows no further action on the order afterwards', async () => {
    const { refund, order } = await refundStory();
    await processRefund(context(), refund.id);
    const detail = await loadOrderDetail(db, order.id);
    expect(detail?.paymentStatus).toBe('refunded');
    expect(detail?.availableActions).toEqual([]);
    expect(detail?.refunds.map((r) => r.status)).toEqual(['succeeded']);
  });

  it('applies a late answer for a refund that was flagged unresolved, and clears the flag', async () => {
    const { refund, order } = await refundStory({ unresolved: true });
    expect((await refundRow(refund.id)).unresolved_at).not.toBeNull();

    expect(await processRefund(context(), refund.id)).toBe('succeeded');

    expect(await refundRow(refund.id)).toMatchObject({ status: 'succeeded', unresolved_at: null });
    expect((await orderRow(order.id)).payment_status).toBe('refunded');
  });

  it('writes no address to the log or to the trail', async () => {
    const { refund, order, customer } = await refundStory();
    const { log, lines } = captureLog();
    await processRefund(context({ log }), refund.id);
    expect(lines.join('\n')).not.toContain(customer.email);
    expect(JSON.stringify(await eventsOf(order.id))).not.toContain(customer.email);
  });

  it('refunds an order that was requested through the service, end to end', async () => {
    const customer = await makeCustomer(db);
    const product = await makeProduct(db, { inStock: 10 });
    const order = await makeOrder(db, {
      customer,
      lines: [{ product, quantity: 3 }],
      paymentStatus: 'paid',
    });
    await makeAttempt(db, order, { status: 'succeeded' });
    await makeNotification(db, order, { status: 'sent' });
    baseline = await captureBaseline(db);

    const requested = await requestRefund(
      { db, boss: await testBoss() },
      { orderId: order.id, idempotencyKey: randomUUID() },
    );
    const [job] = await jobsOf(db, QUEUES.refund);
    expect(job?.data).toEqual({ refundId: requested.order.refunds[0]?.id });

    expect(await processRefund(context(), requested.order.refunds[0]?.id ?? '')).toBe('succeeded');
    expect((await orderRow(order.id)).payment_status).toBe('refunded');
    expect(await stockOf(product.id)).toBe(10);
  });
});

// ---- a definite decline ------------------------------------------------------------------------------

describe('processRefund, an order refund that is declined', () => {
  it('fails the refund with the reason and puts the order back to paid, stock untouched', async () => {
    const { refund, order, before } = await refundStory();
    provider.script({ kind: 'declined', reason: 'card_closed' });
    const held = await stocks([...before.keys()]);

    const result = await processRefund(context(), refund.id);

    expect(result).toBe('declined');
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'failed',
      failure_reason: 'card_closed',
      provider_reference: null,
      unresolved_at: null,
    });
    expect((await refundRow(refund.id)).completed_at).not.toBeNull();
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: 'paid',
      order_status: 'confirmed',
      refunded_at: null,
    });
    expect(await stocks([...before.keys()])).toEqual(held);

    const events = await eventsOf(order.id);
    expect(events).toEqual([
      {
        type: 'refund_declined',
        actor: 'provider',
        data: {
          refundId: refund.id,
          kind: 'order',
          amountMinor: order.total_minor,
          currency: order.currency,
          reason: 'card_closed',
        },
      },
    ]);
  });

  it('offers the refund again, and a second request then goes through', async () => {
    const { refund, order } = await refundStory();
    provider.script({ kind: 'declined', reason: 'declined_by_simulator' });
    await processRefund(context(), refund.id);

    const detail = await loadOrderDetail(db, order.id);
    expect(detail?.availableActions).toEqual(['refund']);

    const again = await requestRefund(
      { db, boss: await testBoss() },
      { orderId: order.id, idempotencyKey: randomUUID() },
    );
    expect(again.order.paymentStatus).toBe('refund_pending');
    const rows = await db
      .selectFrom('refunds')
      .select(['id', 'status'])
      .where('order_id', '=', order.id)
      .execute();
    expect(rows.map((row) => row.status).sort()).toEqual(['failed', 'requested']);
  });

  it('clears the flag of a refund that was flagged unresolved before the decline came', async () => {
    const { refund } = await refundStory({ unresolved: true });
    provider.script({ kind: 'declined', reason: 'declined_by_simulator' });
    await processRefund(context(), refund.id);
    expect(await refundRow(refund.id)).toMatchObject({ status: 'failed', unresolved_at: null });
  });
});

// ---- a call with no definite answer ------------------------------------------------------------------

describe('processRefund, a provider that gives no answer', () => {
  it('rethrows ProviderUnavailable and changes nothing', async () => {
    const { refund, order, before } = await refundStory();
    provider.script('unavailable');
    const held = await stocks([...before.keys()]);
    const eventsBefore = await count('order_events');

    await expect(processRefund(context(), refund.id)).rejects.toBeInstanceOf(ProviderUnavailable);

    expect(await refundRow(refund.id)).toMatchObject({
      status: 'requested',
      provider_reference: null,
      completed_at: null,
    });
    expect((await orderRow(order.id)).payment_status).toBe('refund_pending');
    expect(await stocks([...before.keys()])).toEqual(held);
    expect(await count('order_events')).toBe(eventsBefore);
  });

  it('retries with the same key and applies the answer once', async () => {
    const { refund, order, before } = await refundStory();
    provider.script('unavailable', 'unavailable');

    await expect(processRefund(context(), refund.id)).rejects.toBeInstanceOf(ProviderUnavailable);
    await expect(processRefund(context(), refund.id)).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(await processRefund(context(), refund.id)).toBe('succeeded');

    expect(provider.calls).toHaveLength(3);
    expect(new Set(provider.calls.map((call) => call.idempotencyKey))).toEqual(
      new Set([refund.id]),
    );
    expect((await eventsOf(order.id)).map((event) => event.type)).toEqual(['refund_succeeded']);
    expect(await stocks([...before.keys()])).toEqual(before);
  });

  it('lets an error that is not ProviderUnavailable go to the library too, with nothing written', async () => {
    const { refund, order } = await refundStory();
    const broken: RefundProvider = { refund: () => Promise.reject(new Error('the adapter broke')) };

    await expect(processRefund(context({ refund: broken }), refund.id)).rejects.toThrow(
      'the adapter broke',
    );

    expect((await refundRow(refund.id)).status).toBe('requested');
    expect((await orderRow(order.id)).payment_status).toBe('refund_pending');
    expect(await eventsOf(order.id)).toHaveLength(0);
  });

  it('cuts a call that never answers at the call timeout, with no write and no transaction open', async () => {
    const { refund, order } = await refundStory();
    provider.script('hang');

    const running = settled(processRefund(context(), refund.id, { callTimeoutMs: 200 }));
    // The call is in flight and hung: nothing of ours holds a transaction while it waits.
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    expect(await idleInTransaction()).toBe(0);

    const outcome = await running;
    expect(outcome).toBeInstanceOf(ProviderUnavailable);
    expect(provider.calls).toHaveLength(1);
    expect((await refundRow(refund.id)).status).toBe('requested');
    expect((await orderRow(order.id)).payment_status).toBe('refund_pending');
    expect(await eventsOf(order.id)).toHaveLength(0);

    // The next delivery makes the call again with the same key, and this time it answers.
    provider.release();
    expect(await processRefund(context(), refund.id)).toBe('succeeded');
    expect(provider.calls.map((call) => call.idempotencyKey)).toEqual([refund.id, refund.id]);
  });

  it('takes the call timeout of the queue when the caller gives none', async () => {
    const { refund } = await refundStory();
    provider.script('hang');
    const short = testConfig(inject('databaseUrl'), { CALL_TIMEOUT_SECONDS: '1' });

    const outcome = await settled(processRefund(context({ config: short }), refund.id), 5000);

    expect(outcome).toBeInstanceOf(ProviderUnavailable);
    provider.release();
  });
});

// ---- a crash between the call and the apply ----------------------------------------------------------

describe('processRefund, a crash after the provider answered', () => {
  it('ends in one refund, one restock and one event when the retry applies the same answer', async () => {
    const { refund, order, before } = await refundStory();

    await whileRefusing({ table: 'refunds', when: 'update' }, async () => {
      await expect(processRefund(context(), refund.id)).rejects.toThrow();
    });
    // The provider answered; our write did not happen.
    expect(provider.calls).toHaveLength(1);
    expect((await refundRow(refund.id)).status).toBe('requested');
    expect((await orderRow(order.id)).payment_status).toBe('refund_pending');
    expect(await eventsOf(order.id)).toHaveLength(0);

    expect(await processRefund(context(), refund.id)).toBe('succeeded');

    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]?.idempotencyKey).toBe(provider.calls[0]?.idempotencyKey);
    expect((await refundRow(refund.id)).provider_reference).toBe(`scripted_ref_${refund.id}`);
    expect(await stocks([...before.keys()])).toEqual(before);
    expect(await eventsOf(order.id, 'refund_succeeded')).toHaveLength(1);
  });

  it('takes the stock, the order and the refund back together when the last write is refused', async () => {
    const a = await makeProduct(db, { inStock: 10 });
    const b = await makeProduct(db, { inStock: 10 });
    const { refund, order, before } = await refundStory({
      lines: [
        { product: a, quantity: 2 },
        { product: b, quantity: 4 },
      ],
    });
    const held = await stocks([a.id, b.id]);

    await whileRefusing({ table: 'order_events', when: 'insert' }, async () => {
      await expect(processRefund(context(), refund.id)).rejects.toThrow();
    });

    // All lines or none: the units are not back, the order is not refunded, the refund is open.
    expect(await stocks([a.id, b.id])).toEqual(held);
    expect((await refundRow(refund.id)).status).toBe('requested');
    expect(await orderRow(order.id)).toMatchObject({
      payment_status: 'refund_pending',
      refunded_at: null,
    });

    expect(await processRefund(context(), refund.id)).toBe('succeeded');
    expect(await stocks([a.id, b.id])).toEqual(before);
  });
});

// ---- what is not worth a call, and what is stale -----------------------------------------------------

describe('processRefund, a refund that is no longer waiting', () => {
  it.each(['succeeded', 'failed'] as const)(
    'skips a %s refund without calling the provider',
    async (status) => {
      const customer = await makeCustomer(db);
      const product = await makeProduct(db, { inStock: 10 });
      const order = await makeOrder(db, {
        customer,
        lines: [{ product, quantity: 1 }],
        paymentStatus: status === 'succeeded' ? 'refunded' : 'paid',
      });
      const attempt = await makeAttempt(db, order, { status: 'succeeded' });
      await makeNotification(db, order, { status: 'sent' });
      const refund = await makeRefund(db, order, attempt, {
        status,
        failureReason: status === 'failed' ? 'declined_by_simulator' : null,
        providerReference: status === 'succeeded' ? 'sim_ref_x' : null,
      });
      baseline = await captureBaseline(db);
      const rows = [await refundRow(refund.id), await orderRow(order.id)];

      expect(await processRefund(context(), refund.id)).toBe('skipped');

      expect(provider.calls).toHaveLength(0);
      expect([await refundRow(refund.id), await orderRow(order.id)]).toEqual(rows);
      expect(await count('order_events')).toBe(0);
    },
  );

  it('leaves a newer refund alone when an old declined one is delivered again', async () => {
    const { refund: r1, order, attempt } = await refundStory();
    provider.script({ kind: 'declined', reason: 'declined_by_simulator' });
    await processRefund(context(), r1.id);
    // The customer asks again: a newer refund, and the order is refund_pending for it.
    const again = await requestRefund(
      { db, boss: await testBoss() },
      { orderId: order.id, idempotencyKey: randomUUID() },
    );
    const r2 = again.order.refunds.find((r) => r.status === 'requested');
    expect(r2).toBeDefined();
    provider.reset();
    const orderBefore = await orderRow(order.id);
    const r2Before = await refundRow(r2?.id ?? '');
    const eventsBefore = await count('order_events');

    // The job of the old refund is delivered a second time.
    expect(await processRefund(context(), r1.id)).toBe('skipped');

    expect(provider.calls).toHaveLength(0);
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await refundRow(r2?.id ?? '')).toEqual(r2Before);
    expect(await count('order_events')).toBe(eventsBefore);
    expect((await refundRow(r1.id)).attempt_id).toBe(attempt.id);
  });

  it('answers skipped for a refund id that does not exist, and logs the id only', async () => {
    const { log, entries } = captureLog();
    const missing = randomUUID();

    expect(await processRefund(context({ log }), missing)).toBe('skipped');

    expect(provider.calls).toHaveLength(0);
    const errors = entries().filter((entry) => entry.level === 50);
    expect(errors).toHaveLength(1);
    // Besides what the logger adds itself, the line carries the refund id and the message.
    expect(Object.keys(errors[0] ?? {}).sort()).toEqual(
      ['hostname', 'level', 'msg', 'pid', 'refundId', 'time'].sort(),
    );
    expect(errors[0]?.refundId).toBe(missing);
  });

  it('answers stale to the call that lost the claim, and applies the answer once', async () => {
    const { refund, order, before } = await refundStory();
    const holder = await holdTransaction(holderDb, async (trx) => {
      await lockOrder(trx, order.id);
    });
    let results: string[];
    try {
      const first = processRefund(context(), refund.id);
      const second = processRefund(context(), refund.id);
      // Both have read the refund as requested and have the provider's answer, and both are now
      // queued behind the order lock.
      await waitForLockWait(db, { minWaiters: 2 });
      await holder.release('commit');
      results = await Promise.all([first, second]);
    } finally {
      await holder.release('rollback');
    }

    expect([...results].sort()).toEqual(['stale', 'succeeded']);
    // The provider was asked twice with the same key and answered the same.
    expect(provider.calls).toHaveLength(2);
    expect(new Set(provider.calls.map((call) => call.idempotencyKey))).toEqual(
      new Set([refund.id]),
    );
    expect(await stocks([...before.keys()])).toEqual(before);
    expect(await eventsOf(order.id)).toHaveLength(1);
    expect((await orderRow(order.id)).payment_status).toBe('refunded');
  });

  it('answers stale when the refund was declined by another worker while this one waited', async () => {
    const { refund, order, before } = await refundStory();
    const held = await stocks([...before.keys()]);
    let other!: Transaction<Database>;
    const holder = await holdTransaction(holderDb, async (trx) => {
      other = trx;
      await lockOrder(trx, order.id);
    });
    let result: string;
    try {
      const running = processRefund(context(), refund.id);
      await waitForLockWait(db, { minWaiters: 1 });
      // While it waits, another worker's decline is applied, in the holder's transaction.
      await sql`update refunds set status = 'failed', failure_reason = 'declined_by_simulator',
        completed_at = now() where id = ${refund.id}`.execute(other);
      await sql`update orders set payment_status = 'paid', order_status = 'confirmed'
        where id = ${order.id}`.execute(other);
      await holder.release('commit');
      result = await running;
    } finally {
      await holder.release('rollback');
    }

    expect(result).toBe('stale');
    expect(await orderRow(order.id)).toMatchObject({ payment_status: 'paid', refunded_at: null });
    expect(await stocks([...before.keys()])).toEqual(held);
    expect(await eventsOf(order.id)).toHaveLength(0);
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'failed',
      failure_reason: 'declined_by_simulator',
    });
  });

  // A decline that arrives after another delivery has already settled the refund must not undo it.
  // The provider here answers a decline to this delivery; the other delivery's success is applied in
  // a transaction the test holds, which commits while this one waits for the order lock.
  const declining: RefundProvider = {
    refund: () => Promise.resolve({ kind: 'declined', reason: 'declined_by_simulator' }),
  };

  async function declineArrivesAfterSuccess(
    story: Story,
    settle: (trx: Transaction<Database>) => Promise<void>,
  ): Promise<string> {
    let other!: Transaction<Database>;
    const holder = await holdTransaction(holderDb, async (trx) => {
      other = trx;
      await lockOrder(trx, story.order.id);
    });
    try {
      const running = processRefund(context({ refund: declining }), story.refund.id);
      await waitForLockWait(db, { minWaiters: 1 });
      await sql`update refunds set status = 'succeeded', provider_reference = 'sim_ref_other',
        completed_at = now() where id = ${story.refund.id}`.execute(other);
      await settle(other);
      await holder.release('commit');
      return await running;
    } finally {
      await holder.release('rollback');
    }
  }

  it('does not let a late decline undo an order refund that another delivery completed', async () => {
    const product = await makeProduct(db, { inStock: 10 });
    const story = await refundStory({ lines: [{ product, quantity: 2 }] });
    const { order, refund } = story;

    const result = await declineArrivesAfterSuccess(story, async (trx) => {
      await sql`update orders set payment_status = 'refunded', order_status = 'refunded',
        refunded_at = now() where id = ${order.id}`.execute(trx);
      await sql`update products set in_stock = in_stock + 2 where id = ${product.id}`.execute(trx);
    });

    expect(result).toBe('stale');
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'succeeded',
      provider_reference: 'sim_ref_other',
      failure_reason: null,
    });
    expect((await orderRow(order.id)).payment_status).toBe('refunded');
    expect(await stockOf(product.id)).toBe(10);
    expect(await eventsOf(order.id)).toHaveLength(0);
  });

  it('does not let a late decline undo an unapplied-payment refund that another delivery completed', async () => {
    const story = await unappliedStory('expired');
    const { order, refund } = story;
    const orderBefore = await orderRow(order.id);

    const result = await declineArrivesAfterSuccess(story, async () => {});

    expect(result).toBe('stale');
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'succeeded',
      provider_reference: 'sim_ref_other',
      failure_reason: null,
      unresolved_at: null,
    });
    expect(await orderRow(order.id)).toEqual(orderBefore);
    expect(await eventsOf(order.id, 'refund_unresolved')).toHaveLength(0);
  });

  it('throws, and writes nothing, when the order is not waiting for this refund', async () => {
    const { refund, order, before } = await refundStory();
    const held = await stocks([...before.keys()]);
    // A state the design says cannot happen: a requested order refund on an order that is `paid`.
    await db
      .updateTable('orders')
      .set({ payment_status: 'paid' })
      .where('id', '=', order.id)
      .execute();

    await expect(processRefund(context(), refund.id)).rejects.toThrow();

    expect((await refundRow(refund.id)).status).toBe('requested');
    expect((await orderRow(order.id)).payment_status).toBe('paid');
    expect(await stocks([...before.keys()])).toEqual(held);
    expect(await eventsOf(order.id)).toHaveLength(0);
    // Put it back so the invariants of the end of the test hold.
    await db
      .updateTable('orders')
      .set({ payment_status: 'refund_pending' })
      .where('id', '=', order.id)
      .execute();
  });
});

// ---- a refund of a payment that could not be applied (I24) -------------------------------------------

describe.each(['expired', 'paid'] as const)(
  'processRefund, an unapplied-payment refund on an order that is %s',
  (state) => {
    it('refunds the money and leaves the order, the stock and the counters exactly as they were', async () => {
      const story = await unappliedStory(state, { amountMinor: 777 });
      const { refund, order, customer, unapplied, before } = story;
      const orderBefore = await orderRow(order.id);
      const customerBefore = await customerRow(customer.id);
      const stockBefore = await stocks([...before.keys()]);
      const eventsBefore = await count('order_events');

      const result = await processRefund(context(), refund.id);

      expect(result).toBe('succeeded');
      // The provider was asked to reverse this payment, for its own amount.
      expect(provider.calls).toEqual([
        {
          idempotencyKey: refund.id,
          providerReference: unapplied.provider_reference,
          amountMinor: 777,
          currency: order.currency,
        },
      ]);
      expect(await refundRow(refund.id)).toMatchObject({
        status: 'succeeded',
        provider_reference: `scripted_ref_${refund.id}`,
        unresolved_at: null,
      });
      expect(await orderRow(order.id)).toEqual(orderBefore);
      expect(await customerRow(customer.id)).toEqual(customerBefore);
      expect(await stocks([...before.keys()])).toEqual(stockBefore);

      const events = (await eventsOf(order.id)).slice(eventsBefore);
      expect(events).toEqual([
        {
          type: 'refund_succeeded',
          actor: 'provider',
          data: {
            refundId: refund.id,
            kind: 'unapplied_payment',
            amountMinor: 777,
            currency: order.currency,
          },
        },
      ]);
    });

    it('flags a decline, writes refund_unresolved and touches nothing else', async () => {
      const { refund, order, customer, before } = await unappliedStory(state);
      provider.script({ kind: 'declined', reason: 'card_closed' });
      const orderBefore = await orderRow(order.id);
      const customerBefore = await customerRow(customer.id);
      const stockBefore = await stocks([...before.keys()]);
      const eventsBefore = (await eventsOf(order.id)).length;

      const result = await processRefund(context(), refund.id);

      expect(result).toBe('unresolved');
      const row = await refundRow(refund.id);
      expect(row).toMatchObject({ status: 'failed', failure_reason: 'card_closed' });
      expect(row.unresolved_at).not.toBeNull();
      expect(row.completed_at).not.toBeNull();
      expect(await orderRow(order.id)).toEqual(orderBefore);
      expect(await customerRow(customer.id)).toEqual(customerBefore);
      expect(await stocks([...before.keys()])).toEqual(stockBefore);

      const events = (await eventsOf(order.id)).slice(eventsBefore);
      expect(events).toEqual([
        {
          type: 'refund_unresolved',
          actor: 'system',
          data: { refundId: refund.id, kind: 'unapplied_payment', reason: 'declined' },
        },
      ]);

      // A declined unapplied refund is not tried again by a delivery: only the redrive of 9.4 does.
      provider.reset();
      expect(await processRefund(context(), refund.id)).toBe('skipped');
      expect(provider.calls).toHaveLength(0);
    });

    it('applies a late answer for a refund that was flagged unresolved, and clears the flag', async () => {
      const { refund } = await unappliedStory(state, { unresolved: true });

      expect(await processRefund(context(), refund.id)).toBe('succeeded');

      expect(await refundRow(refund.id)).toMatchObject({
        status: 'succeeded',
        unresolved_at: null,
      });
    });
  },
);

// ---- the job entry ----------------------------------------------------------------------------------

const job = (data: unknown, id = 'job-1'): Job => ({ id, name: QUEUES.refund, data }) as Job;

describe('refundEntry', () => {
  it('is registered once, on the refund queue, after the email entries', () => {
    const entries = HANDLER_ENTRIES.filter((entry) => entry.queue === QUEUES.refund);
    expect(entries).toEqual([refundEntry]);
    // After the email entries; the entry of its dead-letter queue (9.4) comes after this one.
    const emailEntries = HANDLER_ENTRIES.filter(
      (entry) => entry.queue === QUEUES.email || entry.queue === QUEUES.emailDlq,
    );
    expect(emailEntries).toHaveLength(2);
    for (const emailEntry of emailEntries) {
      expect(HANDLER_ENTRIES.indexOf(refundEntry)).toBeGreaterThan(
        HANDLER_ENTRIES.indexOf(emailEntry),
      );
    }
    expect(refundEntry.work).toBeUndefined();
  });

  it('processes the refund of the job and logs the id and the outcome', async () => {
    const { refund, order } = await refundStory();
    const { log, entries } = captureLog();

    await refundEntry.handle([job({ refundId: refund.id })], context({ log }));

    expect((await orderRow(order.id)).payment_status).toBe('refunded');
    const handled = entries().filter((entry) => entry.refundId === refund.id);
    expect(handled.map((entry) => entry.outcome)).toContain('succeeded');
  });

  it('completes a job with no valid refund id, logging the job id and nothing of the data', async () => {
    const { refund } = await refundStory();
    const { log, entries, lines } = captureLog();
    const bad = [
      job({}, 'job-a'),
      job({ refundId: 'nope' }, 'job-b'),
      job({ refundId: 42 }, 'job-c'),
      job(null, 'job-d'),
    ];

    await expect(refundEntry.handle(bad, context({ log }))).resolves.toBeUndefined();

    const errors = entries().filter((entry) => entry.level === 50);
    expect(errors.map((entry) => entry.jobId)).toEqual(['job-a', 'job-b', 'job-c', 'job-d']);
    expect(lines.join('\n')).not.toContain('nope');
    expect(provider.calls).toHaveLength(0);
    expect((await refundRow(refund.id)).status).toBe('requested');
  });

  it('rethrows what the refund throws, so the library retries on its budget', async () => {
    const { refund } = await refundStory();
    provider.script('unavailable');
    const { log, entries } = captureLog();

    await expect(
      refundEntry.handle([job({ refundId: refund.id })], context({ log })),
    ).rejects.toBeInstanceOf(ProviderUnavailable);

    const warnings = entries().filter((entry) => entry.level === 40);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ refundId: refund.id, outcome: 'retry' });
  });
});
