// Independent reference pricer for tests U1 to U3 (design section 7; calls C6 and C23).
//
// Exact BigInt arithmetic written from the rational-number definition (round-half-up of n/d is
// floor((2n + d) / (2d))), deliberately not from the `floor((x * bps + 5000) / 10000)` shape the production
// pricing uses, so the two can disagree if either is wrong. No imports from `src/`.
//
// Run `node apps/api/test/support/pricingOracle.ts` for the self-check: every non-rejected vector of
// `pricingCases.ts` must equal its hand-typed expectation, every rejected vector must be classified the same
// way by `referenceCouponRejection`, and the set of rejected vectors must be exactly CHANGED_VECTORS.

import { strict as assert } from 'node:assert';
import { VAT_BPS } from '@orders/shared';
import type { Category, CouponRejection } from '@orders/shared';
import { CASES, CHANGED_VECTORS } from './pricingCases.ts';

export type OracleLine = {
  readonly category: Category | null;
  readonly unitNetMinor: number;
  readonly quantity: number;
};

export type OracleCoupon = {
  readonly discountBps: number;
  readonly category: Category | null;
} | null;

export type OraclePrice = {
  subtotal: bigint;
  discount: bigint;
  net: bigint;
  vat: bigint;
  total: bigint;
  lineDiscount: bigint[];
  /** The largest value formed anywhere before a division; the production helper must keep it below 2^53. */
  maxIntermediate: bigint;
};

/** round-half-up(num / den) for a non-negative num and a positive den, exact: floor((2*num + den) / (2*den)). */
export function roundHalfUp(num: bigint, den: bigint): bigint {
  return (2n * num + den) / (2n * den);
}

const isEligible = (line: OracleLine, coupon: NonNullable<OracleCoupon>): boolean =>
  coupon.category === null || (line.category !== null && line.category === coupon.category);

export function referencePrice(
  lines: readonly OracleLine[],
  coupon: OracleCoupon,
  vatBps: number,
): OraclePrice {
  // The production helper forms `value * bps + 5000` before dividing; track the largest such value.
  let maxIntermediate = 0n;
  const bump = (x: bigint): void => {
    if (x > maxIntermediate) maxIntermediate = x;
  };

  const lineNet = lines.map((l) => BigInt(l.unitNetMinor) * BigInt(l.quantity));
  const lineDiscount = lines.map((l, i) => {
    if (coupon === null || !isEligible(l, coupon)) return 0n;
    const product = (lineNet[i] as bigint) * BigInt(coupon.discountBps);
    bump(product + 5000n);
    return roundHalfUp(product, 10000n);
  });

  const subtotal = lineNet.reduce((a, b) => a + b, 0n);
  const discount = lineDiscount.reduce((a, b) => a + b, 0n);
  const net = subtotal - discount;
  const vatProduct = net * BigInt(vatBps);
  bump(vatProduct + 5000n);
  const vat = roundHalfUp(vatProduct, 10000n);

  return { subtotal, discount, net, vat, total: net + vat, lineDiscount, maxIntermediate };
}

/**
 * The price-dependent coupon rejections of call C23, in the order the design checks them: a category coupon
 * with no matching line is `no_eligible_lines`; a coupon that discounts nothing (or has a rate of 0 or less)
 * is `no_effect`; a coupon that leaves a net total of 0 (or has a rate of 100% or more) is `zero_total`.
 * `unknown` and `expired` depend on the customer's coupon list, not on the price, so they are not decided here.
 */
export function referenceCouponRejection(
  lines: readonly OracleLine[],
  coupon: OracleCoupon,
): CouponRejection | null {
  if (coupon === null) return null;
  if (!lines.some((l) => isEligible(l, coupon))) return 'no_eligible_lines';
  const price = referencePrice(lines, coupon, 0);
  if (coupon.discountBps <= 0 || price.discount === 0n) return 'no_effect';
  if (coupon.discountBps >= 10000 || price.net === 0n) return 'zero_total';
  return null;
}

const TWO_53 = 2n ** 53n;
const INT4_MAX = 2147483647n;

