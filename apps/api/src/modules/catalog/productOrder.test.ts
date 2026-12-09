import { describe, expect, it } from 'vitest';
import { compareProductIds } from './productOrder.ts';

// Every place that locks several product rows (stock reservation, release, restock) has to take
// them in one order, or two carts that share products can deadlock. This is that order.

describe('compareProductIds', () => {
  const shuffled = ['prod_c', 'prod_B', 'prod_10', 'prod_a', 'prod_9', 'prod_A'];

  it('orders by UTF-16 code unit, which is what Array.prototype.sort does by default', () => {
    const expected = [...shuffled].sort();
    expect([...shuffled].sort(compareProductIds)).toEqual(expected);
    expect(expected).toEqual(['prod_10', 'prod_9', 'prod_A', 'prod_B', 'prod_a', 'prod_c']);
  });

  it('is not the locale order: upper case sorts before lower case', () => {
    // The pair that tells the two orders apart. If this runtime's locale order did not differ, the
    // assertion on compareProductIds below would prove nothing.
    expect('prod_B'.localeCompare('prod_a')).toBeGreaterThan(0);
    expect(compareProductIds('prod_B', 'prod_a')).toBeLessThan(0);
    expect(compareProductIds('prod_a', 'prod_B')).toBeGreaterThan(0);
  });

  it('is not numeric order: "prod_10" comes before "prod_9"', () => {
    expect(compareProductIds('prod_10', 'prod_9')).toBeLessThan(0);
  });

  it('returns 0 for equal ids and is antisymmetric', () => {
    expect(compareProductIds('prod_a', 'prod_a')).toBe(0);
    for (const a of shuffled) {
      for (const b of shuffled) {
        expect(Math.sign(compareProductIds(a, b)) + Math.sign(compareProductIds(b, a))).toBe(0);
      }
    }
  });

  it('puts a prefix before its extensions', () => {
    expect(compareProductIds('prod', 'prod_a')).toBeLessThan(0);
  });

  it('gives the same order whatever the input order', () => {
    const forwards = [...shuffled].sort(compareProductIds);
    const backwards = [...shuffled].reverse().sort(compareProductIds);
    expect(backwards).toEqual(forwards);
  });
});
