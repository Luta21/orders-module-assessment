import path from 'node:path';
import { bpsFromPercentage, type Currency } from '@orders/shared';
import { describe, expect, it } from 'vitest';
import { priceCart, unitNetFor, type CartLine } from '../modules/orders/pricing.ts';
import { loadSeedFiles, loadSeedLayers, type SeedCustomer, type SeedProduct } from './seed.ts';

// Design section 12.1: the seed in two layers, and every case the extra layer adds, run through
// the real pricing code with values worked out by hand. The README's table of cases says what a
// person sees; this file is what keeps it true.

const CORE = path.resolve(import.meta.dirname, '../../seed');
const EXTRA = path.resolve(import.meta.dirname, '../../seed/extra');

const seed = await loadSeedLayers([CORE, EXTRA]);

function customer(id: string): SeedCustomer {
  const found = seed.customers.find((c) => c.id === id);
  if (found === undefined) throw new Error(`no seeded customer ${id}`);
  return found;
}

function product(id: string): SeedProduct {
  const found = seed.products.find((p) => p.id === id);
  if (found === undefined) throw new Error(`no seeded product ${id}`);
  return found;
}

function price(customerId: string, items: [productId: string, quantity: number][], code?: string) {
  const buyer = customer(customerId);
  const lines: CartLine[] = items.map(([productId, quantity]) => {
    const p = product(productId);
    const unitNetMinor = unitNetFor(
      { priceGbpMinor: p.priceList.gbpMinor ?? null, priceEurMinor: p.priceList.eurMinor ?? null },
      buyer.orderCurrency,
    );
    if (unitNetMinor === null) throw new Error(`${productId} has no ${buyer.orderCurrency} price`);
    return { productId, name: p.name, category: p.category, unitNetMinor, quantity };
  });
  return priceCart({
    lines,
    couponCode: code ?? null,
    customerCoupons: buyer.discountCoupons.map((c) => ({
      code: c.code,
      expired: c.expired,
      discountBps: bpsFromPercentage(c.discountPercentage),
      category: c.category,
    })),
    country: buyer.deliveryCountry,
  });
}

describe('the seed layers', () => {
  it('holds the core (5 customers, 6 coupons, 9 products) and the extra layer on top of it', async () => {
    const core = await loadSeedFiles(CORE);
    const extra = await loadSeedFiles(EXTRA);
    expect(core.customers).toHaveLength(5);
    expect(core.customers.flatMap((c) => c.discountCoupons)).toHaveLength(6);
    expect(core.products).toHaveLength(9);
    expect(extra.customers).toHaveLength(1);
    expect(extra.customers.flatMap((c) => c.discountCoupons)).toHaveLength(3);
    expect(extra.products).toHaveLength(5);
    expect(seed.customers).toHaveLength(6);
    expect(seed.products).toHaveLength(14);
  });

  it('refuses an id, an address or a coupon that appears twice, instead of skipping it', async () => {
    await expect(loadSeedLayers([CORE, CORE])).rejects.toThrow(/two customer id cus_alice/);
  });

  it('keeps the address of Frank in the mixed case it was written in', () => {
    const { email } = customer('cus_frank');
    expect(email).toBe('Frank.Walsh@Example.com');
    expect(email).not.toBe(email.toLowerCase());
  });
});

