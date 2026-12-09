import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { CustomerRow, Database, ProductRow } from '../../src/db/types.ts';
import { reserveStock } from '../../src/modules/catalog/stock.ts';
import { closeTestDb, resetDb, testDb } from '../support/db.ts';
import { makeCustomer, makeOrder, makeProduct } from '../support/factories.ts';
import { assertInvariants, captureBaseline, type Baseline } from '../support/invariants.ts';
import { waitForLockWait } from '../support/locks.ts';

// I3 and I5 at function level (design section 13): stock is reserved by one guarded UPDATE per line,
// in product id order, and never goes below zero unless the product is sold on backorder. The races
// run against the real Postgres: a transaction holds a row lock, the contenders queue behind it, the
// test waits until `pg_stat_activity` shows them waiting (never a sleep), and only then lets go.
//
// A reservation with no order would break the stock identity of the invariant checker (stock equals
// the starting stock minus the units held by orders), so each test that reserves successfully also
// records the order that holds the units, with `reserveStock: false`, and `afterEach` runs the whole
// checker.

type ProductSpec = Parameters<typeof makeProduct>[1];

const db = testDb(); // five connections: assertions and the lock-wait poll
let racers: Kysely<Database>; // a pool of its own for the transactions that block
let baseline: Baseline | undefined;

beforeAll(() => {
  racers = createDb(inject('databaseUrl'), { max: 16 });
});

afterAll(async () => {
  await racers.destroy();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(db);
  baseline = undefined;
});

afterEach(async () => {
  if (baseline) await assertInvariants(db, baseline);
});

async function scenario<const T extends readonly ProductSpec[]>(
  ...specs: T
): Promise<{ customer: CustomerRow; products: { -readonly [K in keyof T]: ProductRow } }> {
  const customer = await makeCustomer(db);
  const products: ProductRow[] = [];
  for (const spec of specs) products.push(await makeProduct(db, spec));
  baseline = await captureBaseline(db);
  return { customer, products: products as never };
}

// The order that holds the units a successful reservation took.
async function hold(
  customer: CustomerRow,
  ...lines: { product: ProductRow; quantity: number }[]
): Promise<void> {
  await makeOrder(db, { customer, lines, reserveStock: false });
}

async function stockOf(product: ProductRow): Promise<number> {
  const row = await db
    .selectFrom('products')
    .select('in_stock')
    .where('id', '=', product.id)
    .executeTakeFirstOrThrow();
  return row.in_stock;
}

const take = (product: ProductRow, quantity: number) => ({ productId: product.id, quantity });

function reserve(lines: readonly { productId: string; quantity: number }[]) {
  return db.transaction().execute((trx) => reserveStock(trx, lines));
}

function racer(lines: readonly { productId: string; quantity: number }[]) {
  return racers.transaction().execute((trx) => reserveStock(trx, lines));
}

// Runs each of `contenders` (a cart, in a transaction of its own) while another transaction holds
// `FOR UPDATE` on the product row, and lets go only when `pg_stat_activity` shows all of them waiting
// on it. `whileHeld` runs inside the holder just before it commits. The holder is released even if the
// wait fails, so a broken run cannot leave a lock behind for the rest of the file.
async function raceBehindLock(
  product: ProductRow,
  contenders: readonly (readonly { productId: string; quantity: number }[])[],
  whileHeld?: (trx: Kysely<Database>) => Promise<void>,
) {
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = racers.transaction().execute(async (trx) => {
    await trx
      .selectFrom('products')
      .select('id')
      .where('id', '=', product.id)
      .forUpdate()
      .execute();
    locked.resolve();
    await release.promise;
    if (whileHeld) await whileHeld(trx);
  });
  holder.catch((error: unknown) => locked.reject(error));
  await locked.promise;

  const racing = contenders.map((lines) => racer(lines));
  let waitFailure: Error | undefined;
  try {
    await waitForLockWait(db, { minWaiters: contenders.length });
  } catch (error) {
    waitFailure = error instanceof Error ? error : new Error(String(error));
  }
  release.resolve();
  const settled = await Promise.allSettled([holder, ...racing]);
  if (waitFailure !== undefined) throw waitFailure;
  const failed = settled.find((outcome) => outcome.status === 'rejected');
  if (failed)
    throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
  return Promise.all(racing);
}

// ---- the last unit (I3) ------------------------------------------------------------------------

