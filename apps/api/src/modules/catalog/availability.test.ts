import { describe, expect, it } from 'vitest';
import { describeStock } from './availability.ts';

// Design section 9, `GET /products`: `in_stock` when stock is above 0, `backorder` when stock is 0
// or below and backorders are allowed, `sold_out` otherwise; `maxQuantity` is 0 when sold out, 99
// for any product that allows backorders, and `min(99, stock)` for the rest.

describe('describeStock', () => {
  it.each([
    // [label, inStock, allowBackorder, availability, maxQuantity]
    ['stock 5, no backorder', 5, false, 'in_stock', 5],
    ['stock 100 is capped at 99', 100, false, 'in_stock', 99],
    ['stock 99 is not capped', 99, false, 'in_stock', 99],
    ['stock 1', 1, false, 'in_stock', 1],
    ['stock 0 with backorder', 0, true, 'backorder', 99],
    ['negative stock with backorder (backordered units are sold)', -4, true, 'backorder', 99],
    ['stock 7 with backorder still allows 99', 7, true, 'in_stock', 99],
    ['stock 1 with backorder allows 99', 1, true, 'in_stock', 99],
    ['stock 0 without backorder', 0, false, 'sold_out', 0],
    ['negative stock without backorder (cannot happen, still sold out)', -2, false, 'sold_out', 0],
  ] as const)('%s', (_label, inStock, allowBackorder, availability, maxQuantity) => {
    expect(describeStock({ inStock, allowBackorder })).toEqual({ availability, maxQuantity });
  });
});
