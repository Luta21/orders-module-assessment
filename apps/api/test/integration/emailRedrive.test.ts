import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { QUEUES, type QueueName } from '@orders/shared';
import { sql, type Kysely, type Transaction } from 'kysely';
import pino from 'pino';
import type { PgBoss, SendOptions } from 'pg-boss';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database, NotificationError } from '../../src/db/types.ts';
import {
  createProducerBoss,
  createWorkerBoss,
  ensureQueues,
  installBossSchema,
} from '../../src/jobs/boss.ts';
import { enqueue } from '../../src/jobs/enqueue.ts';
import { emailEntry, messageIdFor } from '../../src/jobs/handlers/emailConfirmation.ts';
import { emailDlqEntry } from '../../src/jobs/handlers/emailDeadLetter.ts';
import { registerHandlers } from '../../src/jobs/registry.ts';
import { FakeEmailSender } from '../../src/modules/notifications/fakeSender.ts';
import { ScriptedRefundProvider } from '../support/refundProvider.ts';
import type { EmailMessage, EmailSender } from '../../src/modules/notifications/ports.ts';
import { redriveEmail } from '../../src/modules/notifications/redrive.ts';
import { lockOrder } from '../../src/modules/orders/lock.ts';
import { resetDb } from '../support/db.ts';
import { TEST_WEBHOOK_SECRET } from '../support/env.ts';
import {
  makeAttempt,
  makeCustomer,
  makeNotification,
  makeOrder,
  makeProduct,
  type NotificationRow,
} from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { waitForLockWait } from '../support/locks.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { freePort } from '../support/procs.ts';
import { holdTransaction } from '../support/webhook.ts';

// I14, the third part (design section 13): `npm run email:redrive -- <notificationId>` on a `dead`
// notification queues it again and sends it once with the same Message-ID, and on any other row does
// nothing. Three layers: `redriveEmail` at function level (its one transaction, its guard, its races),
// the whole way through a real worker and a fake sender that now succeeds, and the command as a real
// process (its exit codes, its output, and `npm run` from the repository root). A private database,
// because the end-to-end case registers a consumer, which would take the jobs of every other file.
//
// Where the plan said `spawnProcess` for the command: that helper cannot pass an argument to the
// script, so this file runs it with `execFile`.

let priv: PrivateDatabase;
let config: Config;
let db: Kysely<Database>;
// A pool of its own for the transactions a test holds open, so the lock a holder keeps never takes
// the connection the code under test needs.
let holderDb: Kysely<Database>;
let producer: PgBoss;

const POLL = { pollingIntervalSeconds: 0.5 };
const SCRIPT = path.resolve(import.meta.dirname, '../../src/scripts/redriveEmail.ts');
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

beforeAll(async () => {
  priv = await createPrivateDatabase('emailredrive');
  config = loadConfig({
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    LOG_LEVEL: 'silent',
    SUPERVISE_SECONDS: '1',
    JOB_RETRY_BASE_SECONDS: '1',
    JOB_RETRY_MAX_DELAY_SECONDS: '1',
    JOB_RETRY_LIMIT: '3',
    CALL_TIMEOUT_SECONDS: '1',
  });
  db = createDb(priv.url, { max: 8 });
  holderDb = createDb(priv.url, { max: 2 });
  await migrateToLatest(db);
  await installBossSchema(priv.url);
  producer = await createProducerBoss(config);
  await ensureQueues(producer, config);
}, 120_000);

afterAll(async () => {
  await producer.stop({ graceful: false, timeout: 1000 });
  await holderDb.destroy();
  await db.destroy();
  await priv.drop();
}, 120_000);

// What a test started and must end whatever happened: a worker.
const cleanups: (() => Promise<void> | void)[] = [];
let baseline: Baseline | undefined;

beforeEach(async () => {
  await resetDb(db);
  await sql`delete from pgboss.job`.execute(db);
  baseline = undefined;
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  if (baseline) await assertInvariants(db, baseline);
});

// ---- helpers -----------------------------------------------------------------------------------------