describe('two carts, one unit left (I3)', () => {
  it('lets exactly one of two concurrent reservations win, and never goes below zero', async () => {
    const { customer, products } = await scenario({ inStock: 1 });
    const [product] = products;

    const results = await raceBehindLock(product, [[take(product, 1)], [take(product, 1)]]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toEqual({
      ok: false,
      short: { productId: product.id, requested: 1, available: 0 },
    });
    expect(await stockOf(product)).toBe(0);

    await hold(customer, { product, quantity: 1 });
  });

  it('lets exactly one of six concurrent reservations win', async () => {
    const { customer, products } = await scenario({ inStock: 1 });
    const [product] = products;

    const results = await raceBehindLock(
      product,
      Array.from({ length: 6 }, () => [take(product, 1)]),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toHaveLength(5);
    expect(await stockOf(product)).toBe(0);

    await hold(customer, { product, quantity: 1 });
  });

  it('adjusts by delta: a restock that lands while a reservation waits is not lost', async () => {
    const { customer, products } = await scenario({ inStock: 1 });
    const [product] = products;

    // The holder adds five units and commits while the reservation waits; it then takes one of six.
    const [result] = await raceBehindLock(product, [[take(product, 1)]], async (trx) => {
      await trx
        .updateTable('products')
        .set((eb) => ({ in_stock: eb('in_stock', '+', 5) }))
        .where('id', '=', product.id)
        .execute();
    });

    expect(result).toEqual({ ok: true });
    // Stock is 1 + 5 - 1. Writing back "the value read, minus one" would have left 0.
    expect(await stockOf(product)).toBe(5);

    await hold(customer, { product, quantity: 1 });
    // The restock is not an order, so the starting stock for the identity is taken after it.
    baseline = await captureBaseline(db);
  });
});

// ---- plain outcomes ----------------------------------------------------------------------------

describe('reserveStock', () => {
  it('takes exactly what is left: stock 2, quantity 2 ends at 0', async () => {
    const { customer, products } = await scenario({ inStock: 2 });
    const [product] = products;
    expect(await reserve([take(product, 2)])).toEqual({ ok: true });
    expect(await stockOf(product)).toBe(0);
    await hold(customer, { product, quantity: 2 });
  });

  it('reports what is available when one short, and changes nothing: stock 2, quantity 3', async () => {
    const { products } = await scenario({ inStock: 2 });
    const [product] = products;
    expect(await reserve([take(product, 3)])).toEqual({
      ok: false,
      short: { productId: product.id, requested: 3, available: 2 },
    });
    expect(await stockOf(product)).toBe(2);
  });

  it('reports a sold-out product as 0 available', async () => {
    const { products } = await scenario({ inStock: 0 });
    const [product] = products;
    expect(await reserve([take(product, 1)])).toEqual({
      ok: false,
      short: { productId: product.id, requested: 1, available: 0 },
    });
    expect(await stockOf(product)).toBe(0);
  });

  it('sells beyond the stock on backorder, down to -3 and then -6, and the CHECK holds', async () => {
    const { customer, products } = await scenario({ inStock: 0, allowBackorder: true });
    const [product] = products;
    expect(await reserve([take(product, 3)])).toEqual({ ok: true });
    expect(await stockOf(product)).toBe(-3);
    expect(await reserve([take(product, 3)])).toEqual({ ok: true });
    expect(await stockOf(product)).toBe(-6);
    await hold(customer, { product, quantity: 6 });
  });

  it('tops up a partly stocked backorder product below zero in one step', async () => {
    const { customer, products } = await scenario({ inStock: 2, allowBackorder: true });
    const [product] = products;
    expect(await reserve([take(product, 5)])).toEqual({ ok: true });
    expect(await stockOf(product)).toBe(-3);
    await hold(customer, { product, quantity: 5 });
  });

  it('reports a product that no longer exists as 0 available', async () => {
    await scenario();
    expect(await reserve([{ productId: 'prod_gone', quantity: 2 }])).toEqual({
      ok: false,
      short: { productId: 'prod_gone', requested: 2, available: 0 },
    });
  });

  it('answers ok for no lines, and reserves every line of a cart', async () => {
    const { customer, products } = await scenario({ inStock: 5 }, { inStock: 7 });
    const [a, b] = products;
    expect(await reserve([])).toEqual({ ok: true });
    expect(await reserve([take(b, 3), take(a, 2)])).toEqual({ ok: true });
    expect(await stockOf(a)).toBe(3);
    expect(await stockOf(b)).toBe(4);
    await hold(customer, { product: a, quantity: 2 }, { product: b, quantity: 3 });
  });

  it('names the first short product in id order, not in the order the lines came', async () => {
    const { products } = await scenario(
      { id: 'prod_cart_a', inStock: 9 },
      { id: 'prod_cart_b', inStock: 1 },
      { id: 'prod_cart_c', inStock: 1 },
    );
    const [a, b, c] = products;
    let short: unknown;
    await db
      .transaction()
      .execute(async (trx) => {
        const result = await reserveStock(trx, [take(c, 5), take(b, 4), take(a, 2)]);
        if (!result.ok) {
          short = result.short;
          throw new Error('abort');
        }
      })
      .catch(() => undefined);
    expect(short).toEqual({ productId: b.id, requested: 4, available: 1 });
    // The abort undid the line it had already taken (a), and nothing else moved.
    expect(await stockOf(a)).toBe(9);
    expect(await stockOf(b)).toBe(1);
    expect(await stockOf(c)).toBe(1);
  });

  it.each([
    ['zero', 0],
    ['negative', -2],
    ['fractional', 1.5],
    ['not a number', Number.NaN],
  ])('refuses a quantity that is %s instead of adding stock', async (_label, quantity) => {
    const { products } = await scenario({ inStock: 4 });
    const [product] = products;
    await expect(reserve([{ productId: product.id, quantity }])).rejects.toThrow(RangeError);
    expect(await stockOf(product)).toBe(4);
  });

  it('does not reorder the array it is given', async () => {
    const { customer, products } = await scenario({ id: 'prod_in_a' }, { id: 'prod_in_b' });
    const [a, b] = products;
    const lines = Object.freeze([take(b, 1), take(a, 1)]);
    expect(await reserve(lines)).toEqual({ ok: true });
    expect(lines.map((l) => l.productId)).toEqual(['prod_in_b', 'prod_in_a']);
    await hold(customer, { product: a, quantity: 1 }, { product: b, quantity: 1 });
  });
});

// ---- lock order --------------------------------------------------------------------------------

describe('lock order', () => {
  it('lets opposite-order carts run side by side 20 times with no deadlock', async () => {
    const { customer, products } = await scenario(
      { id: 'prod_opp_a', inStock: 100 },
      { id: 'prod_opp_b', inStock: 100 },
    );
    const [a, b] = products;

    for (let round = 0; round < 20; round++) {
      // A deadlock would reject one of these with SQLSTATE 40P01, and Promise.all would fail the test.
      const results = await Promise.all([
        racer([take(a, 1), take(b, 1)]),
        racer([take(b, 1), take(a, 1)]),
      ]);
      expect(results).toEqual([{ ok: true }, { ok: true }]);
    }
    expect(await stockOf(a)).toBe(60);
    expect(await stockOf(b)).toBe(60);
    await hold(customer, { product: a, quantity: 40 }, { product: b, quantity: 40 });
  });

  it.each([
    [
      'letters',
      ['prod_ord_c', 'prod_ord_a', 'prod_ord_b'],
      ['prod_ord_a', 'prod_ord_b', 'prod_ord_c'],
    ],
    // Code-unit order puts "B" before "a"; a locale-aware sort would put "a" first.
    [
      'upper and lower case',
      ['prod_ord_c', 'prod_ord_a', 'prod_ord_B'],
      ['prod_ord_B', 'prod_ord_a', 'prod_ord_c'],
    ],
  ])('issues the UPDATEs in ascending product id: %s', async (_label, given, expected) => {
    const { customer, products } = await scenario(...given.map((id) => ({ id, inStock: 5 })));
    const recorded: string[] = [];
    const logged = new Kysely<Database>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: inject('databaseUrl'), max: 2 }),
      }),
      log(event) {
        if (event.level !== 'query' || !event.query.sql.startsWith('update "products"')) return;
        const id = event.query.parameters.find((p): p is string => typeof p === 'string');
        if (id !== undefined) recorded.push(id);
      },
    });
    try {
      const lines = given.map((productId) => ({ productId, quantity: 1 }));
      expect(await logged.transaction().execute((trx) => reserveStock(trx, lines))).toEqual({
        ok: true,
      });
      expect(recorded).toEqual(expected);
      // The caller's array is still in the order it was given.
      expect(lines.map((l) => l.productId)).toEqual(given);
    } finally {
      await logged.destroy();
    }
    await hold(customer, ...products.map((product) => ({ product, quantity: 1 })));
  });
});

