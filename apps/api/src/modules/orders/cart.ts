import type { QuoteResponse } from '@orders/shared';
import type { Db } from '../../db/tx.ts';
import type { CustomerRow, ProductRow } from '../../db/types.ts';
import { AppError } from '../../http/errors.ts';
import { loadProducts } from '../catalog/catalog.repo.ts';
import { findByEmail } from '../customers/customers.repo.ts';
import { normaliseLines } from './lines.ts';
import { priceCart, unitNetFor } from './pricing.ts';
import type { CartLine, CouponCandidate, CouponOutcome, Pricing } from './pricing.ts';

// Cart preparation: everything a quote and an order creation have in common, in one function, so a
// quote can never disagree with the order it leads to (design section 8, "Create order"). It reads
// and prices; it writes nothing and takes no lock. Order creation (5.5) runs it inside its own
// transaction and then locks and reserves; the quote runs it against the pool.

export type PreparedCart = {
  customer: CustomerRow;
  /** The product rows as read, by id, for the stock warnings and (on creation) the stock checks. */
  products: Map<string, ProductRow>;
  /** One line per product, in product id order, with the unit price in the customer's currency. */
  lines: CartLine[];
  pricing: Pricing;
  /** A coupon that cannot be applied is reported here, not thrown: the caller decides what it means. */
  coupon: CouponOutcome;
  /** The code as the service understands it: trimmed, upper-cased, `null` when blank or absent. */
  couponCode: string | null;
};

export type CartInput = {
  /** Already trimmed and lower-cased by the request schema. */
  email: string;
  lines: { productId: string; quantity: number }[];
  couponCode?: string | undefined;
};

async function customerCoupons(db: Db, customerId: string): Promise<CouponCandidate[]> {
  const rows = await db
    .selectFrom('discount_coupons')
    .select(['code', 'discount_bps', 'category', 'expired'])
    .where('customer_id', '=', customerId)
    .execute();
  return rows.map((row) => ({
    code: row.code,
    discountBps: row.discount_bps,
    category: row.category,
    expired: row.expired,
  }));
}

// The checks run in the precedence of design section 7, and the first failure is the answer:
//   1. the lines: duplicates merge, then more than 99 of a product or more than 20 products is a
//      400 `validation_error` naming the line (Zod has already checked each line and the array);
//   2. the customer: 422 `customer_email_unknown`;
//   3. the products, in product id order, the first one that cannot be bought: 422
//      `product_not_purchasable`, `unknown_product` or `no_price_in_currency`.
// The coupon comes after that, and is the caller's to judge.
export async function prepareCart(db: Db, input: CartInput): Promise<PreparedCart> {
  const normalised = normaliseLines(input.lines);
  if (!normalised.ok) {
    // The line is named by position, never by a value from the request.
    throw new AppError('validation_error', undefined, {
      errors: [{ path: `lines.${String(normalised.index)}`, message: normalised.message }],
    });
  }

  const customer = await findByEmail(db, input.email);
  if (!customer) throw new AppError('customer_email_unknown');

  const rows = await loadProducts(
    db,
    normalised.lines.map((l) => l.productId),
  );
  const products = new Map(rows.map((row) => [row.id, row]));

  const lines: CartLine[] = [];
  for (const { productId, quantity } of normalised.lines) {
    const row = products.get(productId);
    if (!row) {
      throw new AppError('product_not_purchasable', undefined, {
        productId,
        reason: 'unknown_product',
      });
    }
    const unitNetMinor = unitNetFor(
      { priceGbpMinor: row.price_gbp_minor, priceEurMinor: row.price_eur_minor },
      customer.order_currency,
    );
    if (unitNetMinor === null) {
      throw new AppError('product_not_purchasable', undefined, {
        productId,
        reason: 'no_price_in_currency',
      });
    }
    lines.push({ productId, name: row.name, category: row.category, unitNetMinor, quantity });
  }

  const typed = input.couponCode?.trim().toUpperCase() ?? '';
  const couponCode = typed === '' ? null : typed;
  const { pricing, coupon } = priceCart({
    lines,
    couponCode,
    customerCoupons: couponCode === null ? [] : await customerCoupons(db, customer.id),
    country: customer.delivery_country,
  });

  return { customer, products, lines, pricing, coupon, couponCode };
}

function couponOf(c: PreparedCart): QuoteResponse['coupon'] {
  const { coupon } = c;
  if (coupon.applied) {
    // The code as stored, so the screen shows the customer's own spelling of it.
    return {
      applied: true,
      code: coupon.code,
      discountBps: coupon.discountBps,
      category: coupon.category,
    };
  }
  if (coupon.reason === null) return null;
  if (c.couponCode === null) throw new Error('a coupon was rejected but no code was entered');
  return { applied: false, code: c.couponCode, reason: coupon.reason };
}

// A shortage is a warning on a quote, not an error: the customer sees it before they commit. The
// quantity is compared with the units on hand (never below zero, because a backordered product can
// have negative stock), once per product after merging.
function warningsOf(c: PreparedCart): QuoteResponse['warnings'] {
  return c.lines.flatMap((line) => {
    const row = c.products.get(line.productId);
    if (!row) return [];
    const available = Math.max(row.in_stock, 0);
    if (line.quantity <= available) return [];
    return [
      {
        code: row.allow_selling_when_out_of_stock
          ? ('backorder' as const)
          : ('insufficient_stock' as const),
        productId: line.productId,
        requested: line.quantity,
        available,
      },
    ];
  });
}

export function toQuoteResponse(c: PreparedCart): QuoteResponse {
  const { pricing, customer } = c;
  return {
    currency: customer.order_currency,
    deliveryCountry: customer.delivery_country,
    subtotalNetMinor: pricing.subtotalNetMinor,
    discountMinor: pricing.discountMinor,
    netTotalMinor: pricing.netTotalMinor,
    vatRateBps: pricing.vatRateBps,
    vatMinor: pricing.vatMinor,
    totalMinor: pricing.totalMinor,
    lines: pricing.lines.map((line) => ({
      productId: line.productId,
      name: line.name,
      category: line.category,
      quantity: line.quantity,
      unitNetMinor: line.unitNetMinor,
      lineNetMinor: line.lineNetMinor,
      lineDiscountMinor: line.lineDiscountMinor,
      lineNetAfterDiscountMinor: line.lineNetMinor - line.lineDiscountMinor,
    })),
    coupon: couponOf(c),
    warnings: warningsOf(c),
  };
}
