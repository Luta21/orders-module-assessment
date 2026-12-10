import { execFile } from 'node:child_process';
import path from 'node:path';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/index.ts';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import { loadSeedLayers, seedDatabase } from '../../src/db/seed.ts';
import type { Database } from '../../src/db/types.ts';
import { DemoError, runDemoOrders } from '../../src/demo/demoOrders.ts';
import { createProducerBoss, ensureQueues, installBossSchema } from '../../src/jobs/boss.ts';
import { TEST_WEBHOOK_SECRET } from '../support/env.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import type { Mailpit } from '../support/mailpit.ts';
import { startMailpit } from '../support/mailpit.ts';
import { createPrivateDatabase, type PrivateDatabase } from '../support/privateDb.ts';
import { freePort, spawnProcess, type SpawnedProcess } from '../support/procs.ts';

// Demo orders (design section 12.1): `npm run demo:orders` makes one order in each state worth looking
// at, through the public API, on a freshly seeded shop. The shop here is real: a private database
// seeded with both layers, the real API and worker as processes, and a real Mailpit. The command is
// run as a process too, exactly as `npm run demo:orders` runs it, and what it leaves behind is read
// back from the database and from Mailpit. The totals are hand-checked against the seed prices (the
// rule of design section 7: discount per line, then VAT once, half up):
//   ORD-100001  Sofa 49900 + Laptop 89900 GBP, FURN15 takes 15% of the Sofa only (7485): 132315,
//               VAT 20% = 26463, total 158778.
//   ORD-100002  2 x Headphones 14900 EUR = 29800, ELEC5 5% = 1490, 28310 + VAT 23% (6511.3 -> 6511)
//               = 34821.
//   ORD-100003  3 x Notebook 599 GBP = 1797 + VAT 20% (359.4 -> 359) = 2156.
//   ORD-100004  2 x Notebook 599 GBP for an Irish customer: 1198 + VAT 23% (275.54 -> 276) = 1474.
//   ORD-100005  Headphones 14900 EUR + VAT 20% = 17880.
//   ORD-100006  Notebook 599 GBP + VAT 20% (119.8 -> 120) = 719.
//   ORD-100007  4 x Pencil 250 + Notebook 699 EUR = 1699, WELCOME5 5% per line (50 + 35 = 85):
//               1614 + VAT 23% (371.22 -> 371) = 1985.
//   ORD-100008  Notebook 699 EUR + VAT 23% (160.77 -> 161) = 860.
//   ORD-100009  Notebook 599 GBP for an Irish customer: 599 + VAT 23% (137.77 -> 138) = 737.
//   ORD-100010  as ORD-100006: 719.

const SERVER = path.resolve(import.meta.dirname, '../../src/server.ts');
const WORKER = path.resolve(import.meta.dirname, '../../src/worker.ts');
const SCRIPT = path.resolve(import.meta.dirname, '../../src/scripts/demoOrders.ts');
const SEED_DIRS = [
  path.resolve(import.meta.dirname, '../../seed'),
  path.resolve(import.meta.dirname, '../../seed/extra'),
];

let priv: PrivateDatabase;
let db: Kysely<Database>;
let mailpit: Mailpit;
let api: SpawnedProcess;
let worker: SpawnedProcess;
let apiPort: number;
let baseline: Baseline;
let stockBefore: Map<string, number>;

const STOCK_IDS = [
  'prod_armchair',
  'prod_desk',
  'prod_monitor',
  'prod_cable',
  'prod_cushion',
  'prod_sofa',
  'prod_laptop',
  'prod_headphones',
  'prod_notebook',
  'prod_pencil',
];

async function stockNow(): Promise<Map<string, number>> {
  const rows = await db
    .selectFrom('products')
    .select(['id', 'in_stock'])
    .where('id', 'in', STOCK_IDS)
    .execute();
  return new Map(rows.map((row) => [row.id, row.in_stock]));
}

