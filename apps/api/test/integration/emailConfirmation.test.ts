import { randomUUID } from 'node:crypto';
import {
  QUEUES,
  formatMoney,
  type EventType,
  type NotificationStatus,
  type PaymentStatus,
} from '@orders/shared';
import { sql, type Transaction } from 'kysely';
import type { Job } from 'pg-boss';
import pino from 'pino';
import { afterAll, afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { Database, OrderRow } from '../../src/db/types.ts';
import { emailEntry, sendConfirmationEmail } from '../../src/jobs/handlers/emailConfirmation.ts';
import { emailDlqEntry, markDeadFromDeadLetter } from '../../src/jobs/handlers/emailDeadLetter.ts';
import { HANDLER_ENTRIES, type HandlerContext } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import { loadOrderDetail } from '../../src/modules/orders/detail.ts';
import { lockOrder } from '../../src/modules/orders/lock.ts';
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
  type NotificationRow,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { waitForLockWait } from '../support/locks.ts';
import { holdTransaction } from '../support/webhook.ts';

// I14 at function level (design section 8, "Confirmation email", and section 13): the handler that
// sends the confirmation and the handler that marks a notification dead when its retries ran out,
// called directly with a fake sender and real rows. They go through the real queue and the real
// library in 8.4. Every status change is a guarded UPDATE under the order lock; the SMTP call is
// made outside any transaction; an address appears nowhere but the notification row and the
// message handed to the sender.

const db = testDb();
const holderDb = createDb(inject('databaseUrl'), { max: 2 });
const config = testConfig(inject('databaseUrl'), { MAIL_FROM: 'shop@example.org' });

let email: FakeEmailSender;
let baseline: Baseline | undefined;

afterAll(async () => {
  await holderDb.destroy();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(db);
  email = new FakeEmailSender();
  baseline = undefined;
});

afterEach(async () => {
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
const context = (log: HandlerContext['log'] = silent): HandlerContext => ({
  db,
  config,
  log,
  email,
  refund: new ScriptedRefundProvider(),
});

// What nodemailer throws for a refused command.
function smtpError(responseCode: number, reply: string): Error {
  return Object.assign(new Error(`Command failed: ${reply}`), {
    code: 'EENVELOPE',
    response: reply,
    responseCode,
  });
}

// ---- the rows ----------------------------------------------------------------------------------------

type Story = { order: OrderRow; notification: NotificationRow; attempt: AttemptRow };

// A paid order with its succeeded attempt and its queued confirmation, which is what the payment
// transaction leaves behind. `paymentStatus` can be a later state of the same order (a refund asked
// for or done) to show the email is sent whatever became of the order; the refund rows that state
// needs are made too, so the invariants hold. The invariant baseline is taken once the rows exist.
async function story(
  o: {
    paymentStatus?: PaymentStatus;
    notificationStatus?: NotificationStatus;
    productPrice?: number;
  } = {},
): Promise<Story> {
  const customer = await makeCustomer(db);
  const product = await makeProduct(db, { priceGbpMinor: o.productPrice ?? 10000 });
  const paymentStatus = o.paymentStatus ?? 'paid';
  const order = await makeOrder(db, { customer, lines: [{ product, quantity: 2 }], paymentStatus });
  const attempt = await makeAttempt(db, order, { status: 'succeeded' });
  if (paymentStatus === 'refund_pending') await makeRefund(db, order, attempt);
  if (paymentStatus === 'refunded') await makeRefund(db, order, attempt, { status: 'succeeded' });
  const notification = await makeNotification(db, order, {
    status: o.notificationStatus ?? 'queued',
  });
  baseline = await captureBaseline(db);
  return { order, notification, attempt };
}

const notificationRow = (id: string) =>
  db.selectFrom('email_notifications').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const orderStatuses = async (id: string) => {
  const row = await db
    .selectFrom('orders')
    .select(['payment_status', 'order_status'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return { payment: row.payment_status, order: row.order_status };
};

async function eventsOf(orderId: string, type?: EventType) {
  let query = db
    .selectFrom('order_events')
    .select(['type', 'actor', 'data'])
    .where('order_id', '=', orderId);
  if (type) query = query.where('type', '=', type);
  return query.orderBy('id').execute();
}

// Holds the order's row lock in a transaction of its own while `body` runs, and ends it whatever
// happened: an assertion that fails must not leave the lock held, or the next test's reset would
// wait on it and the whole file would hang instead of failing. `body` ends it with `commit()` when
// the test needs the holder's writes to be visible; the rollback in `finally` then does nothing.
async function whileOrderIsLocked(
  orderId: string,
  body: (held: Transaction<Database>, commit: () => Promise<void>) => Promise<void>,
): Promise<void> {
  let held!: Transaction<Database>;
  const holder = await holdTransaction(holderDb, async (trx) => {
    held = trx;
    await lockOrder(trx, orderId);
  });
  try {
    await body(held, () => holder.release('commit'));
  } finally {
    await holder.release('rollback');
  }
}

// A handler call that a test starts and awaits later: a rejection that arrives while the test is
// still waiting on the lock must not count as unhandled.
function started<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

const job = (data: unknown, id = 'job-1'): Job => ({ id, name: QUEUES.email, data }) as Job;
const jobFor = (n: NotificationRow, id = 'job-1'): Job =>
  job({ notificationId: n.id, orderId: n.order_id }, id);

// Job data that is not `{ notificationId, orderId }` with two UUIDs, built around a real
// notification so that a validation that is too loose would find the row and act on it. A job like
// this can only be written by hand; the handler must complete it (retrying would fail the same way
// every time) and say so once, with the job id and nothing from the data.
const poisonCases = (): [string, (n: NotificationRow) => unknown][] => [
  ['no orderId', (n) => ({ notificationId: n.id })],
  ['no notificationId', (n) => ({ orderId: n.order_id })],
  [
    'a notificationId that is not a uuid',
    (n) => ({ notificationId: 'not-a-uuid', orderId: n.order_id }),
  ],
  ['an orderId that is not a uuid', (n) => ({ notificationId: n.id, orderId: 'not-a-uuid' })],
  ['a notificationId that is a number', (n) => ({ notificationId: 7, orderId: n.order_id })],
  ['an empty object', () => ({})],
  ['null', () => null],
  ['a string', () => 'secret-ish text'],
  ['an array', (n) => [n.id, n.order_id]],
];

// What a poison job may leave in the log: one error line whose own fields are the job id and nothing
// else (pino's own `level`, `time`, `pid`, `hostname` and `msg` aside).
function expectOnlyTheJobId(entries: Record<string, unknown>[], jobId: string): void {
  expect(entries).toHaveLength(1);
  const { level, time, pid, hostname, msg, ...own } = entries[0] ?? {};
  expect(level).toBe(50);
  expect([typeof time, typeof pid, typeof hostname, typeof msg]).toEqual([
    'number',
    'number',
    'string',
    'string',
  ]);
  expect(own).toEqual({ jobId });
}

async function databaseNow(): Promise<Date> {
  const { rows } = await sql<{ t: Date }>`select clock_timestamp() as t`.execute(db);
  return rows[0]?.t ?? new Date(Number.NaN);
}

// ---- the confirmation handler ----------------------------------------------------------------------

describe('I14 (function level): sendConfirmationEmail', () => {
  it('sends a queued notification once, with the deterministic Message-ID, to the stored address', async () => {
    const { order, notification } = await story();
    // the stored address is the one the order was made with, not whatever the order says now
    await db
      .updateTable('email_notifications')
      .set({ to_email: 'stored.address@example.org' })
      .where('id', '=', notification.id)
      .execute();

    const before = await databaseNow();
    await expect(sendConfirmationEmail(context(), notification.id)).resolves.toBe('sent');
    const after = await databaseNow();

    expect(email.calls).toBe(1);
    expect(email.sent).toHaveLength(1);
    const [message] = email.sent;
    expect(message?.to).toBe('stored.address@example.org');
    expect(message?.from).toBe('shop@example.org');
    expect(message?.messageId).toBe(`<order-confirmation-${order.id}@orders.local>`);
    expect(message?.subject).toBe(`Order ORD-${String(order.order_number)} confirmed`);
    expect(message?.text).toContain(`ORD-${String(order.order_number)}`);
    expect(message?.html).toContain('<!doctype html>');

    const row = await notificationRow(notification.id);
    expect(row.status).toBe('sent');
    expect(row.attempts).toBe(1);
    expect(row.message_id).toBe(`<order-confirmation-${order.id}@orders.local>`);
    expect(row.last_error).toBeNull();
    expect(row.sent_at).not.toBeNull();
    expect(row.sent_at?.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(row.sent_at?.getTime()).toBeLessThanOrEqual(after.getTime());

    const events = await eventsOf(order.id);
    expect(events).toHaveLength(1);
    // exactly these fields: the trail is shown to staff and holds ids only, never an address
    expect(events[0]).toEqual({
      type: 'email_sent',
      actor: 'system',
      data: { notificationId: notification.id },
    });
  });

  it('a second call sends nothing and writes nothing', async () => {
    const { order, notification } = await story();
    await sendConfirmationEmail(context(), notification.id);
    const rowBefore = await notificationRow(notification.id);
    const eventsBefore = await eventsOf(order.id);

    await expect(sendConfirmationEmail(context(), notification.id)).resolves.toBe('skipped');

    expect(email.calls).toBe(1);
    expect(await notificationRow(notification.id)).toEqual(rowBefore);
    expect(await eventsOf(order.id)).toEqual(eventsBefore);
  });

  it.each(['sent', 'dead'] as const)('never sends a %s notification', async (status) => {
    const { order, notification } = await story({ notificationStatus: status });
    const rowBefore = await notificationRow(notification.id);

    await expect(sendConfirmationEmail(context(), notification.id)).resolves.toBe('skipped');

    expect(email.calls).toBe(0);
    expect(await notificationRow(notification.id)).toEqual(rowBefore);
    expect(await eventsOf(order.id)).toEqual([]);
  });

  it('skips a notification that does not exist', async () => {
    await expect(sendConfirmationEmail(context(), randomUUID())).resolves.toBe('skipped');
    expect(email.calls).toBe(0);
  });

  it('fails twice with a temporary error, then sends: three calls, one message, the order untouched', async () => {
    const { order, notification } = await story();
    const statusesBefore = await orderStatuses(order.id);
    email.failNext(2, smtpError(421, '421 4.3.2 service not available'));

    await expect(sendConfirmationEmail(context(), notification.id)).rejects.toThrow();
    let row = await notificationRow(notification.id);
    expect(row.status).toBe('queued');
    expect(row.attempts).toBe(1);
    expect(row.last_error).toEqual({
      class: 'EENVELOPE',
      smtpCode: 421,
      text: '421 4.3.2 service not available',
    });
    expect(await eventsOf(order.id)).toEqual([]);

    await expect(sendConfirmationEmail(context(), notification.id)).rejects.toThrow();
    expect((await notificationRow(notification.id)).attempts).toBe(2);

    await expect(sendConfirmationEmail(context(), notification.id)).resolves.toBe('sent');

    row = await notificationRow(notification.id);
    expect(email.calls).toBe(3);
    expect(email.sent).toHaveLength(1);
    expect(row.status).toBe('sent');
    expect(row.attempts).toBe(3);
    // the last failure stays on the row as the history of what went wrong
    expect(row.last_error).toMatchObject({ class: 'EENVELOPE', smtpCode: 421 });
    expect((await eventsOf(order.id)).map((e) => e.type)).toEqual(['email_sent']);
    expect(await orderStatuses(order.id)).toEqual(statusesBefore);
  });

  it('a permanent failure marks the notification dead at once, completes the job and does not retry', async () => {
    const { order, notification } = await story();
    email.failNext(1, smtpError(550, '550 5.1.1 mailbox unavailable'));

    await expect(sendConfirmationEmail(context(), notification.id)).resolves.toBe('dead');

    const row = await notificationRow(notification.id);
    expect(row.status).toBe('dead');
    expect(row.attempts).toBe(1);
    expect(row.sent_at).toBeNull();
    expect(row.message_id).toBeNull();
    expect(row.last_error).toEqual({
      class: 'EENVELOPE',
      smtpCode: 550,
      text: '550 5.1.1 mailbox unavailable',
    });
    const events = await eventsOf(order.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: 'email_dead',
      actor: 'system',
      data: { notificationId: notification.id, reason: 'permanent' },
    });

    // a redelivery of the same job finds a dead row and does nothing
    await expect(sendConfirmationEmail(context(), notification.id)).resolves.toBe('skipped');
    expect(email.calls).toBe(1);
  });

  it('treats an error nobody classified as transient: rethrown, still queued', async () => {
    const { order, notification } = await story();
    email.failNext(1, new TypeError('x is not a function'));

    await expect(sendConfirmationEmail(context(), notification.id)).rejects.toThrow();

    const row = await notificationRow(notification.id);
    expect(row.status).toBe('queued');
    expect(row.attempts).toBe(1);
    expect(row.last_error).toEqual({
      class: 'TypeError',
      smtpCode: null,
      text: 'x is not a function',
    });
    expect(await eventsOf(order.id)).toEqual([]);
  });

  it('treats a thrown value that is not an error as transient too', async () => {
    const { notification } = await story();
    email.failNext(1, 'boom');

    await expect(sendConfirmationEmail(context(), notification.id)).rejects.toThrow();

    const row = await notificationRow(notification.id);
    expect(row.status).toBe('queued');
    expect(row.last_error).toEqual({ class: 'Error', smtpCode: null, text: '' });
  });

  it.each(['refund_pending', 'refunded'] as const)(
    'an order that is %s while the email is queued still gets exactly one email',
    async (paymentStatus) => {
      const { order, notification } = await story({ paymentStatus });
      const statusesBefore = await orderStatuses(order.id);

      await expect(sendConfirmationEmail(context(), notification.id)).resolves.toBe('sent');
      await expect(sendConfirmationEmail(context(), notification.id)).resolves.toBe('skipped');

      expect(email.sent).toHaveLength(1);
      expect((await notificationRow(notification.id)).status).toBe('sent');
      expect(await orderStatuses(order.id)).toEqual(statusesBefore);
    },
  );

  it('renders from the order snapshot, not from what the catalogue says now', async () => {
    const { order, notification } = await story({ productPrice: 10000 });
    const line = await db
      .selectFrom('order_lines')
      .select(['product_id', 'product_name', 'quantity', 'line_net_minor'])
      .where('order_id', '=', order.id)
      .executeTakeFirstOrThrow();
    // the shop changes the product after the order was paid: another name and another price
    await db
      .updateTable('products')
      .set({ name: 'Renamed afterwards', price_gbp_minor: 33333, price_eur_minor: 33333 })
      .where('id', '=', line.product_id)
      .execute();
    const money = (minor: number) => formatMoney(minor, order.currency);

    await sendConfirmationEmail(context(), notification.id);

    const [message] = email.sent;
    // the name, the line total, the subtotal, the VAT and the total are the ones on the order
    expect(message?.text).toContain(
      `${String(line.quantity)} x ${line.product_name}: ${money(line.line_net_minor)}`,
    );
    expect(message?.text).toContain(`Subtotal: ${money(order.subtotal_net_minor)}`);
    expect(message?.text).toContain(`VAT (20%): ${money(order.vat_minor)}`);
    expect(message?.text).toContain(`Total: ${money(order.total_minor)}`);
    expect(message?.html).toContain(line.product_name);
    expect(message?.html).toContain(money(order.total_minor));
    // and none of what the catalogue says now
    const live = ['Renamed afterwards', money(33333), money(33333 * line.quantity)];
    for (const part of [message?.text, message?.html, message?.subject]) {
      for (const value of live) expect(part).not.toContain(value);
    }
  });
});

describe('I14 (function level): what is stored and what is logged', () => {
  const ADDRESS_REPLY = (to: string, code: number) =>
    smtpError(code, `${String(code)} 5.1.1 <${to}>: Recipient address rejected`);

  it('stores no address in last_error even when the reply quotes the recipient', async () => {
    const { order, notification } = await story();
    email.failNext(1, ADDRESS_REPLY(notification.to_email, 550));

    await sendConfirmationEmail(context(), notification.id);

    const row = await notificationRow(notification.id);
    expect(row.last_error).toEqual({
      class: 'EENVELOPE',
      smtpCode: 550,
      text: '550 5.1.1 <[recipient]>: Recipient address rejected',
    });
    const everything = JSON.stringify([row.last_error, await eventsOf(order.id)]);
    expect(everything.toLowerCase()).not.toContain(notification.to_email.toLowerCase());
  });

  it('rethrows an error that carries no address, not in its message, its stack or its cause', async () => {
    const { notification } = await story();
    email.failNext(1, ADDRESS_REPLY(notification.to_email, 451));

    let thrown: unknown;
    try {
      await sendConfirmationEmail(context(), notification.id);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    const visible = [
      error.name,
      error.message,
      error.stack ?? '',
      JSON.stringify(error, Object.getOwnPropertyNames(error)),
    ].join('\n');
    expect(visible.toLowerCase()).not.toContain(notification.to_email.toLowerCase());
    expect(error.cause).toBeUndefined();
    // what it does say is the class and the code, for the log and for the job's own record
    expect(error.message).toContain('EENVELOPE');
    expect(error.message).toContain('451');
  });

  it('logs the notification id and the outcome, and no address, on every path', async () => {
    const { notification } = await story();
    const { log, lines, entries } = captureLog();
    const entryContext = context(log);

    // a temporary failure, then a send, then a redelivery
    email.failNext(1, ADDRESS_REPLY(notification.to_email, 451));
    await expect(emailEntry.handle([jobFor(notification)], entryContext)).rejects.toThrow();
    await emailEntry.handle([jobFor(notification)], entryContext);
    await emailEntry.handle([jobFor(notification)], entryContext);

    // and a permanent failure on another order
    const other = await story();
    email.failNext(1, ADDRESS_REPLY(other.notification.to_email, 550));
    await emailEntry.handle([jobFor(other.notification)], entryContext);

    const outcomes = entries()
      .filter((entry) => typeof entry.outcome === 'string')
      .map((entry) => [entry.notificationId, entry.outcome]);
    expect(outcomes).toEqual([
      [notification.id, 'retry'],
      [notification.id, 'sent'],
      [notification.id, 'skipped'],
      [other.notification.id, 'dead'],
    ]);
    const text = lines.join('\n').toLowerCase();
    expect(text).not.toContain(notification.to_email.toLowerCase());
    expect(text).not.toContain(other.notification.to_email.toLowerCase());
    expect(text).not.toContain('recipient address rejected');
  });

  it('shows the class and the code, never the reply, on the order page after a temporary failure', async () => {
    const { order, notification } = await story();
    email.failNext(1, ADDRESS_REPLY(notification.to_email, 421));
    await expect(sendConfirmationEmail(context(), notification.id)).rejects.toThrow();

    const detail = await loadOrderDetail(db, order.id);
    expect(detail?.notifications[0]).toMatchObject({
      status: 'queued',
      attempts: 1,
      lastError: 'EENVELOPE (421)',
    });
  });
});

describe('I14 (function level): the order is locked, the guard is real and the send is outside', () => {
  it('writes nothing when the notification moved on while the handler waited for the order lock', async () => {
    const { order, notification } = await story();
    await whileOrderIsLocked(order.id, async (held, commit) => {
      // the handler reads a queued row, sends, then waits for the order lock the holder has
      const handler = started(sendConfirmationEmail(context(), notification.id));
      await waitForLockWait(db);
      // another writer finishes the notification first (a second worker, say)
      await held
        .updateTable('email_notifications')
        .set({
          status: 'sent',
          sent_at: sql<string>`now()`,
          message_id: '<elsewhere@orders.local>',
        })
        .where('id', '=', notification.id)
        .execute();
      await commit();
      await expect(handler).resolves.toBe('skipped');
    });
    const row = await notificationRow(notification.id);
    expect(row).toMatchObject({
      status: 'sent',
      attempts: 0,
      message_id: '<elsewhere@orders.local>',
    });
    expect(await eventsOf(order.id)).toEqual([]);
    // the send itself had already happened: at-least-once, which the Message-ID makes detectable
    expect(email.sent).toHaveLength(1);
  });

  it('does not turn a notification that was finished meanwhile into a failure either', async () => {
    const { order, notification } = await story();
    email.failNext(1, smtpError(550, '550 refused'));
    await whileOrderIsLocked(order.id, async (held, commit) => {
      const handler = started(sendConfirmationEmail(context(), notification.id));
      await waitForLockWait(db);
      await held
        .updateTable('email_notifications')
        .set({ status: 'dead' })
        .where('id', '=', notification.id)
        .execute();
      await commit();
      // the row is no longer queued: nothing is rewritten and the job is not retried for nothing
      await expect(handler).resolves.toBe('skipped');
    });
    const row = await notificationRow(notification.id);
    expect(row).toMatchObject({ status: 'dead', attempts: 0, last_error: null });
    expect(await eventsOf(order.id)).toEqual([]);
  });

  it('a transient failure while the row moved on does not rethrow', async () => {
    const { order, notification } = await story();
    email.failNext(1, smtpError(421, '421 try later'));
    await whileOrderIsLocked(order.id, async (held, commit) => {
      const handler = started(sendConfirmationEmail(context(), notification.id));
      await waitForLockWait(db);
      await held
        .updateTable('email_notifications')
        .set({ status: 'sent', sent_at: sql<string>`now()` })
        .where('id', '=', notification.id)
        .execute();
      await commit();
      await expect(handler).resolves.toBe('skipped');
    });
    expect((await notificationRow(notification.id)).attempts).toBe(0);
  });

  it('makes the SMTP call outside any transaction: no lock is held and no session sits idle in one', async () => {
    const { order, notification } = await story();
    const hold = email.hangUntilReleased();
    const handler = started(sendConfirmationEmail(context(), notification.id));
    try {
      await hold.entered;

      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and state like 'idle in transaction%'
          and pid <> pg_backend_pid()`.execute(db);
      expect(rows[0]?.n).toBe(0);
      // the order row can be locked at once: the handler holds nothing while the sender is busy
      await db.transaction().execute(async (trx) => {
        await sql`select id from orders where id = ${order.id} for update nowait`.execute(trx);
      });
    } finally {
      // always let the call go: a handler left hanging would keep its connection (and any lock)
      hold.release();
    }
    await expect(handler).resolves.toBe('sent');
  });

  it('two handlers on one notification end with one sent row, one event and attempts of 1', async () => {
    const { order, notification } = await story();

    const outcomes = await Promise.all([
      sendConfirmationEmail(context(), notification.id),
      sendConfirmationEmail(context(), notification.id),
    ]);

    expect([...outcomes].sort()).toEqual(['sent', 'skipped']);
    const row = await notificationRow(notification.id);
    expect(row.status).toBe('sent');
    expect(row.attempts).toBe(1);
    expect((await eventsOf(order.id, 'email_sent')).length).toBe(1);
    // both may have sent before either wrote (the documented at-least-once limit); never more
    expect(email.calls).toBeGreaterThanOrEqual(1);
    expect(email.calls).toBeLessThanOrEqual(2);
  });
});

describe('the confirmation entry', () => {
  it('is the consumer of the confirmation queue, with no schedule and one job per fetch', () => {
    expect(emailEntry.queue).toBe(QUEUES.email);
    expect(emailEntry.schedule).toBeUndefined();
    expect(emailEntry.work?.batchSize).toBeUndefined();
  });

  it('is registered once in the shipped registry, together with the dead-letter entry', () => {
    expect(HANDLER_ENTRIES.filter((entry) => entry.queue === QUEUES.email)).toEqual([emailEntry]);
    expect(HANDLER_ENTRIES.filter((entry) => entry.queue === QUEUES.emailDlq)).toEqual([
      emailDlqEntry,
    ]);
    expect(emailDlqEntry.queue).toBe(QUEUES.emailDlq);
    expect(emailDlqEntry.schedule).toBeUndefined();
  });

  it('sends the notification a job names, and logs the id and the outcome', async () => {
    const { order, notification } = await story();
    const { log, entries } = captureLog();

    await expect(emailEntry.handle([jobFor(notification)], context(log))).resolves.toBeUndefined();

    expect(email.sent).toHaveLength(1);
    expect((await eventsOf(order.id, 'email_sent')).length).toBe(1);
    expect(entries().find((entry) => entry.outcome === 'sent')).toMatchObject({
      notificationId: notification.id,
      outcome: 'sent',
    });
  });

  describe('a poison job', () => {
    it.each(poisonCases())(
      'is completed with one error line that holds the job id only, with %s',
      async (_label, make) => {
        const { notification } = await story();
        const { log, lines, entries } = captureLog();

        await expect(
          emailEntry.handle([job(make(notification), 'job-bad')], context(log)),
        ).resolves.toBeUndefined();

        expect(email.calls).toBe(0);
        expectOnlyTheJobId(entries(), 'job-bad');
        expect(lines.join('\n')).not.toContain('secret-ish');
        // the real notification the data half-named is untouched
        const row = await notificationRow(notification.id);
        expect(row).toMatchObject({ status: 'queued', attempts: 0, last_error: null });
      },
    );
  });

  it('still works the rest of a batch after a job it dropped', async () => {
    const { notification } = await story();
    await emailEntry.handle([job({}, 'job-bad'), jobFor(notification, 'job-good')], context());
    expect(email.sent).toHaveLength(1);
  });

  it('lets a transient failure reach the library, so the queue retries on its budget', async () => {
    const { notification } = await story();
    email.failNext(1, smtpError(421, '421 busy'));
    await expect(emailEntry.handle([jobFor(notification)], context())).rejects.toThrow(/EENVELOPE/);
  });
});

// ---- the dead-letter handler -------------------------------------------------------------------------

describe('I14 (function level): markDeadFromDeadLetter', () => {
  it('marks a queued notification dead and writes one email_dead event (retries exhausted)', async () => {
    const { order, notification } = await story();
    // the retries that ran out left their mark on the row
    await db
      .updateTable('email_notifications')
      .set({
        attempts: 24,
        last_error: JSON.stringify({ class: 'ECONNECTION', smtpCode: null, text: 'closed' }),
      })
      .where('id', '=', notification.id)
      .execute();

    await expect(markDeadFromDeadLetter(context(), notification.id)).resolves.toBe('dead');

    const row = await notificationRow(notification.id);
    expect(row).toMatchObject({
      status: 'dead',
      attempts: 24,
      last_error: { class: 'ECONNECTION', smtpCode: null, text: 'closed' },
      sent_at: null,
    });
    const events = await eventsOf(order.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: 'email_dead',
      actor: 'system',
      data: { notificationId: notification.id, reason: 'retries_exhausted' },
    });
    expect(email.calls).toBe(0);
  });

  it('leaves a sent notification alone: a late delivery cannot overwrite it', async () => {
    const { order, notification } = await story({ notificationStatus: 'sent' });
    const rowBefore = await notificationRow(notification.id);

    await expect(markDeadFromDeadLetter(context(), notification.id)).resolves.toBe('unchanged');

    expect(await notificationRow(notification.id)).toEqual(rowBefore);
    expect(await eventsOf(order.id)).toEqual([]);
  });

  it('changes nothing the second time', async () => {
    const { order, notification } = await story();
    await markDeadFromDeadLetter(context(), notification.id);
    const rowBefore = await notificationRow(notification.id);

    await expect(markDeadFromDeadLetter(context(), notification.id)).resolves.toBe('unchanged');

    expect(await notificationRow(notification.id)).toEqual(rowBefore);
    expect((await eventsOf(order.id, 'email_dead')).length).toBe(1);
  });

  it('is a no-op for a notification that does not exist', async () => {
    await expect(markDeadFromDeadLetter(context(), randomUUID())).resolves.toBe('unchanged');
  });

  it('waits for the order lock and then respects what the holder did to the row', async () => {
    const { order, notification } = await story();
    await whileOrderIsLocked(order.id, async (held, commit) => {
      const handler = started(markDeadFromDeadLetter(context(), notification.id));
      await waitForLockWait(db);
      await held
        .updateTable('email_notifications')
        .set({ status: 'sent', sent_at: sql<string>`now()` })
        .where('id', '=', notification.id)
        .execute();
      await commit();
      await expect(handler).resolves.toBe('unchanged');
    });
    expect((await notificationRow(notification.id)).status).toBe('sent');
    expect(await eventsOf(order.id)).toEqual([]);
  });

  describe('a poison job', () => {
    it.each(poisonCases())(
      'is completed with one error line that holds the job id only, with %s',
      async (_label, make) => {
        const { notification } = await story();
        const { log, lines, entries } = captureLog();
        const bad = { id: 'job-bad', name: QUEUES.emailDlq, data: make(notification) } as Job;

        await expect(emailDlqEntry.handle([bad], context(log))).resolves.toBeUndefined();

        expectOnlyTheJobId(entries(), 'job-bad');
        expect(lines.join('\n')).not.toContain('secret-ish');
        // the notification the data half-named is not marked dead by a job that is not valid
        const row = await notificationRow(notification.id);
        expect(row.status).toBe('queued');
        expect(await eventsOf(notification.order_id)).toEqual([]);
      },
    );
  });

  it('the entry marks the row a job names, drops a poison job and logs ids only', async () => {
    const { order, notification } = await story();
    const { log, lines, entries } = captureLog();
    const dlqJob = (data: unknown, id: string): Job => ({ id, name: QUEUES.emailDlq, data }) as Job;

    await expect(
      emailDlqEntry.handle(
        [
          dlqJob({ notificationId: 'nope' }, 'job-bad'),
          dlqJob({ notificationId: notification.id, orderId: order.id }, 'job-1'),
        ],
        context(log),
      ),
    ).resolves.toBeUndefined();

    expect((await notificationRow(notification.id)).status).toBe('dead');
    expect(entries().find((entry) => entry.jobId === 'job-bad')).toMatchObject({ level: 50 });
    expect(entries().find((entry) => entry.outcome === 'dead')).toMatchObject({
      notificationId: notification.id,
    });
    const text = lines.join('\n').toLowerCase();
    expect(text).not.toContain(notification.to_email.toLowerCase());
    expect(text).not.toContain('nope');
  });
});

// Rows that are not the ones under test must be left as they were.
describe('the handlers touch only their own notification', () => {
  it('leaves another order’s queued notification alone', async () => {
    const first = await story();
    const second = await story();

    await sendConfirmationEmail(context(), first.notification.id);
    await markDeadFromDeadLetter(context(), first.notification.id);

    expect((await notificationRow(second.notification.id)).status).toBe('queued');
    expect(await eventsOf(second.order.id)).toEqual([]);
  });
});