// A paid order with its succeeded attempt and one confirmation notification in the given state.
// By default the row looks like one that failed for a while (24 attempts, a last error), unless it
// is `sent`. The invariant baseline is taken once every row exists.
async function notificationFixture(
  status: 'dead' | 'queued' | 'sent' = 'dead',
  o: { attempts?: number; lastError?: NotificationError | null } = {},
) {
  const customer = await makeCustomer(db);
  const product = await makeProduct(db, { inStock: 500 });
  const order = await makeOrder(db, {
    customer,
    lines: [{ product, quantity: 1 }],
    paymentStatus: 'paid',
  });
  await makeAttempt(db, order, { status: 'succeeded' });
  const notification = await makeNotification(db, order, {
    status,
    attempts: o.attempts ?? (status === 'sent' ? 1 : 24),
    lastError:
      o.lastError !== undefined
        ? o.lastError
        : status === 'sent'
          ? null
          : { class: 'transient', smtpCode: 451, text: 'try again later' },
  });
  baseline = await captureBaseline(db);
  return { customer, order, notification };
}

const notificationRow = (id: string) =>
  db.selectFrom('email_notifications').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const eventsOf = (orderId: string) =>
  db
    .selectFrom('order_events')
    .select(['type', 'actor', 'data'])
    .where('order_id', '=', orderId)
    .orderBy('id')
    .execute();