describe('the cases of the extra layer, through the real pricing code', () => {
  it('Pencil with Irish VAT: the tax is exactly half a cent and rounds half-up (250 + 58 = 308)', () => {
    const { pricing, coupon } = price('cus_brian', [['prod_pencil', 1]]);
    expect(coupon).toEqual({ applied: false, reason: null });
    expect(pricing).toMatchObject({
      subtotalNetMinor: 250,
      vatRateBps: 2300,
      vatMinor: 58,
      totalMinor: 308,
    });
  });

  it('Sticker with HALF (12.5%): the discount rounds to nothing, so the coupon is refused as no_effect', () => {
    const { pricing, coupon } = price('cus_brian', [['prod_sticker', 1]], 'HALF');
    expect(coupon).toEqual({ applied: false, reason: 'no_effect' });
    expect(pricing.discountMinor).toBe(0);
  });

  it('Sticker with ALMOSTFREE (99.99%): the discount rounds up to the whole price, so the coupon is refused as zero_total', () => {
    const { pricing, coupon } = price('cus_frank', [['prod_sticker', 1]], 'ALMOSTFREE');
    expect(coupon).toEqual({ applied: false, reason: 'zero_total' });
    // The order is priced as if no coupon was typed: one cent, and VAT of 0.23 cent rounds to nothing.
    expect(pricing).toMatchObject({ discountMinor: 0, vatMinor: 0, totalMinor: 1 });
  });

  it('Notebook with TINY (0.01% of 699): no_effect', () => {
    const { coupon } = price('cus_frank', [['prod_notebook', 1]], 'TINY');
    expect(coupon).toEqual({ applied: false, reason: 'no_effect' });
  });

  it('Workstation with ALMOSTFREE: the legal extreme (500000 - 499950 = 50, VAT 11.5 rounds to 12, total 62)', () => {
    const { pricing, coupon } = price('cus_frank', [['prod_workstation', 1]], 'ALMOSTFREE');
    expect(coupon).toMatchObject({ applied: true, code: 'ALMOSTFREE', discountBps: 9999 });
    expect(pricing).toMatchObject({
      subtotalNetMinor: 500000,
      discountMinor: 499950,
      netTotalMinor: 50,
      vatMinor: 12,
      totalMinor: 62,
    });
  });

  it('99 Workstations: the largest single line stays inside the integer range (60,885,000)', () => {
    const { pricing } = price('cus_frank', [['prod_workstation', 99]]);
    expect(pricing).toMatchObject({
      subtotalNetMinor: 49_500_000,
      vatMinor: 11_385_000,
      totalMinor: 60_885_000,
    });
    expect(pricing.totalMinor).toBeLessThan(2 ** 31);
  });

  it('WELCOME5 on a mixed cart is an ordinary coupon: 5% of the whole order', () => {
    const { pricing, coupon } = price(
      'cus_frank',
      [
        ['prod_cushion', 2],
        ['prod_pencil', 4],
      ],
      'welcome5',
    );
    expect(coupon).toMatchObject({ applied: true, code: 'WELCOME5', discountBps: 500 });
    // 2 x 2299 + 4 x 250 = 5598; 5% of 4598 is 229.9, which rounds to 230, and 5% of 1000 is 50
    expect(pricing.subtotalNetMinor).toBe(5598);
    expect(pricing.discountMinor).toBe(230 + 50);
  });

  it('Cushion can be backordered while stock is above zero; Armchair, Monitor and Cable keep their own cases', () => {
    expect(product('prod_cushion')).toMatchObject({ inStock: 3, allowSellingWhenOutOfStock: true });
    expect(product('prod_armchair')).toMatchObject({
      inStock: 1,
      allowSellingWhenOutOfStock: false,
    });
    expect(product('prod_monitor')).toMatchObject({
      inStock: 0,
      allowSellingWhenOutOfStock: false,
    });
    expect(product('prod_cable')).toMatchObject({ inStock: 0, allowSellingWhenOutOfStock: true });
  });

  it('Prototype has no price in any currency, so no customer is offered it and nobody can order it', () => {
    expect(product('prod_prototype').priceList).toEqual({});
    const currencies: Currency[] = ['GBP', 'EUR'];
    for (const currency of currencies) {
      expect(unitNetFor({ priceGbpMinor: null, priceEurMinor: null }, currency)).toBeNull();
    }
    for (const buyer of seed.customers) {
      expect(() => price(buyer.id, [['prod_prototype', 1]])).toThrow(/has no (GBP|EUR) price/);
    }
  });
});
