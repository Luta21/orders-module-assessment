import type { ProductDto, QuoteRequest } from '@orders/shared';
import { CART_KEY } from '../../customer/CustomerContext.tsx';

// The cart is lines and a coupon text, nothing else: totals always come from the server's quote
// (design section 11). It lives in `localStorage` (the plan's call, task 11.2), and the whole
// read and write of that storage is in `loadCart` and `saveCart`, so changing where it lives, or
// dropping persistence, touches only those two functions.

export type CartLine = { productId: string; quantity: number };
export type Cart = { lines: CartLine[]; coupon: string };

export const emptyCart: Cart = { lines: [], coupon: '' };

/** The server's limits for one line and for the coupon text (`CartLineRequest`, `QuoteRequest`). */
export const MAX_QUANTITY = 99;
const MAX_COUPON_LENGTH = 64;

function isLine(value: unknown): value is CartLine {
  if (typeof value !== 'object' || value === null) return false;
  const { productId, quantity } = value as { productId?: unknown; quantity?: unknown };
  return (
    typeof productId === 'string' &&
    productId.length >= 1 &&
    productId.length <= 64 &&
    typeof quantity === 'number' &&
    Number.isInteger(quantity) &&
    quantity >= 1 &&
    quantity <= MAX_QUANTITY
  );
}

/** Reads the stored cart; a value that is missing, does not parse or has the wrong shape is empty. */
export function loadCart(): Cart {
  try {
    const raw = localStorage.getItem(CART_KEY);
    if (raw === null) return emptyCart;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return emptyCart;
    const { lines, coupon } = value as { lines?: unknown; coupon?: unknown };
    const seen = new Set<string>();
    const kept: CartLine[] = [];
    if (Array.isArray(lines)) {
      for (const line of lines as unknown[]) {
        if (!isLine(line) || seen.has(line.productId)) continue;
        seen.add(line.productId);
        kept.push({ productId: line.productId, quantity: line.quantity });
      }
    }
    return {
      lines: kept,
      coupon: typeof coupon === 'string' ? coupon.slice(0, MAX_COUPON_LENGTH) : '',
    };
  } catch {
    // Storage that is not available, or a value that does not parse: an empty cart.
    return emptyCart;
  }
}

/** Stores the cart; an empty cart removes the key. */
export function saveCart(cart: Cart): void {
  try {
    if (cart.lines.length === 0 && cart.coupon === '') localStorage.removeItem(CART_KEY);
    else localStorage.setItem(CART_KEY, JSON.stringify(cart));
  } catch {
    // Storage full or blocked: the cart stays for this page only.
  }
}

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

/**
 * Brings a stored cart in line with the catalogue it is about to be priced against: a product that
 * is gone or sold out leaves the cart, and a quantity above what can be bought comes down to it.
 * `changed` tells the page to say so.
 */
export function reconcileCart(
  cart: Cart,
  products: readonly ProductDto[],
): { cart: Cart; changed: boolean } {
  const byId = new Map(products.map((product) => [product.id, product]));
  const lines: CartLine[] = [];
  let changed = false;
  for (const line of cart.lines) {
    const product = byId.get(line.productId);
    if (product === undefined || product.maxQuantity < 1) {
      changed = true;
      continue;
    }
    const quantity = Math.min(line.quantity, product.maxQuantity);
    if (quantity !== line.quantity) changed = true;
    lines.push({ productId: line.productId, quantity });
  }
  return { cart: changed ? { ...cart, lines } : cart, changed };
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
