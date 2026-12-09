import { VAT_BPS } from '@orders/shared';
import type { Category, Country, Currency, CouponRejection } from '@orders/shared';

// The pure pricing core (design section 7, "Money" and "Coupons"; calls C6 and C23). No I/O, no clock
// and no floating point in a money path: every value is a non-negative safe integer in minor units.
//
//   line_net      = unit_net * quantity
//   line_discount = round-half-up(line_net * discount_bps / 10000)   eligible lines only
//   net_total     = sum(line_net) - sum(line_discount)               the discount is applied before VAT
//   vat           = round-half-up(net_total * vat_bps / 10000)       once per order
//   total         = net_total + vat

/** One line of the cart: the product as it is now, with the unit price in the customer's currency. */
export type CartLine = {
  productId: string;
  name: string;
  category: Category | null;
  unitNetMinor: number;
  quantity: number;
};

/** One of the customer's own coupons, as stored. */
export type CouponCandidate = {
  code: string;
  discountBps: number;
  category: Category | null;
  expired: boolean;
};

export type PricedLine = CartLine & { lineNetMinor: number; lineDiscountMinor: number };

export type Pricing = {
  lines: PricedLine[];
  subtotalNetMinor: number;
  discountMinor: number;
  netTotalMinor: number;
  vatRateBps: number;
  vatMinor: number;
  totalMinor: number;
};

export type CouponOutcome =
  | { applied: true; code: string; discountBps: number; category: Category | null }
  | { applied: false; reason: CouponRejection | null }; // null: no code was entered

const BPS_DENOMINATOR = 10000;
const HALF = 5000;

/**
 * round-half-up(amount * bps / 10000) in exact integer arithmetic: floor((amount * bps + 5000) / 10000).
 * Throws a `RangeError` when an argument is not a non-negative safe integer, or when `amount * bps + 5000`
 * leaves the safe integers (a result that large would be silently wrong, never a price).
 */
export function roundBps(amount: number, bps: number): number {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError(`amount must be a non-negative safe integer, got ${String(amount)}`);
  }
  if (!Number.isSafeInteger(bps) || bps < 0) {
    throw new RangeError(`basis points must be a non-negative safe integer, got ${String(bps)}`);
  }
  const product = amount * bps + HALF;
  if (!Number.isSafeInteger(product)) {
    throw new RangeError(
      `${String(amount)} * ${String(bps)} + ${String(HALF)} is not a safe integer`,
    );
  }
  // `%` and the subtraction are exact on safe integers, so this divides an exact multiple of 10000
  // and the result is exact without any argument about floating-point division.
  return (product - (product % BPS_DENOMINATOR)) / BPS_DENOMINATOR;
}

const normaliseCode = (code: string): string => code.trim().toUpperCase();

const matches = (line: { category: Category | null }, couponCategory: Category | null): boolean =>
  couponCategory === null || (line.category !== null && line.category === couponCategory);

function priceLines(
  lines: readonly CartLine[],
  coupon: { discountBps: number; category: Category | null } | null,
  country: Country,
): Pricing {
  const vatRateBps = VAT_BPS[country];
  const priced = lines.map((l): PricedLine => {
    const lineNetMinor = l.unitNetMinor * l.quantity;
    if (!Number.isSafeInteger(lineNetMinor) || lineNetMinor < 0) {
      throw new RangeError(`line net of ${l.productId} is not a non-negative safe integer`);
    }
    const lineDiscountMinor =
      coupon !== null && matches(l, coupon.category)
        ? roundBps(lineNetMinor, coupon.discountBps)
        : 0;
    return { ...l, lineNetMinor, lineDiscountMinor };
  });
  const subtotalNetMinor = priced.reduce((sum, l) => sum + l.lineNetMinor, 0);
  const discountMinor = priced.reduce((sum, l) => sum + l.lineDiscountMinor, 0);
  const netTotalMinor = subtotalNetMinor - discountMinor;
  const vatMinor = roundBps(netTotalMinor, vatRateBps);
  return {
    lines: priced,
    subtotalNetMinor,
    discountMinor,
    netTotalMinor,
    vatRateBps,
    vatMinor,
    totalMinor: netTotalMinor + vatMinor,
  };
}

/**
 * Prices a cart, with the customer's coupon if it can be applied.
 *
 * `couponCode` is trimmed and upper-cased; an empty or absent code means no coupon (`reason: null`). Only
 * `customerCoupons` are searched, so another customer's code is `unknown`, the same answer as a code that
 * does not exist. The checks run in this order and the first that holds is the reason: `unknown`,
 * `expired`, `no_eligible_lines`, then the price decides: a rate of 0 or less, or discounts that all
 * round to zero, is `no_effect`; a rate of 100% or more, or a net total of zero, is `zero_total`
 * (call C23). A rejected coupon returns the pricing without it. A rate that is not an integer is a
 * data error and throws a `RangeError`.
 */
export function priceCart(input: {
  lines: readonly CartLine[];
  couponCode: string | null;
  customerCoupons: readonly CouponCandidate[];
  country: Country;
}): { pricing: Pricing; coupon: CouponOutcome } {
  const { lines, couponCode, customerCoupons, country } = input;
  const withoutCoupon = (reason: CouponRejection | null) => ({
    pricing: priceLines(lines, null, country),
    coupon: { applied: false, reason } satisfies CouponOutcome,
  });

  const code = couponCode === null ? '' : normaliseCode(couponCode);
  if (code === '') return withoutCoupon(null);

  const found = customerCoupons.find((c) => normaliseCode(c.code) === code);
  if (found === undefined) return withoutCoupon('unknown');
  if (found.expired) return withoutCoupon('expired');
  if (!lines.some((l) => matches(l, found.category))) return withoutCoupon('no_eligible_lines');

  const { discountBps, category } = found;
  if (!Number.isInteger(discountBps)) {
    throw new RangeError(
      `discount of coupon ${found.code} is not an integer: ${String(discountBps)}`,
    );
  }
  if (discountBps <= 0) return withoutCoupon('no_effect');
  if (discountBps >= BPS_DENOMINATOR) return withoutCoupon('zero_total');

  const pricing = priceLines(lines, { discountBps, category }, country);
  if (pricing.discountMinor === 0) return withoutCoupon('no_effect');
  if (pricing.netTotalMinor === 0) return withoutCoupon('zero_total');
  return { pricing, coupon: { applied: true, code: found.code, discountBps, category } };
}

/** The unit price in the customer's currency, or null when the product has none (it cannot be bought). */
export function unitNetFor(
  product: { priceGbpMinor: number | null; priceEurMinor: number | null },
  currency: Currency,
): number | null {
  return currency === 'GBP' ? product.priceGbpMinor : product.priceEurMinor;
}
