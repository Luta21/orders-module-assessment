// Pricing vectors P01 to P51 (design sections 7, 13 and 16; calls C6 and C23).
//
// Every `expected` price below was derived BY HAND (the arithmetic is in `note` where it is not obvious), then
// checked by `pricingOracle.ts` against an exact BigInt reference. They are the data of tests U1 to U3.
//
// Rules applied (design section 7):
//   line_discount = round-half-up(line_net * discount_bps / 10000), eligible lines only
//   net_total     = sum(line_net) - sum(line_discount)          (discount is applied BEFORE VAT)
//   vat           = round-half-up(net_total * vat_bps / 10000)  (once per order; call C6, confirmed 2026-12-09)
//   A coupon is applied only if it changes the price and leaves a total above zero (call C23); otherwise the
//   case is `rejected` with the first reason that holds, in this order: no_eligible_lines, no_effect, zero_total.
//   (`unknown` and `expired` concern the customer's coupon list, not the price, so no vector uses them.)
//
// CHANGED VECTORS. These eight were re-derived under C23. The earlier vector set (the working copy written
// before C23 existed) accepted each of them and priced it; the rules now reject them. Evidence that stale
// data was re-run: the old expectations were first confirmed unchanged for the unchanged formulas
// (`node run-pricing.ts` in the working contracts: 51 cases asserted), then each coupon vector was re-checked
// against C23 by the independent oracle (`referenceCouponRejection`), and `pricingOracle.ts` asserts that the
// set of rejected ids below is exactly this list.
//
//   P20  no_effect         0.01% of 1 is 0.0001, which rounds to 0: the coupon changes nothing (was: accepted, discount 0).
//   P22  no_effect         0.01% of 4999 is 0.4999, which rounds to 0: the coupon changes nothing (was: accepted, discount 0).
//   P25  zero_total        99.99% of 5000 is 4999.5, a tie that rounds up to 5000: net 0 (was: priced as a zero-value order).
//   P26  zero_total        99.99% of 1 is 0.9999, which rounds to 1: net 0 (was: priced as a zero-value order).
//   P32  no_eligible_lines furniture coupon, only a null-category product: no line matches, so the coupon is rejected
//                          before any price is computed (was: accepted and flagged `no_matching_lines`).
//   P48  zero_total        50% of 1 is 0.5, a tie that rounds up to 1: net 0 (was: priced as a zero-value order).
//   P49  zero_total        90% of 5 is 4.5, which rounds up to 5: net 0 (was: priced as a zero-value order).
//   P50  zero_total        99% of 50 is 49.5, which rounds up to 50: net 0 (the threshold; P51 at 51 still prices, net 1).
//
// Unchanged on purpose: the vectors without a coupon, the tie vectors (P02 to P06, P13 to P18, P21), the
// maximum carts (P41 to P46) and P33 to P38. Raw request lines are capped at 50 (design section 7); every
// vector here is already a normalised cart of at most 20 distinct lines, so none of them uses that cap.
//
// `CaseLine` is structurally the `CartLine` of `modules/orders/pricing.ts` (task 4.3): the cases are assignable to it.

import type { Category, CouponRejection, Country } from '@orders/shared';

export type CaseLine = {
  productId: string;
  name: string;
  category: Category | null;
  unitNetMinor: number;
  quantity: number;
};

export type CaseCoupon = { code: string; discountBps: number; category: Category | null };

export type Expected = {
  subtotal: number;
  discount: number;
  net: number;
  vat: number;
  total: number;
};

export type PriceCase = {
  id: string;
  title: string;
  country: Country;
  coupon: CaseCoupon | null;
  lines: CaseLine[];
  expected: Expected | { rejected: CouponRejection };
  /** Where the vector exercises a design choice (C6) or a limit. */
  flags?: readonly string[];
  note?: string;
};

/** The vectors whose outcome changed under C23, with the reason (the list in the file header, as data). */
export const CHANGED_VECTORS: Readonly<Record<string, CouponRejection>> = {
  P20: 'no_effect',
  P22: 'no_effect',
  P25: 'zero_total',
  P26: 'zero_total',
  P32: 'no_eligible_lines',
  P48: 'zero_total',
  P49: 'zero_total',
  P50: 'zero_total',
};