beforeAll(async () => {
  priv = await createPrivateDatabase('demo');
  const config = loadConfig({
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    LOG_LEVEL: 'silent',
  });
  db = createDb(priv.url, { max: 4 });
  await migrateToLatest(db);
  await installBossSchema(priv.url);
  const boss = await createProducerBoss(config);
  try {
    await ensureQueues(boss, config);
  } finally {
    await boss.stop({ graceful: true });
  }
  await seedDatabase(db, await loadSeedLayers(SEED_DIRS));
  baseline = await captureBaseline(db);
  stockBefore = await stockNow();

  mailpit = await startMailpit();
  apiPort = await freePort();
  const env = {
    DATABASE_URL: priv.url,
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    SIMULATOR_ENABLED: 'true',
    REFUND_SIMULATOR_MODE: 'success',
    WEBHOOK_TARGET_URL: `http://127.0.0.1:${String(apiPort)}/api/webhooks/payments`,
    LOG_LEVEL: 'info',
  };
  api = await spawnProcess(SERVER, { ...env, API_PORT: String(apiPort) });
  worker = await spawnProcess(WORKER, {
    ...env,
    SUPERVISE_SECONDS: '1',
    SMTP_HOST: mailpit.smtpHost,
    SMTP_PORT: String(mailpit.smtpPort),
  });
  await api.waitForLog(/api listening/, 20_000);
  await worker.waitForLog(/worker started/, 20_000);
}, 240_000);

afterAll(async () => {
  await Promise.all([api?.stop('SIGKILL'), worker?.stop('SIGKILL')]);
  await db?.destroy();
  await mailpit?.stop();
  await priv?.drop();
}, 120_000);

type Ran = { code: number; stdout: string; stderr: string };

// Runs the command as `npm run demo:orders` does: the entry script as a process, with only the
// variables it needs.
function runCommand(): Promise<Ran> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [SCRIPT],
      {
        env: {
          PATH: process.env.PATH ?? '',
          DATABASE_URL: priv.url,
          PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
          API_PORT: String(apiPort),
          MAILPIT_URL: mailpit.apiUrl,
          LOG_LEVEL: 'silent',
        },
        timeout: 150_000,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ code: 0, stdout, stderr });
        if (typeof error.code === 'number' && !error.killed) {
          return resolve({ code: error.code, stdout, stderr });
        }
        reject(new Error(`the command did not exit on its own:\n${stdout}${stderr}`));
      },
    );
  });
}

const ADDRESS = /[\w.+-]+@[\w-]+\.[\w.-]+/;

async function countOrders(): Promise<number> {
  const { rows } = await sql<{ n: number }>`select count(*)::int as n from orders`.execute(db);
  return rows[0]?.n ?? 0;
}

type Row = {
  ref: string;
  currency: string;
  payment: string;
  status: string;
  total: number;
  coupon: string | null;
  attempts: string | null;
  email: string | null;
  refunds: string | null;
};

async function orderRows(): Promise<Row[]> {
  const { rows } = await sql<Row>`
    select 'ORD-' || o.order_number as ref,
           o.currency,
           o.payment_status as payment,
           o.order_status as status,
           o.total_minor as total,
           o.coupon_code as coupon,
           (select string_agg(a.status::text, ',' order by a.created_at)
              from payment_attempts a where a.order_id = o.id) as attempts,
           (select string_agg(n.status::text, ',')
              from email_notifications n where n.order_id = o.id) as email,
           (select string_agg(r.kind || ':' || r.status, ',')
              from refunds r where r.order_id = o.id) as refunds
    from orders o
    order by o.order_number`.execute(db);
  return rows;
}

