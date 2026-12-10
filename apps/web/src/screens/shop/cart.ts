import type { QuoteRequest } from '@orders/shared';

// The cart is lines and a coupon text, nothing else: totals always come from the server's quote.
// It lives in memory only (design section 11: no cart persistence across reloads), so a reload or a
// new visit starts with an empty cart; nothing here reads or writes browser storage.

export type CartLine = { productId: string; quantity: number };
export type Cart = { lines: CartLine[]; coupon: string };

export const emptyCart: Cart = { lines: [], coupon: '' };

/** The server's limit for one line (`CartLineRequest`). */
export const MAX_QUANTITY = 99;

/** The quantity of one product in the cart, 0 when it is not there. */
export function quantityOf(cart: Cart, productId: string): number {
  return cart.lines.find((line) => line.productId === productId)?.quantity ?? 0;
}

/** A new cart with the product's quantity set (clamped to 0 to 99); 0 removes the line. */
export function withQuantity(cart: Cart, productId: string, quantity: number): Cart {
  const next = Math.max(0, Math.min(MAX_QUANTITY, Math.trunc(quantity)));
  const exists = cart.lines.some((line) => line.productId === productId);
  if (next === 0) {
    return { ...cart, lines: cart.lines.filter((line) => line.productId !== productId) };
  }
  if (!exists) return { ...cart, lines: [...cart.lines, { productId, quantity: next }] };
  return {
    ...cart,
    lines: cart.lines.map((line) =>
      line.productId === productId ? { ...line, quantity: next } : line,
    ),
  };
}

// JavaScript compares strings by UTF-16 code unit, the order the server sorts product ids in.
function byProductId(a: CartLine, b: CartLine): number {
  return a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0;
}

/**
 * What identifies "the same order request": the lines sorted by product id and the coupon trimmed
 * and upper-cased, the same intent the server hashes (design section 8). Two carts with the same
 * fingerprint may share an idempotency key; any other change mints a new one.
 */
export function cartFingerprint(cart: Cart): string {
  const lines = [...cart.lines].sort(byProductId).map((line) => [line.productId, line.quantity]);
  return JSON.stringify({ lines, coupon: cart.coupon.trim().toUpperCase() });
}

/** The body of the quote and order requests; a blank coupon is left out. */
export function quoteRequestFor(email: string, cart: Cart): QuoteRequest {
  const couponCode = cart.coupon.trim();
  return {
    email,
    lines: cart.lines.map(({ productId, quantity }) => ({ productId, quantity })),
    ...(couponCode === '' ? {} : { couponCode }),
  };
}