/** Asserts the vector data against the oracle; returns the line printed on success. */
function selfCheck(): string {
  // The data: sequential ids, a bounded cart, one product id per line (design section 7 limits).
  assert.equal(CASES.length, 51, 'the vector set has 51 cases');
  CASES.forEach((c, i) => {
    assert.equal(c.id, `P${String(i + 1).padStart(2, '0')}`, `case ${i} id`);
    assert.ok(c.lines.length >= 1 && c.lines.length <= 20, `${c.id}: 1 to 20 distinct lines`);
    assert.equal(
      new Set(c.lines.map((l) => l.productId)).size,
      c.lines.length,
      `${c.id}: distinct products`,
    );
    for (const l of c.lines) {
      assert.ok(
        Number.isInteger(l.unitNetMinor) && l.unitNetMinor >= 1 && l.unitNetMinor <= 500000,
        `${c.id}: unit price 1 to 500000`,
      );
      assert.ok(
        Number.isInteger(l.quantity) && l.quantity >= 1 && l.quantity <= 99,
        `${c.id}: quantity 1 to 99`,
      );
    }
  });

  // The set of rejected vectors is exactly the changed list, with the same reasons (the header evidence cannot drift).
  const rejectedNow: Record<string, CouponRejection> = {};
  for (const c of CASES) if ('rejected' in c.expected) rejectedNow[c.id] = c.expected.rejected;
  assert.deepEqual(rejectedNow, CHANGED_VECTORS, 'rejected vectors equal CHANGED_VECTORS');

  let priced = 0;
  let rejected = 0;
  for (const c of CASES) {
    const vatBps = VAT_BPS[c.country];
    const coupon =
      c.coupon === null ? null : { discountBps: c.coupon.discountBps, category: c.coupon.category };
    const got = referenceCouponRejection(c.lines, coupon);

    if ('rejected' in c.expected) {
      assert.ok(c.coupon !== null, `${c.id}: a rejected vector has a coupon`);
      assert.equal(got, c.expected.rejected, `${c.id}: oracle rejection reason`);
      rejected += 1;
      continue;
    }

    // Every other vector (every coupon vector too) is accepted by the oracle, so none was missed by C23.
    assert.equal(got, null, `${c.id}: oracle accepts the coupon`);
    const r = referencePrice(c.lines, coupon, vatBps);
    const e = c.expected;
    assert.equal(r.subtotal, BigInt(e.subtotal), `${c.id}: subtotal`);
    assert.equal(r.discount, BigInt(e.discount), `${c.id}: discount`);
    assert.equal(r.net, BigInt(e.net), `${c.id}: net`);
    assert.equal(r.vat, BigInt(e.vat), `${c.id}: vat`);
    assert.equal(r.total, BigInt(e.total), `${c.id}: total`);

    // The database CHECKs of design section 6, and the limits of section 7.
    assert.equal(r.net, r.subtotal - r.discount, `${c.id}: net = subtotal - discount`);
    assert.equal(r.total, r.net + r.vat, `${c.id}: total = net + vat`);
    assert.ok(r.net >= 1n, `${c.id}: a priced order has a net total of at least 1`);
    assert.equal(r.lineDiscount.length, c.lines.length, `${c.id}: one discount per line`);
    c.lines.forEach((l, i) => {
      const lineNet = BigInt(l.unitNetMinor) * BigInt(l.quantity);
      const d = r.lineDiscount[i] as bigint;
      assert.ok(d >= 0n && d <= lineNet, `${c.id}: 0 <= line ${i} discount <= line net`);
    });
    for (const v of [r.subtotal, r.discount, r.net, r.vat, r.total]) {
      assert.ok(v >= 0n && v <= INT4_MAX, `${c.id}: value within int4`);
    }
    assert.ok(r.maxIntermediate < TWO_53, `${c.id}: every intermediate below 2^53`);
    priced += 1;
  }

  assert.equal(priced + rejected, CASES.length);
  return `ok ${CASES.length} cases (${priced} priced, ${rejected} rejected)`;
}

if (import.meta.main) {
  console.log(selfCheck());
}