const orderStatuses = async (id: string) => {
  const row = await db
    .selectFrom('orders')
    .select(['payment_status', 'order_status'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return { payment: row.payment_status, order: row.order_status };
};

type JobRow = { id: string; state: string; data: Record<string, unknown> };

async function jobsIn(queue: QueueName): Promise<JobRow[]> {
  const { rows } = await sql<JobRow>`
    select id, state::text as state, data from pgboss.job
    where name = ${queue} order by created_on, id`.execute(db);
  return rows;
}

const confirmationData = (n: NotificationRow) => ({ notificationId: n.id, orderId: n.order_id });

const deps = () => ({ db, boss: producer });

// The shared shape of a producer that cannot queue the job: `send` answers null (what pg-boss does
// when it writes no row) or throws. Everything else goes to the real producer.
function failingProducer(mode: 'null' | 'throw'): PgBoss {
  return new Proxy(producer, {
    get(target, prop) {
      if (prop === 'send') {
        return (name: string, data: object, options: SendOptions) => {
          if (name !== QUEUES.email) return target.send(name, data, options);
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

// Holds the order's row lock in a transaction of its own while `body` runs, and ends it whatever
// happened: an assertion that fails must not leave the lock held, or the next test's reset would wait
// on it and the whole file would hang instead of failing.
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

// A call that a test starts and awaits later: a rejection that arrives while the test is still
// waiting on the lock must not count as unhandled.
function started<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

// Polls until `check` returns something other than false or undefined, with a deadline.
async function eventually<T>(
  check: () => Promise<T | false | undefined> | T | false | undefined,
  what: string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not reached within ${timeoutMs} ms`);
    await sleep(100);
  }
}

// A sender that remembers every message it was handed, the failed attempts included, and delegates
// to a fake that fails or succeeds as the test says.
function recordingSender() {
  const inner = new FakeEmailSender();
  const attempted: EmailMessage[] = [];
  const sender: EmailSender = {
    async send(message: EmailMessage) {
      attempted.push({ ...message });
      await inner.send(message);
    },
  };
  return { inner, attempted, sender };
}

// What a nodemailer refusal looks like.
const smtpError = (responseCode: number, reply: string): Error =>
  Object.assign(new Error(`Command failed: ${reply}`), {
    code: 'EENVELOPE',
    response: reply,
    responseCode,
  });

// A real worker on the private database with the two email entries registered. Stopped by the
// test's cleanup.
async function startWorker(email: EmailSender): Promise<PgBoss> {
  const boss = await createWorkerBoss(config);
  cleanups.push(() => boss.stop({ graceful: false, timeout: 1000 }));
  await registerHandlers(
    boss,
    [
      { ...emailEntry, work: POLL },
      { ...emailDlqEntry, work: POLL },
    ],
    { db, config, log: pino({ level: 'silent' }), email, refund: new ScriptedRefundProvider() },
  );
  return boss;
}

type Ran = { code: number; stdout: string; stderr: string; output: string };

// Runs a command to its end in a child process that sees only the variables passed here and PATH
// (and HOME, which npm wants). A process that does not end within a minute is killed and fails the
// test with what it printed.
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

const scriptEnv = (databaseUrl = priv.url): Record<string, string> => ({
  DATABASE_URL: databaseUrl,
  PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
  LOG_LEVEL: 'silent',
});

const runScript = (args: string[], env = scriptEnv()) =>
  run(process.execPath, [SCRIPT, ...args], env);

// ---- redriveEmail, at function level ------------------------------------------------------------------

describe('I14, re-drive (function level): redriveEmail', () => {
  it('turns a dead notification into a queued one with a fresh budget, one event and one new job', async () => {
    const { order, notification } = await notificationFixture('dead');
    const before = await notificationRow(notification.id);
    const orderBefore = await orderStatuses(order.id);
    expect(before.status).toBe('dead');
    expect(before.attempts).toBe(24);
    expect(before.last_error).not.toBeNull();

    expect(await redriveEmail(deps(), notification.id)).toBe('redriven');

    // Everything but the three fields the re-drive resets is as it was: the address, the kind, the
    // order, the creation time, no send time and no message id yet.
    expect(await notificationRow(notification.id)).toEqual({
      ...before,
      status: 'queued',
      attempts: 0,
      last_error: null,
    });
    expect(await eventsOf(order.id)).toEqual([
      { type: 'email_redriven', actor: 'system', data: { notificationId: notification.id } },
    ]);
    const jobs = await jobsIn(QUEUES.email);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.state).toBe('created');
    expect(jobs[0]?.data).toEqual(confirmationData(notification));
    expect(await orderStatuses(order.id)).toEqual(orderBefore);
  });

  it.each(['queued', 'sent'] as const)(
    'does nothing for a %s notification: no event, no job, the row as it was',
    async (status) => {
      const { order, notification } = await notificationFixture(status);
      const before = await notificationRow(notification.id);

      expect(await redriveEmail(deps(), notification.id)).toBe('not_dead');

      expect(await notificationRow(notification.id)).toEqual(before);
      expect(await eventsOf(order.id)).toEqual([]);
      expect(await jobsIn(QUEUES.email)).toEqual([]);
    },
  );

  it('answers not_found for an id that is no notification and changes nothing', async () => {
    const { order, notification } = await notificationFixture('dead');
    const before = await notificationRow(notification.id);

    expect(await redriveEmail(deps(), randomUUID())).toBe('not_found');

    expect(await notificationRow(notification.id)).toEqual(before);
    expect(await eventsOf(order.id)).toEqual([]);
    expect(await jobsIn(QUEUES.email)).toEqual([]);
  });

  it('two re-drives at once, queued behind the order lock, give one redriven, one not_dead and one job', async () => {
    const { order, notification } = await notificationFixture('dead');
    let results: string[] = [];

    await whileOrderIsLocked(order.id, async (_held, commit) => {
      const first = started(redriveEmail(deps(), notification.id));
      const second = started(redriveEmail(deps(), notification.id));
      // Both are queued on the order lock the holder has: neither can decide before the other.
      await waitForLockWait(db, { minWaiters: 2 });
      await commit();
      results = await Promise.all([first, second]);
    });

    expect([...results].sort()).toEqual(['not_dead', 'redriven']);
    expect((await notificationRow(notification.id)).status).toBe('queued');
    expect(await eventsOf(order.id)).toHaveLength(1);
    expect(await jobsIn(QUEUES.email)).toHaveLength(1);
  });

  it('locks the order before it touches the notification row, so a writer that holds the order and wants the row never deadlocks with it', async () => {
    // The lock order of design section 6: the order first, then its rows. A re-drive that wrote the
    // notification row first would hold it while it waits for the order (its event row needs the
    // order), and a writer that holds the order and wants that row would wait for it in turn.
    const { order, notification } = await notificationFixture('dead');
    let waiting: Promise<string> | undefined;

    await whileOrderIsLocked(order.id, async (held, commit) => {
      waiting = started(redriveEmail(deps(), notification.id));
      await waitForLockWait(db);
      // What a handler's own write does: it holds the order and writes the row. It must not have to
      // wait for the re-drive, which is still queued on the order.
      await held
        .updateTable('email_notifications')
        .set({ attempts: 24 })
        .where('id', '=', notification.id)
        .execute();
      await commit();
    });

    expect(await waiting).toBe('redriven');
    expect((await notificationRow(notification.id)).status).toBe('queued');
    expect(await jobsIn(QUEUES.email)).toHaveLength(1);
  });

  it('keeps no job when the commit itself fails: the job and the reset stand or fall together', async () => {
    const { order, notification } = await notificationFixture('dead');
    const before = await notificationRow(notification.id);
    await sql`
      create function refuse_redrive() returns trigger language plpgsql as $$
      begin
        raise exception 'redrive refused at commit';
      end $$`.execute(db);
    await sql`
      create constraint trigger refuse_redrive_at_commit
      after update on email_notifications
      deferrable initially deferred
      for each row execute function refuse_redrive()`.execute(db);
    try {
      await expect(redriveEmail(deps(), notification.id)).rejects.toThrow(
        /redrive refused at commit/,
      );
      expect(await notificationRow(notification.id)).toEqual(before);
      expect(await eventsOf(order.id)).toEqual([]);
      // A job written outside the re-drive's transaction would still be here.
      expect(await jobsIn(QUEUES.email)).toEqual([]);
    } finally {
      await sql`drop trigger refuse_redrive_at_commit on email_notifications`.execute(db);
      await sql`drop function refuse_redrive()`.execute(db);
    }

    // Nothing of the failed try is left: the same command, run again, goes through.
    expect(await redriveEmail(deps(), notification.id)).toBe('redriven');
    expect(await jobsIn(QUEUES.email)).toHaveLength(1);
  });

  it.each([
    ['resolves null', 'null', /no job was written to email\.order-confirmation/],
    ['throws', 'throw', /the job producer is unavailable/],
  ] as const)(
    'a send() that %s leaves the notification dead: the transaction aborts',
    async (_name, mode, message) => {
      const { order, notification } = await notificationFixture('dead');
      const before = await notificationRow(notification.id);

      await expect(
        redriveEmail({ db, boss: failingProducer(mode) }, notification.id),
      ).rejects.toThrow(message);

      expect(await notificationRow(notification.id)).toEqual(before);
      expect(await eventsOf(order.id)).toEqual([]);
      expect(await jobsIn(QUEUES.email)).toEqual([]);
    },
  );
});

// ---- the whole way ------------------------------------------------------------------------------------

describe('I14, re-drive (end to end): a dead notification is worked again by the real handler', () => {
  it('a permanent refusal makes it dead, the re-drive queues it, and the handler sends it once with the same Message-ID', async () => {
    // What the payment transaction leaves: a queued notification with no failed attempt yet.
    const { customer, order, notification } = await notificationFixture('queued', {
      attempts: 0,
      lastError: null,
    });
    const { inner, attempted, sender } = recordingSender();
    inner.failNext(1, smtpError(550, '550 5.1.1 mailbox unavailable'));
    await startWorker(sender);
    await db
      .transaction()
      .execute((trx) => enqueue(producer, trx, QUEUES.email, confirmationData(notification)));

    await eventually(
      async () => (await notificationRow(notification.id)).status === 'dead' || undefined,
      'the notification to become dead',
    );
    expect(attempted).toHaveLength(1);
    expect(inner.sent).toHaveLength(0);

    expect(await redriveEmail(deps(), notification.id)).toBe('redriven');
    await eventually(
      async () => (await notificationRow(notification.id)).status === 'sent' || undefined,
      'the re-driven notification to be sent',
    );

    // Sent once, to the address the order was made with, under the id the first attempt carried.
    expect(inner.sent).toHaveLength(1);
    expect(attempted).toHaveLength(2);
    expect(attempted[0]?.messageId).toBe(messageIdFor(order.id));
    expect(attempted[1]?.messageId).toBe(attempted[0]?.messageId);
    expect(attempted.map((m) => m.to)).toEqual([customer.email, customer.email]);

    const row = await notificationRow(notification.id);
    expect(row.status).toBe('sent');
    expect(row.attempts).toBe(1);
    expect(row.last_error).toBeNull();
    expect(row.message_id).toBe(messageIdFor(order.id));
    expect(row.sent_at).not.toBeNull();
    expect(row.to_email).toBe(customer.email);

    expect((await eventsOf(order.id)).map((e) => e.type)).toEqual([
      'email_dead',
      'email_redriven',
      'email_sent',
    ]);
    const jobs = await jobsIn(QUEUES.email);
    expect(jobs.map((j) => j.state)).toEqual(['completed', 'completed']);
    expect(await orderStatuses(order.id)).toEqual({ payment: 'paid', order: 'confirmed' });
  });
});

// ---- the command --------------------------------------------------------------------------------------

describe('I14, re-drive (the command): npm run email:redrive -- <notificationId>', () => {
  it('prints redriven and exits 0 for a dead notification, which is then queued with one job', async () => {
    const { customer, notification } = await notificationFixture('dead');

    const ran = await runScript([notification.id]);

    expect(ran.code).toBe(0);
    expect(ran.stdout).toBe(`redriven ${notification.id}\n`);
    expect(ran.stderr).toBe('');
    expect(ran.output).not.toContain(customer.email);
    expect((await notificationRow(notification.id)).status).toBe('queued');
    expect(await jobsIn(QUEUES.email)).toHaveLength(1);
  });

  it('exits 1 and says not_dead for a sent notification, and changes nothing', async () => {
    const { customer, order, notification } = await notificationFixture('sent');
    const before = await notificationRow(notification.id);

    const ran = await runScript([notification.id]);

    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe('');
    expect(ran.stderr).toMatch(new RegExp(`^not_dead ${notification.id}\\b.*\\n$`));
    expect(ran.output).not.toContain(customer.email);
    expect(await notificationRow(notification.id)).toEqual(before);
    expect(await eventsOf(order.id)).toEqual([]);
    expect(await jobsIn(QUEUES.email)).toEqual([]);
  });

  it('exits 1 and says not_found for an id that is no notification', async () => {
    await notificationFixture('dead');
    const unknown = randomUUID();

    const ran = await runScript([unknown]);

    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe('');
    expect(ran.stderr).toMatch(new RegExp(`^not_found ${unknown}\\b.*\\n$`));
    expect(await jobsIn(QUEUES.email)).toEqual([]);
  });

  it.each([
    ['an argument that is not a UUID', ['not-a-uuid']],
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
      expect(ran.stderr).toMatch(/^usage: npm run email:redrive -- <notificationId>/);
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
    // The server's own message names the user it refused; the output must not.
    const url = new URL(priv.url);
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
    const { customer, notification } = await notificationFixture('dead');

    const ran = await run(
      'npm',
      ['run', 'email:redrive', '--', notification.id],
      { ...scriptEnv(), HOME: process.env.HOME ?? '' },
      REPO_ROOT,
    );

    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain(`redriven ${notification.id}`);
    expect(ran.output).not.toContain(customer.email);
    expect((await notificationRow(notification.id)).status).toBe('queued');
    expect(await jobsIn(QUEUES.email)).toHaveLength(1);
  });

  it('hands an argument that looks like an npm flag to the script, which refuses it', async () => {
    // Without the `--` in the root script, npm would take `--version` for its own flag.
    const ran = await run(
      'npm',
      ['run', 'email:redrive', '--', '--version'],
      { ...scriptEnv(), HOME: process.env.HOME ?? '' },
      REPO_ROOT,
    );

    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain('usage: npm run email:redrive -- <notificationId>');
  });
});
