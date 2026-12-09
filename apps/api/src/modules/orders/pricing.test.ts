import { VAT_BPS } from '@orders/shared';
import type { Category, Country } from '@orders/shared';
import { describe, expect, it } from 'vitest';
import { CASES } from '../../../test/support/pricingCases.ts';
import { referenceCouponRejection, referencePrice } from '../../../test/support/pricingOracle.ts';
import { priceCart, roundBps, unitNetFor } from './pricing.ts';
import type { CartLine, CouponCandidate } from './pricing.ts';

// U1 to U4 (design section 13): pricing, coupon rules and unit price selection. The vectors are those
// of `test/support/pricingCases.ts`, checked against hand-typed values and against the exact BigInt
// oracle in `test/support/pricingOracle.ts`.

const TWO_53 = 2n ** 53n;
const INT4_MAX = 2147483647;

const line = (
  productId: string,
  unitNetMinor: number,
  quantity: number,
  category: Category | null = null,
): CartLine => ({ productId, name: `Product ${productId}`, category, unitNetMinor, quantity });

const candidate = (
  code: string,
  discountBps: number,
  category: Category | null = null,
  expired = false,
): CouponCandidate => ({ code, discountBps, category, expired });

const price = (
  lines: CartLine[],
  couponCode: string | null,
  customerCoupons: CouponCandidate[],
  country: Country = 'GB',
) => priceCart({ lines, couponCode, customerCoupons, country });

