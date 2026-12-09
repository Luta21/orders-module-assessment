import { sql, type Transaction } from 'kysely';
import type { Database } from '../../db/types.ts';
import { compareProductIds } from './productOrder.ts';

// Stock reservation (design section 7, "Stock"; call C20). The caller owns the transaction: it runs
// this inside the one that creates the order, and aborts that transaction when the answer is not ok,
// which undoes the lines already taken.

export type StockShortage = { productId: string; requested: number; available: number };
export type ReserveResult = { ok: true } | { ok: false; short: StockShortage };

// One guarded statement per line, so there is no read-then-write window:
//
//   UPDATE products SET in_stock = in_stock - $q
//    WHERE id = $id AND (in_stock >= $q OR allow_selling_when_out_of_stock)
//   RETURNING in_stock
//
// It subtracts, it never writes back a value it read, so a restock that commits while this waits for
// the row is kept. Under READ COMMITTED a waiting UPDATE re-checks its WHERE against the committed
// row once the lock is free, which is what makes "two carts, one unit" end with one winner. A product
// sold on backorder may go below zero (the table's CHECK allows it only there); any other product
// stops at zero.
//
// The lines are taken in ascending product id, whatever order they arrive in: it sorts a copy with
// `compareProductIds`, the order every multi-row lock in the module uses.
//
// On the first line that updates no row it stops and reports that line: `available` is the stock now
// (read after the failed UPDATE, so it is what the winner left), never below zero; a product that
// does not exist has none.
export async function reserveStock(
  trx: Transaction<Database>,
  lines: readonly { productId: string; quantity: number }[],
): Promise<ReserveResult> {
  for (const { quantity } of lines) {
    // A zero or negative quantity would pass the guard and add stock instead of taking it.
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new RangeError(`quantity must be a positive integer, got ${String(quantity)}`);
    }
  }

  const ordered = [...lines].sort((a, b) => compareProductIds(a.productId, b.productId));
  for (const { productId, quantity } of ordered) {
    const taken = await trx
      .updateTable('products')
      .set({ in_stock: sql<number>`in_stock - ${quantity}` })
      .where('id', '=', productId)
      .where((eb) =>
        eb.or([eb('in_stock', '>=', quantity), eb('allow_selling_when_out_of_stock', '=', true)]),
      )
      .returning('in_stock')
      .executeTakeFirst();
    if (taken) continue;

    const current = await trx
      .selectFrom('products')
      .select('in_stock')
      .where('id', '=', productId)
      .executeTakeFirst();
    return {
      ok: false,
      short: { productId, requested: quantity, available: Math.max(current?.in_stock ?? 0, 0) },
    };
  }
  return { ok: true };
}