// ---- rollback (I5) -----------------------------------------------------------------------------

describe('a failed reservation leaves nothing behind (I5)', () => {
  it('restores the first product when the second is short and the caller aborts', async () => {
    const { products } = await scenario(
      { id: 'prod_rb_a', inStock: 5 },
      { id: 'prod_rb_b', inStock: 0 },
    );
    const [a, b] = products;

    await expect(
      db.transaction().execute(async (trx) => {
        const result = await reserveStock(trx, [take(a, 2), take(b, 1)]);
        if (!result.ok) throw new Error('insufficient stock');
      }),
    ).rejects.toThrow('insufficient stock');

    expect(await stockOf(a)).toBe(5);
    expect(await stockOf(b)).toBe(0);
  });

  it('restores every earlier product when a later one in the middle of three is short', async () => {
    const { products } = await scenario(
      { id: 'prod_rb3_a', inStock: 5 },
      { id: 'prod_rb3_b', inStock: 5 },
      { id: 'prod_rb3_c', inStock: 0 },
    );
    const [a, b, c] = products;

    await expect(
      db.transaction().execute(async (trx) => {
        const result = await reserveStock(trx, [take(c, 1), take(b, 3), take(a, 4)]);
        if (!result.ok) throw new Error('insufficient stock');
      }),
    ).rejects.toThrow('insufficient stock');

    expect([await stockOf(a), await stockOf(b), await stockOf(c)]).toEqual([5, 5, 0]);
  });
});