describe('U1: every pricing vector equals its hand-typed values and the oracle', () => {
  const priced = CASES.filter((c) => !('rejected' in c.expected));

  it.each(priced.map((c) => [c.id, c.title, c] as const))('%s %s', (_id, _title, c) => {
    const expected = c.expected;
    if ('rejected' in expected) throw new Error('unreachable: filtered above');
    const coupons = c.coupon === null ? [] : [{ ...c.coupon, expired: false }];
    const { pricing, coupon } = priceCart({
      lines: c.lines,
      couponCode: c.coupon?.code ?? null,
      customerCoupons: coupons,
      country: c.country,
    });
    const oracle = referencePrice(c.lines, c.coupon, VAT_BPS[c.country]);

    // The hand-typed values.
    expect(pricing.subtotalNetMinor).toBe(expected.subtotal);
    expect(pricing.discountMinor).toBe(expected.discount);
    expect(pricing.netTotalMinor).toBe(expected.net);
    expect(pricing.vatMinor).toBe(expected.vat);
    expect(pricing.totalMinor).toBe(expected.total);
    expect(pricing.vatRateBps).toBe(VAT_BPS[c.country]);

    // The oracle, including each line.
    expect(BigInt(pricing.totalMinor)).toBe(oracle.total);
    expect(pricing.lines.map((l) => BigInt(l.lineDiscountMinor))).toEqual(oracle.lineDiscount);
    expect(oracle.maxIntermediate).toBeLessThan(TWO_53);

    // The invariants the database CHECKs enforce (design section 6).
    expect(pricing.netTotalMinor).toBe(pricing.subtotalNetMinor - pricing.discountMinor);
    expect(pricing.totalMinor).toBe(pricing.netTotalMinor + pricing.vatMinor);
    expect(pricing.netTotalMinor).toBeGreaterThanOrEqual(1);
    for (const l of pricing.lines) {
      expect(l.lineNetMinor).toBe(l.unitNetMinor * l.quantity);
      expect(l.lineDiscountMinor).toBeGreaterThanOrEqual(0);
      expect(l.lineDiscountMinor).toBeLessThanOrEqual(l.lineNetMinor);
    }
    expect(pricing.lines.reduce((s, l) => s + l.lineDiscountMinor, 0)).toBe(pricing.discountMinor);
    for (const v of [
      pricing.subtotalNetMinor,
      pricing.discountMinor,
      pricing.netTotalMinor,
      pricing.vatMinor,
      pricing.totalMinor,
    ]) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(INT4_MAX);
    }

    // A priced vector with a coupon applies it; without one, there is none.
    expect(coupon.applied).toBe(c.coupon !== null);
  });

  it.each(CASES.filter((c) => 'rejected' in c.expected).map((c) => [c.id, c.title, c] as const))(
    '%s %s (rejected)',
    (_id, _title, c) => {
      const expected = c.expected;
      if (!('rejected' in expected) || c.coupon === null) throw new Error('unreachable: filtered');
      const { pricing, coupon } = priceCart({
        lines: c.lines,
        couponCode: c.coupon.code,
        customerCoupons: [{ ...c.coupon, expired: false }],
        country: c.country,
      });
      const withoutCoupon = referencePrice(c.lines, null, VAT_BPS[c.country]);

      expect(coupon).toEqual({ applied: false, reason: expected.rejected });
      expect(BigInt(pricing.discountMinor)).toBe(0n);
      expect(pricing.lines.every((l) => l.lineDiscountMinor === 0)).toBe(true);
      expect(BigInt(pricing.netTotalMinor)).toBe(withoutCoupon.net);
      expect(BigInt(pricing.vatMinor)).toBe(withoutCoupon.vat);
      expect(BigInt(pricing.totalMinor)).toBe(withoutCoupon.total);
    },
  );

  it('IE net 50 gives VAT 12, GB net 3 gives 1 and net 2 gives 0 (ties round up)', () => {
    expect(price([line('a', 50, 1)], null, [], 'IE').pricing.vatMinor).toBe(12);
    expect(price([line('a', 3, 1)], null, [], 'GB').pricing.vatMinor).toBe(1);
    expect(price([line('a', 2, 1)], null, [], 'GB').pricing.vatMinor).toBe(0);
  });

  it('the largest cart totals 1,217,700,000 (IE) and stays inside int4 and 2^53 (P41)', () => {
    const c = CASES.find((x) => x.id === 'P41');
    expect(c).toBeDefined();
    const { pricing } = price(c!.lines, null, [], 'IE');
    expect(pricing.totalMinor).toBe(1_217_700_000);
    expect(pricing.totalMinor).toBeLessThanOrEqual(INT4_MAX);
    expect(referencePrice(c!.lines, null, VAT_BPS.IE).maxIntermediate).toBeLessThan(TWO_53);
  });

  it('keeps the snapshot fields of each line and does not change its input', () => {
    const lines = [line('a', 1999, 2, 'furniture'), line('b', 4500, 1)];
    const frozen = Object.freeze(lines.map((l) => Object.freeze({ ...l })));
    const { pricing } = priceCart({
      lines: frozen,
      couponCode: 'SAVE10',
      customerCoupons: [candidate('SAVE10', 1000)],
      country: 'GB',
    });
    expect(pricing.lines[0]).toEqual({
      productId: 'a',
      name: 'Product a',
      category: 'furniture',
      unitNetMinor: 1999,
      quantity: 2,
      lineNetMinor: 3998,
      lineDiscountMinor: 400,
    });
    expect(pricing.lines[1]?.name).toBe('Product b');
    expect(lines[0]?.unitNetMinor).toBe(1999);
  });

  it('matches the oracle on 4,000 seeded random carts, with or without a coupon', () => {
    let seed = 20261209;
    const next = (n: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    const bpsChoices = [1, 2, 49, 50, 500, 1000, 1250, 5000, 7500, 9000, 9899, 9900, 9999];
    for (let i = 0; i < 4000; i += 1) {
      const count = 1 + next(6);
      const lines = Array.from({ length: count }, (_, k) =>
        line(
          `r${k}`,
          1 + next(i % 7 === 0 ? 60 : 500000),
          1 + next(99),
          [null, 'furniture', 'electronics'][next(3)] as Category | null,
        ),
      );
      const country: Country = next(2) === 0 ? 'GB' : 'IE';
      const withCoupon = next(3) !== 0;
      const bps = bpsChoices[next(bpsChoices.length)] as number;
      const category = [null, 'furniture', 'electronics'][next(3)] as Category | null;
      const coupon = withCoupon ? { code: 'X', discountBps: bps, category } : null;
      const out = priceCart({
        lines,
        couponCode: coupon === null ? null : 'x',
        customerCoupons: coupon === null ? [] : [{ ...coupon, expired: false }],
        country,
      });
      const rejection = referenceCouponRejection(lines, coupon);
      if (rejection !== null) {
        expect(out.coupon, `case ${i}`).toEqual({ applied: false, reason: rejection });
        const bare = referencePrice(lines, null, VAT_BPS[country]);
        expect(BigInt(out.pricing.totalMinor), `case ${i}`).toBe(bare.total);
      } else {
        const oracle = referencePrice(lines, coupon, VAT_BPS[country]);
        expect(BigInt(out.pricing.totalMinor), `case ${i}`).toBe(oracle.total);
        expect(BigInt(out.pricing.vatMinor), `case ${i}`).toBe(oracle.vat);
        expect(
          out.pricing.lines.map((l) => BigInt(l.lineDiscountMinor)),
          `case ${i}`,
        ).toEqual(oracle.lineDiscount);
      }
    }
  });

  it('roundBps throws a RangeError when value * bps + 5000 is not a safe integer', () => {
    expect(roundBps(5, 1000)).toBe(1);
    expect(roundBps(4, 1000)).toBe(0);
    expect(() => roundBps(Number.MAX_SAFE_INTEGER, 2)).toThrow(RangeError);
    // The product alone is below 2^53, but adding the 5000 for rounding crosses it.
    expect(() => roundBps(Number.MAX_SAFE_INTEGER - 4999, 1)).toThrow(RangeError);
    expect(() => roundBps(Number.MAX_SAFE_INTEGER - 5000, 1)).not.toThrow();
    expect(() => roundBps(-1, 1000)).toThrow(RangeError);
    expect(() => roundBps(10, -1)).toThrow(RangeError);
    expect(() => roundBps(1.5, 1000)).toThrow(RangeError);
  });

  it('priceCart refuses a cart whose intermediates would leave the safe integers', () => {
    expect(() =>
      price([line('a', 1_000_000_000_000, 99)], 'BIG', [candidate('BIG', 9999)]),
    ).toThrow(RangeError);
  });
});

