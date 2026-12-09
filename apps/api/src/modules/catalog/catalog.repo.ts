import type { Currency, ProductDto } from '@orders/shared';
import type { Db } from '../../db/tx.ts';
import type { CustomerRow, ProductRow } from '../../db/types.ts';
import { unitNetFor } from '../orders/pricing.ts';
import { describeStock } from './availability.ts';

// The one place a product row becomes the shape the shop shows: the price in one currency, and the
// stock described as availability and a most-orderable quantity. `null` when the product has no
// price in that currency (it cannot be bought there, so it is not shown).
export function toProductDto(row: ProductRow, currency: Currency): ProductDto | null {
  const unitNetMinor = unitNetFor(
    { priceGbpMinor: row.price_gbp_minor, priceEurMinor: row.price_eur_minor },
    currency,
  );
  if (unitNetMinor === null) return null;
  return {
    id: row.id,
    name: row.name,
    shortDescription: row.short_description,
    category: row.category,
    unitNetMinor,
    currency,
    ...describeStock({
      inStock: row.in_stock,
      allowBackorder: row.allow_selling_when_out_of_stock,
    }),
  };
}

// The catalogue in the customer's currency: only products that have a price in it, by name and
// then id, so the order is the same on every call.
export async function listForCustomer(db: Db, customer: CustomerRow): Promise<ProductDto[]> {
  const priceColumn = customer.order_currency === 'GBP' ? 'price_gbp_minor' : 'price_eur_minor';
  const rows = await db
    .selectFrom('products')
    .selectAll()
    .where(priceColumn, 'is not', null)
    .orderBy('name')
    .orderBy('id')
    .execute();
  return rows.flatMap((row) => toProductDto(row, customer.order_currency) ?? []);
}

// The rows found for these ids, in no particular order. The caller decides what a missing id
// means (an unknown product, for an order).
export async function loadProducts(db: Db, ids: string[]): Promise<ProductRow[]> {
  if (ids.length === 0) return [];
  return db.selectFrom('products').selectAll().where('id', 'in', ids).execute();
}
