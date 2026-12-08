import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';
import type { Database } from '../../src/db/types.ts';

// I22, part 1 (design sections 6 and 13): the schema applies from an empty database, applying it
// again changes nothing, and every constraint of design section 6 rejects the row that breaks it
// with a stable SQLSTATE and constraint name. The suite runs in a database of its own inside the
// shared Postgres, so it does not depend on what global setup has or has not migrated.

const adminUrl = inject('databaseUrl');
const dbName = `schema_i22_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

let db: Kysely<Database>;
let firstRun: { applied: string[] };

function urlFor(name: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

async function asAdmin(statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  await asAdmin(`create database ${dbName}`);
  db = createDb(urlFor(dbName), { max: 4 });
  firstRun = await migrateToLatest(db);
}, 120_000);

afterAll(async () => {
  await db.destroy();
  await asAdmin(`drop database if exists ${dbName} with (force)`);
}, 120_000);

// ---- helpers -------------------------------------------------------------------------------

type Row = Record<string, unknown>;
type PgError = { code?: string; constraint?: string; column?: string };

let counter = 0;
const next = (): number => ++counter;

// Raw inserts on purpose: a violating row is not something the typed `Database` interface lets
// the tests write, and the tests must not depend on that interface to prove the schema.
async function insert(table: string, row: Row, options: { overridingSystem?: boolean } = {}) {
  const columns = Object.keys(row);
  const overriding = options.overridingSystem ? sql`overriding system value` : sql``;
  const { rows } = await sql<Row>`
    insert into ${sql.table(table)} (${sql.join(columns.map((column) => sql.ref(column)))})
    ${overriding}
    values (${sql.join(columns.map((column) => row[column]))})
    returning *`.execute(db);
  return rows[0] as Row;
}

async function rejection(run: PromiseLike<unknown>): Promise<PgError> {
  try {
    await run;
  } catch (error) {
    return error as PgError;
  }
  throw new Error('expected the statement to be rejected, but it succeeded');
}

async function expectViolation(
  run: PromiseLike<unknown>,
  code: string,
  constraint: string,
): Promise<void> {
  const error = await rejection(run);
  expect({ code: error.code, constraint: error.constraint }).toEqual({ code, constraint });
}

// Deleting a referenced row is refused by ON DELETE RESTRICT (design section 6), whose SQLSTATE is
// restrict_violation (23001). Inserting a row that points at nothing is a foreign_key_violation.
const RESTRICT_VIOLATION = '23001';
const FOREIGN_KEY_VIOLATION = '23503';

const customerRow = (): Row => {
  const id = `c${next()}`;
  return {
    id,
    name: 'Test Customer',
    email: `${id}@example.com`,
    delivery_country: 'GB',
    order_currency: 'GBP',
    completed_orders_count: 0,
    abandoned_orders_count: 0,
  };
};

const productRow = (): Row => ({
  id: `p${next()}`,
  name: 'Test Product',
  short_description: 'A product for a test',
  in_stock: 5,
  allow_selling_when_out_of_stock: false,
  category: 'furniture',
  price_gbp_minor: 1000,
  price_eur_minor: 1200,
});

const orderRow = (customerId: string): Row => ({
  customer_id: customerId,
  customer_email: 'buyer@example.com',
  delivery_country: 'GB',
  currency: 'GBP',
  order_status: 'pending',
  payment_status: 'pending',
  subtotal_net_minor: 10_000,
  discount_minor: 0,
  net_total_minor: 10_000,
  vat_rate_bps: 2000,
  vat_minor: 2000,
  total_minor: 12_000,
  expires_at: '2030-01-01T00:00:00Z',
});

const customer = async (over: Row = {}) =>
  String((await insert('customers', { ...customerRow(), ...over })).id);
const product = async (over: Row = {}) =>
  String((await insert('products', { ...productRow(), ...over })).id);

async function order(over: Row = {}): Promise<string> {
  const customerId = await customer();
  return String((await insert('orders', { ...orderRow(customerId), ...over })).id);
}

const lineRow = (orderId: string, productId: string): Row => ({
  order_id: orderId,
  product_id: productId,
  product_name: 'Test Product',
  category: 'furniture',
  quantity: 2,
  unit_net_minor: 1000,
  line_net_minor: 2000,
  line_discount_minor: 0,
});

const attemptRow = (orderId: string): Row => ({
  order_id: orderId,
  provider: 'simulator',
  provider_reference: `ref-${next()}`,
  status: 'initiated',
  amount_minor: 12_000,
  currency: 'GBP',
});

// A paid order with its one succeeded attempt, the starting point of every refund case.
async function paidOrder(): Promise<{ orderId: string; attemptId: string }> {
  const orderId = await order({ order_status: 'confirmed', payment_status: 'paid' });
  const attempt = await insert('payment_attempts', { ...attemptRow(orderId), status: 'succeeded' });
  return { orderId, attemptId: String(attempt.id) };
}

const refundRow = (orderId: string, attemptId: string): Row => ({
  order_id: orderId,
  kind: 'order',
  attempt_id: attemptId,
  amount_minor: 12_000,
  currency: 'GBP',
  status: 'requested',
});

// ---- the migration run ---------------------------------------------------------------------

describe('migrations', () => {
  it('apply the five files to an empty database, and a second run applies nothing', async () => {
    expect(firstRun.applied).toEqual([
      '0001_customers_catalog',
      '0002_orders',
      '0003_payments_refunds',
      '0004_notifications_events',
      '0005_idempotency_webhooks_simulator',
    ]);
    expect(await migrateToLatest(db)).toEqual({ applied: [] });
  });

  it('create the tables of design section 6 and no others', async () => {
    const { rows } = await sql<{ tablename: string }>`
      select tablename from pg_tables
      where schemaname = 'public' and left(tablename, 7) <> 'kysely_'
      order by tablename`.execute(db);
    expect(rows.map((row) => row.tablename)).toEqual([
      'customers',
      'discount_coupons',
      'email_notifications',
      'idempotency_keys',
      'order_events',
      'order_lines',
      'orders',
      'payment_attempts',
      'products',
      'refunds',
      'simulator_decisions',
      'webhook_events',
    ]);
  });

  it('create the indexes the flows rely on, the sweeper one as a partial index', async () => {
    const { rows } = await sql<{ indexname: string; indexdef: string }>`
      select indexname, indexdef from pg_indexes where schemaname = 'public'`.execute(db);
    const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]));
    for (const name of [
      'customers_email_uq',
      'discount_coupons_customer_code_uq',
      'orders_order_number_uq',
      'orders_customer_order_number_idx',
      'orders_pending_expires_at_idx',
      'order_lines_order_product_uq',
      'payment_attempts_provider_reference_uq',
      'payment_attempts_one_initiated_uq',
      'payment_attempts_one_succeeded_uq',
      'payment_attempts_order_id_idx',
      'refunds_one_order_refund_uq',
      'refunds_one_unapplied_attempt_uq',
      'refunds_order_id_idx',
      'email_notifications_order_kind_uq',
      'order_events_order_id_id_idx',
      'idempotency_keys_created_at_idx',
      'webhook_events_received_at_idx',
    ]) {
      expect(byName.has(name), `index ${name}`).toBe(true);
    }
    expect(byName.get('orders_pending_expires_at_idx')).toContain("payment_status = 'pending'");
    expect(byName.get('customers_email_uq')).toContain('lower(email)');
    expect(byName.get('orders_customer_order_number_idx')).toContain('order_number DESC');
  });

  it('number orders from 100001', async () => {
    const { rows } = await sql<{ identity_start: string; identity_generation: string }>`
      select identity_start, identity_generation from information_schema.columns
      where table_name = 'orders' and column_name = 'order_number'`.execute(db);
    expect(rows[0]).toEqual({ identity_start: '100001', identity_generation: 'ALWAYS' });

    // This is the first order the file inserts, so it takes the first number.
    const customerId = await customer();
    const first = await insert('orders', orderRow(customerId));
    expect(first.order_number).toBe(100_001);
    const second = await insert('orders', orderRow(customerId));
    expect(second.order_number).toBe(100_002);
  });
});

// ---- constraints, table by table -----------------------------------------------------------

describe('customers', () => {
  it.each([
    [
      'delivery_country outside GB and IE',
      { delivery_country: 'FR' },
      'customers_delivery_country_chk',
    ],
    [
      'order_currency outside GBP and EUR',
      { order_currency: 'USD' },
      'customers_order_currency_chk',
    ],
    [
      'negative completed_orders_count',
      { completed_orders_count: -1 },
      'customers_completed_orders_count_chk',
    ],
    [
      'negative abandoned_orders_count',
      { abandoned_orders_count: -1 },
      'customers_abandoned_orders_count_chk',
    ],
  ])('rejects %s', async (_name, over, constraint) => {
    await expectViolation(insert('customers', { ...customerRow(), ...over }), '23514', constraint);
  });

  it('rejects a second email that differs only in case', async () => {
    await insert('customers', { ...customerRow(), email: 'Mixed.Case@Example.com' });
    await expectViolation(
      insert('customers', { ...customerRow(), email: 'mixed.case@example.COM' }),
      '23505',
      'customers_email_uq',
    );
  });
});

describe('discount_coupons', () => {
  const couponRow = (customerId: string): Row => ({
    customer_id: customerId,
    code: `CODE${next()}`,
    expired: false,
    discount_bps: 1000,
    category: null,
  });

  it.each([
    [
      'a category outside furniture and electronics',
      { category: 'toys' },
      'discount_coupons_category_chk',
    ],
    ['0 basis points', { discount_bps: 0 }, 'discount_coupons_discount_bps_chk'],
    [
      '10000 basis points (a 100% coupon)',
      { discount_bps: 10_000 },
      'discount_coupons_discount_bps_chk',
    ],
  ])('rejects %s', async (_name, over, constraint) => {
    const customerId = await customer();
    await expectViolation(
      insert('discount_coupons', { ...couponRow(customerId), ...over }),
      '23514',
      constraint,
    );
  });

  it('accepts 1 and 9999 basis points, with and without a category', async () => {
    const customerId = await customer();
    await insert('discount_coupons', { ...couponRow(customerId), discount_bps: 1 });
    await insert('discount_coupons', {
      ...couponRow(customerId),
      discount_bps: 9999,
      category: 'electronics',
    });
  });

  it('rejects the same code for one customer in a different case, but not for another customer', async () => {
    const customerId = await customer();
    await insert('discount_coupons', { ...couponRow(customerId), code: 'SAVE10' });
    await expectViolation(
      insert('discount_coupons', { ...couponRow(customerId), code: 'save10' }),
      '23505',
      'discount_coupons_customer_code_uq',
    );
    await insert('discount_coupons', { ...couponRow(await customer()), code: 'SAVE10' });
  });
});

describe('products', () => {
  it.each([
    ['a GBP price of 0', { price_gbp_minor: 0 }, 'products_price_gbp_minor_chk'],
    ['a GBP price over 500000', { price_gbp_minor: 500_001 }, 'products_price_gbp_minor_chk'],
    ['an EUR price of 0', { price_eur_minor: 0 }, 'products_price_eur_minor_chk'],
    ['an EUR price over 500000', { price_eur_minor: 500_001 }, 'products_price_eur_minor_chk'],
    ['negative stock when backorder is off', { in_stock: -1 }, 'products_in_stock_chk'],
  ])('rejects %s', async (_name, over, constraint) => {
    await expectViolation(insert('products', { ...productRow(), ...over }), '23514', constraint);
  });

  it('accepts negative stock when backorder is on, a missing price, a missing category and the price cap', async () => {
    await insert('products', {
      ...productRow(),
      in_stock: -3,
      allow_selling_when_out_of_stock: true,
    });
    await insert('products', { ...productRow(), price_gbp_minor: null });
    await insert('products', { ...productRow(), price_eur_minor: null, category: null });
    await insert('products', {
      ...productRow(),
      price_gbp_minor: 500_000,
      price_eur_minor: 500_000,
    });
  });
});

describe('orders', () => {
  it.each([
    ['(pending, confirmed)', { payment_status: 'pending', order_status: 'confirmed' }],
    ['(paid, pending)', { payment_status: 'paid', order_status: 'pending' }],
    ['(expired, confirmed)', { payment_status: 'expired', order_status: 'confirmed' }],
    ['(refunded, confirmed)', { payment_status: 'refunded', order_status: 'confirmed' }],
    ['an unknown order_status', { order_status: 'shipped' }],
  ])('rejects the status pair %s', async (_name, over) => {
    await expectViolation(order(over), '23514', 'orders_status_pair_chk');
  });

  it('accepts each of the five allowed status pairs', async () => {
    for (const [paymentStatus, orderStatus] of [
      ['pending', 'pending'],
      ['paid', 'confirmed'],
      ['expired', 'cancelled'],
      ['refund_pending', 'confirmed'],
      ['refunded', 'refunded'],
    ] as const) {
      await order({ payment_status: paymentStatus, order_status: orderStatus });
    }
  });

  it('rejects a net total that is not subtotal minus discount', async () => {
    // Consistent with the total, so only the net rule is broken.
    await expectViolation(
      order({ net_total_minor: 9999, total_minor: 11_999 }),
      '23514',
      'orders_net_total_chk',
    );
  });

  it('rejects a total that is not net plus VAT', async () => {
    await expectViolation(order({ total_minor: 12_001 }), '23514', 'orders_total_chk');
  });

  it('rejects a total of zero', async () => {
    await expectViolation(
      order({
        subtotal_net_minor: 100,
        discount_minor: 100,
        net_total_minor: 0,
        vat_minor: 0,
        total_minor: 0,
      }),
      '23514',
      'orders_total_positive_chk',
    );
  });

  it('rejects a negative VAT amount and a discount above the subtotal', async () => {
    await expectViolation(
      order({ vat_minor: -100, total_minor: 9900 }),
      '23514',
      'orders_amounts_chk',
    );
    await expectViolation(
      order({
        discount_minor: 10_001,
        net_total_minor: -1,
        vat_minor: 20_000,
        total_minor: 19_999,
      }),
      '23514',
      'orders_amounts_chk',
    );
  });

  it('rejects a delivery country outside GB and IE, and a currency outside GBP and EUR', async () => {
    await expectViolation(
      order({ delivery_country: 'FR' }),
      '23514',
      'orders_delivery_country_chk',
    );
    await expectViolation(order({ currency: 'USD' }), '23514', 'orders_currency_chk');
  });

  it('rejects an amount beyond the integer column', async () => {
    const error = await rejection(order({ total_minor: 2_147_483_648 }));
    expect(error.code).toBe('22003');
  });

  it('rejects a duplicate order number', async () => {
    const customerId = await customer();
    const existing = await insert('orders', orderRow(customerId));
    await expectViolation(
      insert(
        'orders',
        { ...orderRow(customerId), order_number: existing.order_number },
        { overridingSystem: true },
      ),
      '23505',
      'orders_order_number_uq',
    );
  });

  it('refuses to number an order by hand without overriding the identity', async () => {
    const customerId = await customer();
    const error = await rejection(insert('orders', { ...orderRow(customerId), order_number: 5 }));
    expect(error.code).toBe('428C9');
  });

  it('refuses an order for a customer that does not exist', async () => {
    await expectViolation(
      insert('orders', orderRow('no-such-customer')),
      FOREIGN_KEY_VIOLATION,
      'orders_customer_id_fk',
    );
  });

  it('refuses to delete a customer that has an order', async () => {
    const customerId = await customer();
    await insert('orders', orderRow(customerId));
    await expectViolation(
      sql`delete from customers where id = ${customerId}`.execute(db),
      RESTRICT_VIOLATION,
      'orders_customer_id_fk',
    );
  });
});

describe('order_lines', () => {
  it.each([0, 100])('rejects a quantity of %i', async (quantity) => {
    const orderId = await order();
    await expectViolation(
      insert('order_lines', {
        ...lineRow(orderId, await product()),
        quantity,
        line_net_minor: 1000 * quantity,
      }),
      '23514',
      'order_lines_quantity_chk',
    );
  });

  it.each([
    ['a unit price over 500000', { quantity: 1, unit_net_minor: 500_001, line_net_minor: 500_001 }],
    ['a unit price of 0', { unit_net_minor: 0, line_net_minor: 0 }],
    ['a line net that is not unit times quantity', { line_net_minor: 1999 }],
    ['a line discount above the line net', { line_discount_minor: 2001 }],
    ['a negative line discount', { line_discount_minor: -1 }],
  ])('rejects %s', async (_name, over) => {
    const orderId = await order();
    await expectViolation(
      insert('order_lines', { ...lineRow(orderId, await product()), ...over }),
      '23514',
      'order_lines_amounts_chk',
    );
  });

  it('rejects the same product twice on one order', async () => {
    const orderId = await order();
    const productId = await product();
    await insert('order_lines', lineRow(orderId, productId));
    await expectViolation(
      insert('order_lines', lineRow(orderId, productId)),
      '23505',
      'order_lines_order_product_uq',
    );
  });

  it('refuses to delete a product that has a line', async () => {
    const orderId = await order();
    const productId = await product();
    await insert('order_lines', lineRow(orderId, productId));
    await expectViolation(
      sql`delete from products where id = ${productId}`.execute(db),
      RESTRICT_VIOLATION,
      'order_lines_product_id_fk',
    );
  });
});

describe('payment_attempts', () => {
  it.each([
    ['an unknown status', { status: 'pending' }, 'payment_attempts_status_chk'],
    ['an amount of 0', { amount_minor: 0 }, 'payment_attempts_amount_minor_chk'],
    ['a currency outside GBP and EUR', { currency: 'USD' }, 'payment_attempts_currency_chk'],
  ])('rejects %s', async (_name, over, constraint) => {
    const orderId = await order();
    await expectViolation(
      insert('payment_attempts', { ...attemptRow(orderId), ...over }),
      '23514',
      constraint,
    );
  });

  it('accepts every status of the closed list', async () => {
    const orderId = await order();
    for (const status of ['failed', 'succeeded_unapplied', 'cancelled', 'failed', 'cancelled']) {
      await insert('payment_attempts', { ...attemptRow(orderId), status });
    }
  });

  it('allows one open attempt per order, and a new one once it is closed', async () => {
    const orderId = await order();
    const open = await insert('payment_attempts', attemptRow(orderId));
    await expectViolation(
      insert('payment_attempts', attemptRow(orderId)),
      '23505',
      'payment_attempts_one_initiated_uq',
    );
    await sql`update payment_attempts set status = 'failed' where id = ${String(open.id)}`.execute(
      db,
    );
    await insert('payment_attempts', attemptRow(orderId));
  });

  it('allows one succeeded attempt per order', async () => {
    const orderId = await order();
    await insert('payment_attempts', { ...attemptRow(orderId), status: 'succeeded' });
    await expectViolation(
      insert('payment_attempts', { ...attemptRow(orderId), status: 'succeeded' }),
      '23505',
      'payment_attempts_one_succeeded_uq',
    );
  });

  it('rejects a duplicate provider reference', async () => {
    const orderId = await order();
    const other = await order();
    const first = await insert('payment_attempts', { ...attemptRow(orderId), status: 'failed' });
    await expectViolation(
      insert('payment_attempts', {
        ...attemptRow(other),
        provider_reference: first.provider_reference,
      }),
      '23505',
      'payment_attempts_provider_reference_uq',
    );
  });
});

describe('refunds', () => {
  it.each([
    ['an unknown kind', { kind: 'partial' }, 'refunds_kind_chk'],
    ['an unknown status', { status: 'pending' }, 'refunds_status_chk'],
    ['an amount of 0', { amount_minor: 0 }, 'refunds_amount_minor_chk'],
    ['a currency outside GBP and EUR', { currency: 'USD' }, 'refunds_currency_chk'],
  ])('rejects %s', async (_name, over, constraint) => {
    const { orderId, attemptId } = await paidOrder();
    await expectViolation(
      insert('refunds', { ...refundRow(orderId, attemptId), ...over }),
      '23514',
      constraint,
    );
  });

  it('rejects a refund with no attempt', async () => {
    const { orderId } = await paidOrder();
    const error = await rejection(
      insert('refunds', { ...refundRow(orderId, ''), attempt_id: null }),
    );
    expect({ code: error.code, column: error.column }).toEqual({
      code: '23502',
      column: 'attempt_id',
    });
  });

  it('allows one live order refund per order, and a new one after a failed one', async () => {
    const { orderId, attemptId } = await paidOrder();
    const first = await insert('refunds', refundRow(orderId, attemptId));
    await expectViolation(
      insert('refunds', refundRow(orderId, attemptId)),
      '23505',
      'refunds_one_order_refund_uq',
    );
    await sql`update refunds set status = 'succeeded' where id = ${String(first.id)}`.execute(db);
    await expectViolation(
      insert('refunds', refundRow(orderId, attemptId)),
      '23505',
      'refunds_one_order_refund_uq',
    );

    const retried = await paidOrder();
    const declined = await insert('refunds', {
      ...refundRow(retried.orderId, retried.attemptId),
      status: 'failed',
    });
    expect(declined.status).toBe('failed');
    await insert('refunds', refundRow(retried.orderId, retried.attemptId));
  });

  it('allows one unapplied-payment refund per attempt', async () => {
    const { orderId, attemptId } = await paidOrder();
    const unapplied = { ...refundRow(orderId, attemptId), kind: 'unapplied_payment' };
    await insert('refunds', unapplied);
    await expectViolation(
      insert('refunds', unapplied),
      '23505',
      'refunds_one_unapplied_attempt_uq',
    );
  });

  it('lets an unresolved flag stand only on a requested refund or a declined unapplied-payment refund', async () => {
    const { orderId, attemptId } = await paidOrder();
    const flagged = '2030-01-01T00:00:00Z';
    await expectViolation(
      insert('refunds', {
        ...refundRow(orderId, attemptId),
        status: 'succeeded',
        unresolved_at: flagged,
      }),
      '23514',
      'refunds_unresolved_chk',
    );
    await expectViolation(
      insert('refunds', {
        ...refundRow(orderId, attemptId),
        status: 'failed',
        unresolved_at: flagged,
      }),
      '23514',
      'refunds_unresolved_chk',
    );

    await insert('refunds', { ...refundRow(orderId, attemptId), unresolved_at: flagged });
    const other = await paidOrder();
    await insert('refunds', {
      ...refundRow(other.orderId, other.attemptId),
      kind: 'unapplied_payment',
      status: 'failed',
      unresolved_at: flagged,
    });
  });
});

describe('email_notifications', () => {
  const notificationRow = (orderId: string): Row => ({
    order_id: orderId,
    kind: 'order_confirmation',
    to_email: 'buyer@example.com',
    status: 'queued',
  });

  it('rejects an unknown status', async () => {
    const orderId = await order();
    await expectViolation(
      insert('email_notifications', { ...notificationRow(orderId), status: 'failed' }),
      '23514',
      'email_notifications_status_chk',
    );
  });

  it('rejects a negative attempts counter', async () => {
    const orderId = await order();
    await expectViolation(
      insert('email_notifications', { ...notificationRow(orderId), attempts: -1 }),
      '23514',
      'email_notifications_attempts_chk',
    );
  });

  it('rejects a second notification of one kind for one order', async () => {
    const orderId = await order();
    const first = await insert('email_notifications', notificationRow(orderId));
    expect(first.attempts).toBe(0);
    await expectViolation(
      insert('email_notifications', notificationRow(orderId)),
      '23505',
      'email_notifications_order_kind_uq',
    );
  });
});

describe('order_events', () => {
  it('numbers events in the order they were written, and stores structured data', async () => {
    const orderId = await order();
    const row = (type: string) => ({
      order_id: orderId,
      type,
      actor: 'system',
      data: JSON.stringify({ amountMinor: 12_000 }),
    });
    const first = await insert('order_events', row('order_created'));
    const second = await insert('order_events', row('payment_attempt_started'));
    expect(BigInt(String(second.id))).toBeGreaterThan(BigInt(String(first.id)));
    expect(first.data).toEqual({ amountMinor: 12_000 });
  });
});

describe('idempotency_keys, webhook_events and simulator_decisions', () => {
  it('reject a duplicate primary key', async () => {
    const key = { scope: 'order.create:c1', key: randomUUID(), request_hash: 'abc' };
    await insert('idempotency_keys', key);
    await expectViolation(insert('idempotency_keys', key), '23505', 'idempotency_keys_pkey');

    const event = { provider: 'simulator', event_id: randomUUID() };
    await insert('webhook_events', event);
    await expectViolation(insert('webhook_events', event), '23505', 'webhook_events_pkey');

    const decision = {
      provider_reference: `ref-${next()}`,
      decision: 'approve',
      event_id: randomUUID(),
    };
    await insert('simulator_decisions', decision);
    await expectViolation(
      insert('simulator_decisions', decision),
      '23505',
      'simulator_decisions_pkey',
    );
  });

  it('link an idempotency key to the order it created, and keep that order from being deleted', async () => {
    const orderId = await order();
    await insert('idempotency_keys', {
      scope: 'order.create:c2',
      key: randomUUID(),
      request_hash: 'def',
      order_id: orderId,
    });
    await expectViolation(
      sql`delete from orders where id = ${orderId}`.execute(db),
      RESTRICT_VIOLATION,
      'idempotency_keys_order_id_fk',
    );
  });
});

// ---- the largest legal cart ----------------------------------------------------------------

describe('the largest legal cart', () => {
  it('fits the integer columns: 20 lines of 99 at 500,000 minor units with 23% VAT', async () => {
    const customerId = await customer({ delivery_country: 'IE', order_currency: 'EUR' });
    const orderId = String(
      (
        await insert('orders', {
          ...orderRow(customerId),
          delivery_country: 'IE',
          currency: 'EUR',
          subtotal_net_minor: 990_000_000,
          discount_minor: 0,
          net_total_minor: 990_000_000,
          vat_rate_bps: 2300,
          vat_minor: 227_700_000,
          total_minor: 1_217_700_000,
        })
      ).id,
    );

    for (let line = 0; line < 20; line++) {
      const productId = await product({ price_gbp_minor: 500_000, price_eur_minor: 500_000 });
      await insert('order_lines', {
        ...lineRow(orderId, productId),
        quantity: 99,
        unit_net_minor: 500_000,
        line_net_minor: 49_500_000,
        line_discount_minor: 0,
      });
    }

    const { rows } = await sql<{ lines: number; line_sum: string; total: number }>`
      select count(*)::int as lines,
             sum(l.line_net_minor)::bigint::text as line_sum,
             o.total_minor as total
      from orders o join order_lines l on l.order_id = o.id
      where o.id = ${orderId}
      group by o.total_minor`.execute(db);
    expect(rows[0]).toEqual({ lines: 20, line_sum: '990000000', total: 1_217_700_000 });
  });

  it('does not fit one unit over the caps', async () => {
    const orderId = await order();
    await expectViolation(
      insert('order_lines', {
        ...lineRow(orderId, await product()),
        quantity: 100,
        line_net_minor: 100_000,
      }),
      '23514',
      'order_lines_quantity_chk',
    );
    await expectViolation(
      insert('order_lines', {
        ...lineRow(orderId, await product()),
        quantity: 1,
        unit_net_minor: 500_001,
        line_net_minor: 500_001,
      }),
      '23514',
      'order_lines_amounts_chk',
    );
    await expectViolation(
      insert('products', { ...productRow(), price_gbp_minor: 500_001 }),
      '23514',
      'products_price_gbp_minor_chk',
    );
    const error = await rejection(order({ total_minor: 2_147_483_648 }));
    expect(error.code).toBe('22003');
  });
});