describe('demo orders', () => {
  it('stops with a message, and writes nothing, when the API, Mailpit or the seed is missing', async () => {
    const quiet = () => undefined;

    const downPort = await freePort();
    await expect(
      runDemoOrders({
        apiUrl: `http://127.0.0.1:${String(downPort)}`,
        db,
        mailpitUrl: mailpit.apiUrl,
        log: quiet,
      }),
    ).rejects.toThrow(/cannot reach the API.*npm run dev/);

    const noMailpit = await freePort();
    const refusal = await runDemoOrders({
      apiUrl: `http://127.0.0.1:${String(apiPort)}`,
      db,
      mailpitUrl: `http://127.0.0.1:${String(noMailpit)}`,
      log: quiet,
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(DemoError);
    expect((refusal as DemoError).message).toMatch(/cannot reach Mailpit.*MAILPIT_URL/);

    expect(await countOrders()).toBe(0);
  });

  it('creates one order in each state through the API, and leaves the shop consistent', async () => {
    const ran = await runCommand();
    expect(ran.stderr).toBe('');
    expect(ran.code).toBe(0);
    // The output names orders and states, never a customer's address.
    expect(ran.stdout).not.toMatch(ADDRESS);
    expect(ran.stdout).toContain('10 orders created');

    const rows = await orderRows();
    expect(rows).toEqual([
      {
        ref: 'ORD-100001',
        currency: 'GBP',
        payment: 'paid',
        status: 'confirmed',
        total: 158778,
        coupon: 'FURN15',
        attempts: 'succeeded',
        email: 'sent',
        refunds: null,
      },
      {
        ref: 'ORD-100002',
        currency: 'EUR',
        payment: 'paid',
        status: 'confirmed',
        total: 34821,
        coupon: 'ELEC5',
        attempts: 'succeeded',
        email: 'sent',
        refunds: null,
      },
      {
        ref: 'ORD-100003',
        currency: 'GBP',
        payment: 'refunded',
        status: 'refunded',
        total: 2156,
        coupon: null,
        attempts: 'succeeded',
        email: 'sent',
        refunds: 'order:succeeded',
      },
      {
        ref: 'ORD-100004',
        currency: 'GBP',
        payment: 'pending',
        status: 'pending',
        total: 1474,
        coupon: null,
        attempts: null,
        email: null,
        refunds: null,
      },
      {
        ref: 'ORD-100005',
        currency: 'EUR',
        payment: 'pending',
        status: 'pending',
        total: 17880,
        coupon: null,
        attempts: 'initiated',
        email: null,
        refunds: null,
      },
      {
        ref: 'ORD-100006',
        currency: 'GBP',
        payment: 'pending',
        status: 'pending',
        total: 719,
        coupon: null,
        attempts: 'failed',
        email: null,
        refunds: null,
      },
      {
        ref: 'ORD-100007',
        currency: 'EUR',
        payment: 'paid',
        status: 'confirmed',
        total: 1985,
        coupon: 'WELCOME5',
        attempts: 'failed,succeeded',
        email: 'sent',
        refunds: null,
      },
      {
        ref: 'ORD-100008',
        currency: 'EUR',
        payment: 'expired',
        status: 'cancelled',
        total: 860,
        coupon: null,
        attempts: null,
        email: null,
        refunds: null,
      },
      {
        ref: 'ORD-100009',
        currency: 'GBP',
        payment: 'expired',
        status: 'cancelled',
        total: 737,
        coupon: null,
        attempts: 'succeeded_unapplied',
        email: null,
        refunds: 'unapplied_payment:succeeded',
      },
      {
        ref: 'ORD-100010',
        currency: 'GBP',
        payment: 'paid',
        status: 'confirmed',
        total: 719,
        coupon: null,
        attempts: 'succeeded',
        email: 'dead',
        refunds: null,
      },
    ]);

    // Stock: the paid, held and refunded lines move the shop as the rules say, and the five products
    // the demo leaves alone (the Armchair, Desk, Monitor, Cable and Cushion) are exactly as seeded.
    const after = await stockNow();
    const delta = (id: string) => (after.get(id) ?? NaN) - (stockBefore.get(id) ?? NaN);
    expect(delta('prod_sofa')).toBe(-1);
    expect(delta('prod_laptop')).toBe(-1);
    expect(delta('prod_headphones')).toBe(-3); // ORD-100002 (2, paid) and ORD-100005 (1, held)
    expect(delta('prod_notebook')).toBe(-5); // held: ORD-100004 (2), -100006, -100007 and -100010
    expect(delta('prod_pencil')).toBe(-4);
    for (const id of ['prod_armchair', 'prod_desk', 'prod_monitor', 'prod_cable', 'prod_cushion']) {
      expect(delta(id), id).toBe(0);
    }

    // The rules of design section 13 hold: stock equals the seed minus what open and paid orders
    // hold, and every counter equals the seed plus the paid and expired orders of the customer.
    await assertInvariants(db, baseline);

    // Exactly the four orders whose email was sent have a message; the dead one has none.
    const subjects = (await mailpit.messages()).map((message) => message.Subject).sort();
    expect(subjects).toEqual([
      'Order ORD-100001 confirmed',
      'Order ORD-100002 confirmed',
      'Order ORD-100003 confirmed',
      'Order ORD-100007 confirmed',
    ]);

    // Chaos mode was switched on for the dead email only and is off again.
    const chaos = (await (await fetch(`${mailpit.apiUrl}/api/v1/chaos`)).json()) as Record<
      string,
      { Probability: number }
    >;
    for (const [name, trigger] of Object.entries(chaos)) {
      expect(trigger.Probability, name).toBe(0);
    }

    // No customer address reaches a log of either process.
    expect(api.output()).not.toMatch(ADDRESS);
    expect(worker.output()).not.toMatch(ADDRESS);
  }, 180_000);

  it('refuses to run a second time, and changes nothing', async () => {
    const before = await orderRows();
    const ran = await runCommand();
    expect(ran.code).toBe(1);
    expect(ran.stderr).toMatch(/demo orders refused: orders already exist/);
    expect(ran.stdout).toBe('');
    expect(await orderRows()).toEqual(before);
    expect(await countOrders()).toBe(10);
  }, 60_000);
});
