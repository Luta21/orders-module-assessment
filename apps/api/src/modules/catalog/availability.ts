import type { Availability } from '@orders/shared';

// Stock as the shop shows it (design section 9, `GET /products`). Pure: no I/O, no clock.
//
//   in_stock   stock is above 0
//   backorder  stock is 0 or below and the product allows selling when out of stock
//   sold_out   stock is 0 or below and it does not
//
// `maxQuantity` is what one order can take: 0 when sold out, 99 for any product that allows
// backorders (it is sold beyond its stock, so stock does not limit it), otherwise the smaller of
// 99 and the stock. 99 is the per-line limit of an order (`order_lines.quantity`).
const MAX_QUANTITY = 99;

export function describeStock(p: { inStock: number; allowBackorder: boolean }): {
  availability: Availability;
  maxQuantity: number;
} {
  if (p.allowBackorder) {
    return { availability: p.inStock > 0 ? 'in_stock' : 'backorder', maxQuantity: MAX_QUANTITY };
  }
  if (p.inStock > 0) {
    return { availability: 'in_stock', maxQuantity: Math.min(MAX_QUANTITY, p.inStock) };
  }
  return { availability: 'sold_out', maxQuantity: 0 };
}
