import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { bpsFromPercentage, CATEGORIES, COUNTRIES, CURRENCIES } from '@orders/shared';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from './types.ts';

// The seed (design section 12): customers with their coupons, and the product catalogue. The
// files use the brief's section 6 shape (camelCase, nested `discountCoupons`, `priceList`) and
// the loader converts them to the tables of design section 6. The data is ours (call C17).

const couponSchema = z.object({
  code: z.string().trim().min(1),
  expired: z.boolean(),
  // A percentage as the brief writes it. Whether it can be stored is decided by
  // `bpsFromPercentage`, so the error can name the coupon.
  discountPercentage: z.number(),
  category: z.enum(CATEGORIES).nullable(),
});

const customerSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  email: z.email(),
  deliveryCountry: z.enum(COUNTRIES),
  orderCurrency: z.enum(CURRENCIES),
  completedOrdersCount: z.number().int().min(0),
  abandonedOrdersCount: z.number().int().min(0),
  discountCoupons: z.array(couponSchema),
});

const productSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  shortDescription: z.string(),
  inStock: z.number().int(),
  allowSellingWhenOutOfStock: z.boolean(),
  category: z.enum(CATEGORIES).nullable(),
  priceList: z.object({
    gbpMinor: z.number().int().optional(),
    eurMinor: z.number().int().optional(),
  }),
});

export type SeedCoupon = z.infer<typeof couponSchema>;
export type SeedCustomer = z.infer<typeof customerSchema>;
export type SeedProduct = z.infer<typeof productSchema>;
export type SeedData = { customers: SeedCustomer[]; products: SeedProduct[] };

// A coupon whose percentage cannot be stored (design section 7: 0.01 to 99.99, at most two
// decimals). The whole load is refused, naming the coupon.
export class SeedError extends Error {
  couponCode: string;

  constructor(couponCode: string, message: string) {
    super(message);
    this.name = 'SeedError';
    this.couponCode = couponCode;
  }
}

async function readSeedFile<S extends z.ZodType>(
  dir: string,
  name: string,
  schema: S,
): Promise<z.output<S>> {
  const text = await readFile(path.join(dir, name), 'utf8');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`seed file ${name} is not valid JSON`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join('.') || '(root)';
    throw new Error(`seed file ${name} is invalid at ${where}: ${issue?.message ?? 'unknown'}`);
  }
  return parsed.data;
}

export async function loadSeedFiles(dir: string): Promise<SeedData> {
  return {
    customers: await readSeedFile(dir, 'customers.json', z.array(customerSchema)),
    products: await readSeedFile(dir, 'products.json', z.array(productSchema)),
  };
}

// The seed in layers (design section 12.1): the first directory is the core, each later one adds
// cases. An id, an address (compared in lower case) or a coupon code of one customer that appears
// twice would be skipped silently by the insert, so it is refused here instead.
export async function loadSeedLayers(dirs: string[]): Promise<SeedData> {
  const merged: SeedData = { customers: [], products: [] };
  for (const dir of dirs) {
    const layer = await loadSeedFiles(dir);
    merged.customers.push(...layer.customers);
    merged.products.push(...layer.products);
  }
  const seen = new Set<string>();
  const once = (kind: string, value: string): void => {
    const key = `${kind}:${value}`;
    if (seen.has(key)) throw new Error(`seed has two ${kind} ${value}`);
    seen.add(key);
  };
  for (const customer of merged.customers) {
    once('customer id', customer.id);
    once('customer email', customer.email.toLowerCase());
    for (const coupon of customer.discountCoupons) {
      once('coupon', `${customer.id}/${coupon.code.toLowerCase()}`);
    }
  }
  for (const product of merged.products) once('product id', product.id);
  return merged;
}

// Inserts the rows that are missing and leaves every existing row as it is, so running it again
// changes nothing, and never resets stock, counters or orders the module has changed since. It
// returns how many rows it inserted. One transaction: customers, then their coupons, then
// products. A coupon percentage that cannot be stored refuses the whole load before any insert.
export async function seedDatabase(
  db: Kysely<Database>,
  data: SeedData,
): Promise<{ customers: number; coupons: number; products: number }> {
  const coupons = data.customers.flatMap((customer) =>
    customer.discountCoupons.map((coupon) => ({
      customer_id: customer.id,
      code: coupon.code,
      expired: coupon.expired,
      discount_bps: discountBps(customer.id, coupon),
      category: coupon.category,
    })),
  );

  return db.transaction().execute(async (trx) => {
    const customers =
      data.customers.length === 0
        ? []
        : await trx
            .insertInto('customers')
            .values(
              data.customers.map((customer) => ({
                id: customer.id,
                name: customer.name,
                email: customer.email,
                delivery_country: customer.deliveryCountry,
                order_currency: customer.orderCurrency,
                completed_orders_count: customer.completedOrdersCount,
                abandoned_orders_count: customer.abandonedOrdersCount,
              })),
            )
            .onConflict((conflict) => conflict.doNothing())
            .returning('id')
            .execute();

    const insertedCoupons =
      coupons.length === 0
        ? []
        : await trx
            .insertInto('discount_coupons')
            .values(coupons)
            .onConflict((conflict) => conflict.doNothing())
            .returning('id')
            .execute();

    const products =
      data.products.length === 0
        ? []
        : await trx
            .insertInto('products')
            .values(
              data.products.map((product) => ({
                id: product.id,
                name: product.name,
                short_description: product.shortDescription,
                in_stock: product.inStock,
                allow_selling_when_out_of_stock: product.allowSellingWhenOutOfStock,
                category: product.category,
                price_gbp_minor: product.priceList.gbpMinor ?? null,
                price_eur_minor: product.priceList.eurMinor ?? null,
              })),
            )
            .onConflict((conflict) => conflict.doNothing())
            .returning('id')
            .execute();

    return {
      customers: customers.length,
      coupons: insertedCoupons.length,
      products: products.length,
    };
  });
}

function discountBps(customerId: string, coupon: SeedCoupon): number {
  try {
    return bpsFromPercentage(coupon.discountPercentage);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new SeedError(
      coupon.code,
      `coupon ${coupon.code} of customer ${customerId} cannot be loaded: ${error.message}`,
    );
  }
}
