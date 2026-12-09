import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import type { Database, ProductRow } from '../../src/db/types.ts';
import { releaseStock } from '../../src/modules/catalog/stock.ts';
import { closeTestDb, resetDb, testDb } from '../support/db.ts';
import { makeProduct } from '../support/factories.ts';
import { waitForLockWait } from '../support/locks.ts';

// The other half of stock reservation (design section 7, "Stock"; "Expire" row): putting the units of
// an order back. One guarded UPDATE per line that adds a delta, in product id order, so it never
// writes back a value it read and two releases cannot deadlock. No order is made here, only
// products, so the invariant checker (which ties stock to orders) is not run; `expire.test.ts` runs
// it over whole orders.

type ProductSpec = Parameters<typeof makeProduct>[1];

const db = testDb();
let racers: Kysely<Database>; // a pool of its own for the transactions that block

beforeAll(() => {
  racers = createDb(inject('databaseUrl'), { max: 8 });
});

afterAll(async () => {
  await racers.destroy();
  await closeTestDb();
});

beforeEach(async () => {
  await resetDb(db);
});

async function products(...specs: ProductSpec[]): Promise<ProductRow[]> {
  const made: ProductRow[] = [];
  for (const spec of specs) made.push(await makeProduct(db, spec));
  return made;
}

async function stockOf(product: ProductRow): Promise<number> {
  const row = await db
    .selectFrom('products')
    .select('in_stock')
    .where('id', '=', product.id)
    .executeTakeFirstOrThrow();
  return row.in_stock;
}

const give = (product: ProductRow, quantity: number) => ({ productId: product.id, quantity });

function release(lines: readonly { productId: string; quantity: number }[]) {
  return db.transaction().execute((trx) => releaseStock(trx, lines));
}

// A Kysely over a pool of its own that records the id of every product UPDATE, in the order the
// database was sent them.
function recordingDb(recorded: string[]): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: inject('databaseUrl'), max: 2 }),
    }),
    log(event) {
      if (event.level !== 'query' || !event.query.sql.startsWith('update "products"')) return;
      const id = event.query.parameters.find((p): p is string => typeof p === 'string');
      if (id !== undefined) recorded.push(id);
    },
  });
}

describe('what a release puts back', () => {
  it('adds the quantity of each line to its product', async () => {
    const [a, b] = await products({ inStock: 5 }, { inStock: 7 });

    await release([give(a!, 2), give(b!, 3)]);

    expect([await stockOf(a!), await stockOf(b!)]).toEqual([7, 10]);
  });

  it('does nothing for no lines', async () => {
    const [a] = await products({ inStock: 5 });
    const recorded: string[] = [];
    const logged = recordingDb(recorded);
    try {
      await logged.transaction().execute((trx) => releaseStock(trx, []));
    } finally {
      await logged.destroy();
    }
    expect(recorded).toEqual([]);
    expect(await stockOf(a!)).toBe(5);
  });

  it('raises the stock of a backorder product that is below zero, and does not clamp it', async () => {
    const [sold] = await products({ inStock: -3, allowBackorder: true });

    await release([give(sold!, 2)]);
    expect(await stockOf(sold!)).toBe(-1);

    await release([give(sold!, 4)]);
    expect(await stockOf(sold!)).toBe(3);
  });

  it('adds to the committed stock when it waited for a restock: a delta, never a value it read', async () => {
    const [a] = await products({ inStock: 10 });
    const locked = Promise.withResolvers<void>();
    const letGo = Promise.withResolvers<void>();
    // Another transaction holds the product row and adds 100 to it. A release that read 10 before it
    // waited and then wrote back 10 + 2 would lose the 100.
    const holder = racers.transaction().execute(async (trx) => {
      await trx.selectFrom('products').select('id').where('id', '=', a!.id).forUpdate().execute();
      locked.resolve();
      await letGo.promise;
      await trx.updateTable('products').set({ in_stock: 110 }).where('id', '=', a!.id).execute();
    });
    holder.catch((error: unknown) => locked.reject(error));
    await locked.promise;

    const releasing = racers.transaction().execute((trx) => releaseStock(trx, [give(a!, 2)]));
    try {
      await waitForLockWait(db);
    } finally {
      letGo.resolve();
      await holder;
    }
    await releasing;

    expect(await stockOf(a!)).toBe(112);
  });
});

describe('the order the rows are taken in', () => {
  it.each([
    [
      'letters',
      ['prod_rel_c', 'prod_rel_a', 'prod_rel_b'],
      ['prod_rel_a', 'prod_rel_b', 'prod_rel_c'],
    ],
    // Code-unit order puts "B" before "a"; a locale-aware sort would put "a" first.
    [
      'upper and lower case',
      ['prod_rel_c', 'prod_rel_a', 'prod_rel_B'],
      ['prod_rel_B', 'prod_rel_a', 'prod_rel_c'],
    ],
  ])('issues the UPDATEs in ascending product id: %s', async (_label, given, expected) => {
    await products(...given.map((id) => ({ id, inStock: 5 })));
    const recorded: string[] = [];
    const logged = recordingDb(recorded);
    try {
      const lines = given.map((productId) => ({ productId, quantity: 1 }));
      await logged.transaction().execute((trx) => releaseStock(trx, lines));
      expect(recorded).toEqual(expected);
      // The caller's array is still in the order it was given.
      expect(lines.map((l) => l.productId)).toEqual(given);
    } finally {
      await logged.destroy();
    }
  });

  it('lets two releases of the same products in opposite orders run side by side 20 times', async () => {
    const [a, b] = await products(
      { id: 'prod_rel_opp_a', inStock: 0 },
      { id: 'prod_rel_opp_b', inStock: 0 },
    );

    for (let round = 0; round < 20; round++) {
      // A deadlock would reject one of these with SQLSTATE 40P01, and Promise.all would fail the test.
      await Promise.all([
        racers.transaction().execute((trx) => releaseStock(trx, [give(a!, 1), give(b!, 1)])),
        racers.transaction().execute((trx) => releaseStock(trx, [give(b!, 1), give(a!, 1)])),
      ]);
    }

    expect([await stockOf(a!), await stockOf(b!)]).toEqual([40, 40]);
  });
});

describe('a release that cannot be made', () => {
  it.each([
    ['zero', 0],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['not a number', Number.NaN],
    ['beyond the safe integers', Number.MAX_SAFE_INTEGER + 1],
  ])(
    'throws a RangeError for a quantity that is %s, before any statement',
    async (_label, quantity) => {
      const [a, b] = await products(
        { id: 'prod_rel_q_a', inStock: 5 },
        { id: 'prod_rel_q_b', inStock: 5 },
      );
      const recorded: string[] = [];
      const logged = recordingDb(recorded);
      try {
        // The valid line sorts first, so a validation done line by line would already have written it.
        await expect(
          logged
            .transaction()
            .execute((trx) => releaseStock(trx, [give(a!, 1), give(b!, quantity)])),
        ).rejects.toBeInstanceOf(RangeError);
      } finally {
        await logged.destroy();
      }

      expect(recorded).toEqual([]);
      expect([await stockOf(a!), await stockOf(b!)]).toEqual([5, 5]);
    },
  );

  it('throws for a product that is not there, and the lines before it roll back with the transaction', async () => {
    const [a] = await products({ id: 'prod_rel_m_a', inStock: 5 });

    await expect(
      release([give(a!, 2), { productId: 'prod_rel_m_zz_missing', quantity: 1 }]),
    ).rejects.toThrow(/prod_rel_m_zz_missing/);

    expect(await stockOf(a!)).toBe(5);
  });
});