describe('U2: category and whole-order coupons choose their lines', () => {
  const cart = [
    line('sofa', 10000, 1, 'furniture'),
    line('laptop', 20000, 1, 'electronics'),
    line('notebook', 3000, 1, null),
  ];

  it('FURN15 discounts only the furniture line', () => {
    const { pricing, coupon } = price(cart, 'FURN15', [candidate('FURN15', 1500, 'furniture')]);
    expect(pricing.lines.map((l) => l.lineDiscountMinor)).toEqual([1500, 0, 0]);
    expect(coupon).toEqual({
      applied: true,
      code: 'FURN15',
      discountBps: 1500,
      category: 'furniture',
    });
  });

  it('SAVE10 discounts all three lines, the null-category one included', () => {
    const { pricing, coupon } = price(cart, 'SAVE10', [candidate('SAVE10', 1000)]);
    expect(pricing.lines.map((l) => l.lineDiscountMinor)).toEqual([1000, 2000, 300]);
    expect(coupon).toEqual({ applied: true, code: 'SAVE10', discountBps: 1000, category: null });
  });

  it('a null-category product never matches a category coupon', () => {
    const { pricing, coupon } = price([line('notebook', 3000, 1, null)], 'FURN15', [
      candidate('FURN15', 1500, 'furniture'),
    ]);
    expect(coupon).toEqual({ applied: false, reason: 'no_eligible_lines' });
    expect(pricing.discountMinor).toBe(0);
  });

  it('ELEC5 discounts only electronics lines when several categories are present', () => {
    const { pricing } = price(cart, 'ELEC5', [candidate('ELEC5', 500, 'electronics')]);
    expect(pricing.lines.map((l) => l.lineDiscountMinor)).toEqual([0, 1000, 0]);
  });
});