const ln = (
  productId: string,
  unitNetMinor: number,
  quantity: number,
  category: Category | null = null,
): CaseLine => ({ productId, name: `Product ${productId}`, category, unitNetMinor, quantity });

const cp = (code: string, discountBps: number, category: Category | null = null): CaseCoupon => ({
  code,
  discountBps,
  category,
});

const h = (
  subtotal: number,
  discount: number,
  net: number,
  vat: number,
  total: number,
): Expected => ({ subtotal, discount, net, vat, total });

const rejected = (reason: CouponRejection): { rejected: CouponRejection } => ({ rejected: reason });

const twenty = (unit: number, qty: number, cat: (i: number) => Category | null): CaseLine[] =>
  Array.from({ length: 20 }, (_, i) => ln(`p${String(i + 1).padStart(2, '0')}`, unit, qty, cat(i)));

export const CASES: PriceCase[] = [
  // ---- VAT only ---------------------------------------------------------------------------------
  {
    id: 'P01',
    title: 'GB 20%, exact, no coupon',
    country: 'GB',
    coupon: null,
    lines: [ln('a', 1000, 1)],
    expected: h(1000, 0, 1000, 200, 1200),
  },
  {
    id: 'P02',
    title: 'IE 23%, tie at exactly .5 rounds UP (net 50)',
    country: 'IE',
    coupon: null,
    lines: [ln('a', 50, 1)],
    expected: h(50, 0, 50, 12, 62),
    note: '50*2300 = 115000 -> 11.5 -> 12',
  },
  {
    id: 'P03',
    title: 'IE 23%, tie, qty 3 (net 150)',
    country: 'IE',
    coupon: null,
    lines: [ln('a', 50, 3)],
    expected: h(150, 0, 150, 35, 185),
    note: '345000 -> 34.5 -> 35',
  },
  {
    id: 'P04',
    title: 'IE 23%, tie (net 250)',
    country: 'IE',
    coupon: null,
    lines: [ln('a', 250, 1)],
    expected: h(250, 0, 250, 58, 308),
    note: '575000 -> 57.5 -> 58',
  },
  {
    id: 'P05',
    title: 'IE 23%, just below tie (net 49)',
    country: 'IE',
    coupon: null,
    lines: [ln('a', 49, 1)],
    expected: h(49, 0, 49, 11, 60),
    note: '112700 -> 11.27 -> 11',
  },
  {
    id: 'P06',
    title: 'IE 23%, just above tie (net 51)',
    country: 'IE',
    coupon: null,
    lines: [ln('a', 51, 1)],
    expected: h(51, 0, 51, 12, 63),
    note: '117300 -> 11.73 -> 12',
  },
  {
    id: 'P07',
    title: 'GB 20%, 0.6 rounds up (net 3)',
    country: 'GB',
    coupon: null,
    lines: [ln('a', 3, 1)],
    expected: h(3, 0, 3, 1, 4),
    note: 'GB can never hit exactly .5 (an integer times 0.2 has a fractional part that is a multiple of 0.2)',
  },
  {
    id: 'P08',
    title: 'GB 20%, 0.4 rounds down (net 2)',
    country: 'GB',
    coupon: null,
    lines: [ln('a', 2, 1)],
    expected: h(2, 0, 2, 0, 2),
  },
  {
    id: 'P09',
    title: 'one-minor-unit price, IE',
    country: 'IE',
    coupon: null,
    lines: [ln('a', 1, 1)],
    expected: h(1, 0, 1, 0, 1),
    note: '0.23 -> 0',
  },
  {
    id: 'P10',
    title: 'one-minor-unit price, GB',
    country: 'GB',
    coupon: null,
    lines: [ln('a', 1, 1)],
    expected: h(1, 0, 1, 0, 1),
    note: '0.2 -> 0',
  },
  {
    id: 'P11',
    title: 'one-minor-unit price x 99, GB',
    country: 'GB',
    coupon: null,
    lines: [ln('a', 1, 99)],
    expected: h(99, 0, 99, 20, 119),
    note: '19.8 -> 20',
  },
  {
    id: 'P12',
    title: 'IE 23% on exactly 100000 (exact, no rounding)',
    country: 'IE',
    coupon: null,
    lines: [ln('a', 100000, 1)],
    expected: h(100000, 0, 100000, 23000, 123000),
  },

  // ---- Discount ties and small amounts ----------------------------------------------------------
  {
    id: 'P13',
    title: '10% whole-order, tie at .5 (line 5)',
    country: 'GB',
    coupon: cp('SAVE10', 1000),
    lines: [ln('a', 5, 1)],
    expected: h(5, 1, 4, 1, 5),
    note: '5*1000 = 5000 -> 0.5 -> 1 (half-even would give 0); vat 4*0.2 = 0.8 -> 1',
  },
  {
    id: 'P14',
    title: '12.5% whole-order, tie (line 4)',
    country: 'IE',
    coupon: cp('HALF', 1250),
    lines: [ln('a', 4, 1)],
    expected: h(4, 1, 3, 1, 4),
    note: '4*1250 = 5000 -> 0.5 -> 1; vat 3*0.23 = 0.69 -> 1',
  },
  {
    id: 'P15',
    title: '12.5% whole-order, tie at 1.5 (line 12)',
    country: 'IE',
    coupon: cp('HALF', 1250),
    lines: [ln('a', 12, 1)],
    expected: h(12, 2, 10, 2, 12),
    note: '15000 -> 1.5 -> 2; vat 10*0.23 = 2.3 -> 2',
  },
  {
    id: 'P16',
    title: '12.5% whole-order on 1000 (fractional percent, exact)',
    country: 'IE',
    coupon: cp('HALF', 1250),
    lines: [ln('a', 1000, 1)],
    expected: h(1000, 125, 875, 201, 1076),
    note: '875*0.23 = 201.25 -> 201',
  },
  {
    id: 'P17',
    title: '5% electronics, tie (line 10)',
    country: 'GB',
    coupon: cp('ELEC5', 500, 'electronics'),
    lines: [ln('a', 10, 1, 'electronics')],
    expected: h(10, 1, 9, 2, 11),
    note: '10*500 = 5000 -> 0.5 -> 1; vat 9*0.2 = 1.8 -> 2',
  },
  {
    id: 'P18',
    title: '15% furniture, tie at 1.5 (line 10)',
    country: 'GB',
    coupon: cp('FURN15', 1500, 'furniture'),
    lines: [ln('a', 10, 1, 'furniture')],
    expected: h(10, 2, 8, 2, 10),
    note: '15000 -> 1.5 -> 2; vat 8*0.2 = 1.6 -> 2',
  },
  {
    id: 'P19',
    title: '0.01% (1 bp) on 10000',
    country: 'GB',
    coupon: cp('TINY', 1),
    lines: [ln('a', 10000, 1)],
    expected: h(10000, 1, 9999, 2000, 11999),
    note: 'disc exactly 1.0; vat 9999*0.2 = 1999.8 -> 2000',
  },
  {
    id: 'P20',
    title: '0.01% on one minor unit: the discount rounds to nothing, so the coupon is rejected',
    country: 'GB',
    coupon: cp('TINY', 1),
    lines: [ln('a', 1, 1)],
    expected: rejected('no_effect'),
    flags: ['changed_c23'],
    note: '1*1 = 1 -> 0.0001 -> 0; the discount is 0 on every line',
  },
  {
    id: 'P21',
    title: '0.01% tie on 5000 rounds up',
    country: 'GB',
    coupon: cp('TINY', 1),
    lines: [ln('a', 5000, 1)],
    expected: h(5000, 1, 4999, 1000, 5999),
    note: '5000*1 = 5000 -> 0.5 -> 1; vat 4999*0.2 = 999.8 -> 1000',
  },
  {
    id: 'P22',
    title: '0.01% just below tie on 4999 rounds down to nothing, so the coupon is rejected',
    country: 'GB',
    coupon: cp('TINY', 1),
    lines: [ln('a', 4999, 1)],
    expected: rejected('no_effect'),
    flags: ['changed_c23'],
    note: '4999*1 = 4999 -> 0.4999 -> 0',
  },
  {
    id: 'P23',
    title: '99.99% on 10000',
    country: 'GB',
    coupon: cp('BIG', 9999),
    lines: [ln('a', 10000, 1)],
    expected: h(10000, 9999, 1, 0, 1),
    note: 'disc exactly 9999; net 1; vat 0.2 -> 0',
  },
  {
    id: 'P24',
    title: '99.99% on 5001: net 1',
    country: 'GB',
    coupon: cp('BIG', 9999),
    lines: [ln('a', 5001, 1)],
    expected: h(5001, 5000, 1, 0, 1),
    note: '5001*0.9999 = 5000.4999 -> 5000',
  },
  {
    id: 'P25',
    title: '99.99% on 5000 frees the line (net 0), so the coupon is rejected',
    country: 'GB',
    coupon: cp('BIG', 9999),
    lines: [ln('a', 5000, 1)],
    expected: rejected('zero_total'),
    flags: ['changed_c23', 'zero_total'],
    note: '5000*0.9999 = 4999.5 -> tie -> 5000; net 0',
  },
  {
    id: 'P26',
    title: '99.99% on one minor unit frees the line (net 0), so the coupon is rejected',
    country: 'GB',
    coupon: cp('BIG', 9999),
    lines: [ln('a', 1, 1)],
    expected: rejected('zero_total'),
    flags: ['changed_c23', 'zero_total'],
    note: '0.9999 -> 1; net 0',
  },

  // ---- Multi-line carts, category subsets -------------------------------------------------------
  {
    id: 'P27',
    title: 'SAVE10 whole-order, three lines, GB',
    country: 'GB',
    coupon: cp('SAVE10', 1000),
    lines: [ln('a', 1999, 2), ln('b', 4500, 1), ln('c', 250, 3)],
    expected: h(9248, 925, 8323, 1665, 9988),
    note: 'line nets 3998 + 4500 + 750; line discounts 400 + 450 + 75; vat 8323*0.2 = 1664.6 -> 1665',
  },
  {
    id: 'P28',
    title: 'FURN15 on a subset (Sofa only), GB',
    country: 'GB',
    coupon: cp('FURN15', 1500, 'furniture'),
    lines: [
      ln('sofa', 59999, 1, 'furniture'),
      ln('laptop', 89999, 1, 'electronics'),
      ln('notebook', 499, 2, null),
    ],
    expected: h(150996, 9000, 141996, 28399, 170395),
    note: '59999*0.15 = 8999.85 -> 9000; vat 141996*0.2 = 28399.2 -> 28399',
  },
  {
    id: 'P29',
    title: 'ELEC5 on a subset (two electronics lines, one furniture), IE',
    country: 'IE',
    coupon: cp('ELEC5', 500, 'electronics'),
    lines: [
      ln('hp', 9999, 2, 'electronics'),
      ln('cable', 1250, 1, 'electronics'),
      ln('sofa', 40000, 1, 'furniture'),
    ],
    expected: h(61248, 1063, 60185, 13843, 74028),
    note: '19998*0.05 = 999.9 -> 1000; 1250*0.05 = 62.5 -> 63; vat 60185*0.23 = 13842.55 -> 13843',
  },
  {
    id: 'P30',
    title: 'HALF 12.5% whole-order, IE',
    country: 'IE',
    coupon: cp('HALF', 1250),
    lines: [ln('hp', 7999, 3, 'electronics'), ln('cable', 899, 1, 'electronics')],
    expected: h(24896, 3112, 21784, 5010, 26794),
    note: '23997*0.125 = 2999.625 -> 3000; 899*0.125 = 112.375 -> 112; vat 21784*0.23 = 5010.32 -> 5010',
  },
  {
    id: 'P31',
    title: 'whole-order coupon applies to a null-category product',
    country: 'GB',
    coupon: cp('SAVE10', 1000),
    lines: [ln('notebook', 499, 2, null)],
    expected: h(998, 100, 898, 180, 1078),
    note: '99.8 -> 100; vat 179.6 -> 180',
  },
  {
    id: 'P32',
    title:
      'category coupon, only a null-category product in the cart: no eligible line, so the coupon is rejected',
    country: 'GB',
    coupon: cp('FURN15', 1500, 'furniture'),
    lines: [ln('notebook', 499, 2, null)],
    expected: rejected('no_eligible_lines'),
    flags: ['changed_c23'],
    note: 'a null-category product never matches a category coupon',
  },

  // ---- Where the design's rounding choices (C6) matter ------------------------------------------
  {
    id: 'P33',
    title: 'VAT once per order vs per line: IE, three lines of 50',
    country: 'IE',
    coupon: null,
    lines: [ln('a', 50, 1), ln('b', 50, 1), ln('c', 50, 1)],
    expected: h(150, 0, 150, 35, 185),
    flags: ['vat_choice_matters'],
    note: 'per order 34.5 -> 35; per line 11.5 -> 12 each = 36',
  },
  {
    id: 'P34',
    title: 'VAT once per order vs per line: GB, three lines of 3',
    country: 'GB',
    coupon: null,
    lines: [ln('a', 3, 1), ln('b', 3, 1), ln('c', 3, 1)],
    expected: h(9, 0, 9, 2, 11),
    flags: ['vat_choice_matters'],
    note: 'per order 1.8 -> 2; per line 0.6 -> 1 each = 3',
  },
  {
    id: 'P35',
    title: 'VAT once per order vs per line: IE, twenty lines of one minor unit',
    country: 'IE',
    coupon: null,
    lines: twenty(1, 1, () => null),
    expected: h(20, 0, 20, 5, 25),
    flags: ['vat_choice_matters'],
    note: 'per order 4.6 -> 5; per line 0.23 -> 0 each = 0',
  },
  {
    id: 'P36',
    title: 'discount per line vs order level: three lines of 5 at 10%',
    country: 'GB',
    coupon: cp('SAVE10', 1000),
    lines: [ln('a', 5, 1), ln('b', 5, 1), ln('c', 5, 1)],
    expected: h(15, 3, 12, 2, 14),
    flags: ['discount_choice_matters'],
    note: 'per line 0.5 -> 1 each = 3; order level 1.5 -> 2',
  },
  {
    id: 'P37',
    title: 'discount per line vs order level: two lines of 25 at 10%',
    country: 'GB',
    coupon: cp('SAVE10', 1000),
    lines: [ln('a', 25, 1), ln('b', 25, 1)],
    expected: h(50, 6, 44, 9, 53),
    flags: ['discount_choice_matters'],
    note: 'per line 2.5 -> 3 each = 6; order level 5.0 -> 5; vat 44*0.2 = 8.8 -> 9',
  },
  {
    id: 'P38',
    title: '10% on one minor unit x 99',
    country: 'GB',
    coupon: cp('SAVE10', 1000),
    lines: [ln('a', 1, 99)],
    expected: h(99, 10, 89, 18, 107),
    note: '9.9 -> 10; vat 17.8 -> 18',
  },

  // ---- Caps: maximum price and quantity; int4 and 2^53 ------------------------------------------
  {
    id: 'P39',
    title: 'maximum unit price, quantity 1, IE',
    country: 'IE',
    coupon: null,
    lines: [ln('a', 500000, 1)],
    expected: h(500000, 0, 500000, 115000, 615000),
  },
  {
    id: 'P40',
    title: 'maximum line 500000 x 99, GB',
    country: 'GB',
    coupon: null,
    lines: [ln('a', 500000, 99)],
    expected: h(49500000, 0, 49500000, 9900000, 59400000),
  },
  {
    id: 'P41',
    title: 'MAX CART 20 lines x 99 x 500000, IE 23%',
    country: 'IE',
    coupon: null,
    lines: twenty(500000, 99, () => null),
    expected: h(990000000, 0, 990000000, 227700000, 1217700000),
    flags: ['max_cart'],
  },
  {
    id: 'P42',
    title: 'MAX CART, GB 20%',
    country: 'GB',
    coupon: null,
    lines: twenty(500000, 99, () => null),
    expected: h(990000000, 0, 990000000, 198000000, 1188000000),
    flags: ['max_cart'],
  },
  {
    id: 'P43',
    title: 'MAX CART + 99.99% whole-order, IE',
    country: 'IE',
    coupon: cp('BIG', 9999),
    lines: twenty(500000, 99, () => null),
    expected: h(990000000, 989901000, 99000, 22770, 121770),
    flags: ['max_cart'],
    note: 'per line 49,500,000*0.9999 = 49,495,050 exactly; net 4,950 per line',
  },
  {
    id: 'P44',
    title: 'MAX CART + 0.01% whole-order, IE',
    country: 'IE',
    coupon: cp('TINY', 1),
    lines: twenty(500000, 99, () => null),
    expected: h(990000000, 99000, 989901000, 227677230, 1217578230),
    flags: ['max_cart'],
    note: 'per line 4950.0 -> 4950 (+0.5 floors back to 4950)',
  },
  {
    id: 'P45',
    title: 'MAX CART + 12.5% whole-order, IE',
    country: 'IE',
    coupon: cp('HALF', 1250),
    lines: twenty(500000, 99, () => null),
    expected: h(990000000, 123750000, 866250000, 199237500, 1065487500),
    flags: ['max_cart'],
  },
  {
    id: 'P46',
    title: 'MAX CART, ten furniture + ten electronics lines, FURN15, IE',
    country: 'IE',
    coupon: cp('FURN15', 1500, 'furniture'),
    lines: twenty(500000, 99, (i) => (i < 10 ? 'furniture' : 'electronics')),
    expected: h(990000000, 74250000, 915750000, 210622500, 1126372500),
    flags: ['max_cart'],
  },
  {
    id: 'P47',
    title: 'twenty distinct lines, varied prices and quantities, 7.5% whole-order, IE',
    country: 'IE',
    coupon: cp('SEVENFIVE', 750),
    lines: Array.from({ length: 20 }, (_, k) =>
      ln(`q${k + 1}`, 1000 + 7 * (k + 1), k + 1, k % 2 === 0 ? 'furniture' : 'electronics'),
    ),
    expected: h(230090, 17260, 212830, 48951, 261781),
    note: 'subtotal = 1000*210 + 7*2870 = 230,090; line discounts 76 152 230 308 388 469 551 634 718 803 889 976 1064 1153 1243 1334 1427 1520 1615 1710 sum to 17,260 (exact rationals, half-up); vat 212830*0.23 = 48950.9 -> 48951',
  },

  // ---- Zero-total reachability: a line is free when n * (10000 - bps) <= 5000 --------------------
  {
    id: 'P48',
    title:
      '50% on one minor unit frees the line (a tie rounds up to a full discount), so the coupon is rejected',
    country: 'GB',
    coupon: cp('HALF', 5000),
    lines: [ln('a', 1, 1)],
    expected: rejected('zero_total'),
    flags: ['changed_c23', 'zero_total'],
    note: '1*5000 = 5000; (5000+5000)/10000 = 1',
  },
  {
    id: 'P49',
    title: '90% on a line of 5 frees the line, so the coupon is rejected',
    country: 'GB',
    coupon: cp('NINETY', 9000),
    lines: [ln('a', 5, 1)],
    expected: rejected('zero_total'),
    flags: ['changed_c23', 'zero_total'],
    note: '5*9000 = 45000; (45000+5000)/10000 = 5',
  },
  {
    id: 'P50',
    title: '99% on a line of 50 frees the line (threshold), so the coupon is rejected',
    country: 'GB',
    coupon: cp('NN', 9900),
    lines: [ln('a', 50, 1)],
    expected: rejected('zero_total'),
    flags: ['changed_c23', 'zero_total'],
    note: '50*9900 = 495000; (495000+5000)/10000 = 50',
  },
  {
    id: 'P51',
    title: '99% on a line of 51: one past the threshold, net 1',
    country: 'GB',
    coupon: cp('NN', 9900),
    lines: [ln('a', 51, 1)],
    expected: h(51, 50, 1, 0, 1),
    note: '51*9900 = 504900; (504900+5000)/10000 = 50; net 1; VAT (1*2000+5000)/10000 = 0',
  },
];