describe('U3: coupon rejections and code normalisation', () => {
  const one = (unit: number, category: Category | null = null) => [line('a', unit, 1, category)];

  it('unknown for a missing code, and for a code only another customer holds', () => {
    // `customerCoupons` holds only this customer's coupons, so another customer's code is simply absent.
    const mine = [candidate('SAVE10', 1000)];
    expect(price(one(1000), 'NOPE', mine).coupon).toEqual({ applied: false, reason: 'unknown' });
    expect(price(one(1000), 'VIP50', mine).coupon).toEqual({ applied: false, reason: 'unknown' });
    expect(price(one(1000), 'SAVE10', []).coupon).toEqual({ applied: false, reason: 'unknown' });
  });

  it('expired for OLD20', () => {
    const out = price(one(1000), 'OLD20', [candidate('OLD20', 2000, null, true)]);
    expect(out.coupon).toEqual({ applied: false, reason: 'expired' });
    expect(out.pricing.discountMinor).toBe(0);
  });

  it('no_eligible_lines for FURN15 on electronics only and on a null-category product only', () => {
    const furn = [candidate('FURN15', 1500, 'furniture')];
    expect(price(one(1000, 'electronics'), 'FURN15', furn).coupon).toEqual({
      applied: false,
      reason: 'no_eligible_lines',
    });
    expect(price(one(1000, null), 'FURN15', furn).coupon).toEqual({
      applied: false,
      reason: 'no_eligible_lines',
    });
  });

  it('no_effect for 1 bp on one minor unit and for a rate of 0 or -1', () => {
    expect(price(one(1), 'T', [candidate('T', 1)]).coupon).toEqual({
      applied: false,
      reason: 'no_effect',
    });
    expect(price(one(1000), 'Z', [candidate('Z', 0)]).coupon).toEqual({
      applied: false,
      reason: 'no_effect',
    });
    expect(price(one(1000), 'N', [candidate('N', -1)]).coupon).toEqual({
      applied: false,
      reason: 'no_effect',
    });
  });

  it('zero_total for 5000 bps on one minor unit, 9999 bps on a line of 5000, and 10000 bps', () => {
    expect(price(one(1), 'H', [candidate('H', 5000)]).coupon).toEqual({
      applied: false,
      reason: 'zero_total',
    });
    expect(price(one(5000), 'B', [candidate('B', 9999)]).coupon).toEqual({
      applied: false,
      reason: 'zero_total',
    });
    expect(price(one(1000), 'F', [candidate('F', 10000)]).coupon).toEqual({
      applied: false,
      reason: 'zero_total',
    });
    expect(price(one(1000), 'W', [candidate('W', 25000)]).coupon).toEqual({
      applied: false,
      reason: 'zero_total',
    });
  });

  it('a coupon that still leaves one minor unit applies (99.99% on 5001)', () => {
    const out = price(one(5001), 'B', [candidate('B', 9999)]);
    expect(out.coupon.applied).toBe(true);
    expect(out.pricing.netTotalMinor).toBe(1);
  });

  it('throws a RangeError for a rate that is not an integer', () => {
    expect(() => price(one(1000), 'X', [candidate('X', 1250.5)])).toThrow(RangeError);
    expect(() => price(one(1000), 'X', [candidate('X', 1250.5)])).toThrow(/not an integer/);
    expect(() => price(one(1000), 'X', [candidate('X', Number.NaN)])).toThrow(/not an integer/);
  });

  it('checks unknown, then expired, then eligible lines, then the price', () => {
    // An expired category coupon on the wrong category is reported as expired, not as ineligible.
    const coupons = [candidate('OLD', 1500, 'furniture', true)];
    expect(price(one(1000, 'electronics'), 'OLD', coupons).coupon).toEqual({
      applied: false,
      reason: 'expired',
    });
    // An ineligible coupon with a bad rate is reported as ineligible: the price is never computed.
    expect(
      price(one(1000, 'electronics'), 'BAD', [candidate('BAD', 0, 'furniture')]).coupon,
    ).toEqual({ applied: false, reason: 'no_eligible_lines' });
  });

  it('applies SAVE10 for " save10 " and returns the stored code', () => {
    const out = price(one(1000), ' save10 ', [candidate('SAVE10', 1000)]);
    expect(out.coupon).toEqual({
      applied: true,
      code: 'SAVE10',
      discountBps: 1000,
      category: null,
    });
    expect(out.pricing.discountMinor).toBe(100);
  });

  it('treats a blank, whitespace-only or null code as no coupon, with unchanged pricing', () => {
    const coupons = [candidate('SAVE10', 1000)];
    const bare = price(one(1000), null, []);
    for (const code of ['', '   ', '\t\n', null]) {
      const out = price(one(1000), code, coupons);
      expect(out.coupon, JSON.stringify(code)).toEqual({ applied: false, reason: null });
      expect(out.pricing).toEqual(bare.pricing);
    }
  });

  it('every rejected outcome returns the pricing without any discount', () => {
    const cases: [string | null, CouponCandidate[], CartLine[]][] = [
      ['NOPE', [candidate('SAVE10', 1000)], one(1000)],
      ['OLD', [candidate('OLD', 1000, null, true)], one(1000)],
      ['F', [candidate('F', 1500, 'furniture')], one(1000, 'electronics')],
      ['T', [candidate('T', 1)], one(1)],
      ['H', [candidate('H', 5000)], one(1)],
    ];
    for (const [code, coupons, lines] of cases) {
      const out = price(lines, code, coupons);
      expect(out.coupon.applied, String(code)).toBe(false);
      expect(out.pricing.discountMinor, String(code)).toBe(0);
      expect(out.pricing.lines.every((l) => l.lineDiscountMinor === 0)).toBe(true);
      expect(out.pricing.netTotalMinor).toBe(out.pricing.subtotalNetMinor);
    }
  });
});

describe('U4: the unit price in the customer currency', () => {
  it('is null when the product has no price in that currency', () => {
    expect(unitNetFor({ priceGbpMinor: 100, priceEurMinor: null }, 'EUR')).toBeNull();
    expect(unitNetFor({ priceGbpMinor: null, priceEurMinor: 250 }, 'GBP')).toBeNull();
  });

  it('is the price of the matching currency', () => {
    expect(unitNetFor({ priceGbpMinor: 100, priceEurMinor: null }, 'GBP')).toBe(100);
    expect(unitNetFor({ priceGbpMinor: null, priceEurMinor: 250 }, 'EUR')).toBe(250);
  });

  it('returns the matching currency when both are set', () => {
    expect(unitNetFor({ priceGbpMinor: 100, priceEurMinor: 120 }, 'GBP')).toBe(100);
    expect(unitNetFor({ priceGbpMinor: 100, priceEurMinor: 120 }, 'EUR')).toBe(120);
  });

  it('is null when both prices are null', () => {
    expect(unitNetFor({ priceGbpMinor: null, priceEurMinor: null }, 'GBP')).toBeNull();
    expect(unitNetFor({ priceGbpMinor: null, priceEurMinor: null }, 'EUR')).toBeNull();
  });
});
