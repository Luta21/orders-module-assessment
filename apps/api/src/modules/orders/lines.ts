// Line normalisation (design section 7, "Purchasable product"; test U11). Zod has already checked
// each line (an integer quantity of 1 to 99) and the raw array (1 to 50 lines); this function does
// not check those again. It does the two things Zod cannot see across lines: duplicates by
// `productId` merge by summing, and the merged cart must respect the limits of the order tables.
//
// The result is sorted by product id, so every request takes its stock locks in one order (design
// section 6, "Lock order") and the idempotency hash is the same for the same cart however the
// customer ordered it. The sort is by code unit, never by locale: a locale order could differ
// between two runtimes, and the order only has to be the same everywhere, not pleasant. The
// comparator is `compareProductIds`, the one every multi-row lock in the module uses.

import { compareProductIds } from '../catalog/productOrder.ts';

export type RawLine = { productId: string; quantity: number };

export type NormalisedLines =
  | { ok: true; lines: RawLine[] }
  // `index` is the position, in the raw array, of the line whose addition broke the rule, so the
  // API can name that line in a 400 without echoing any value from the request.
  | { ok: false; index: number; productId: string; message: string };

/** The `order_lines.quantity` check of design section 6. */
export const MAX_LINE_QUANTITY = 99;
/** Distinct products per order (call C15). */
export const MAX_DISTINCT_PRODUCTS = 20;

export function normaliseLines(raw: readonly RawLine[]): NormalisedLines {
  const merged = new Map<string, number>();

  for (const [index, { productId, quantity }] of raw.entries()) {
    const known = merged.get(productId);

    if (known === undefined && merged.size === MAX_DISTINCT_PRODUCTS) {
      return {
        ok: false,
        index,
        productId,
        message: `An order can have at most ${String(MAX_DISTINCT_PRODUCTS)} different products`,
      };
    }

    const total = (known ?? 0) + quantity;
    if (total > MAX_LINE_QUANTITY) {
      return {
        ok: false,
        index,
        productId,
        message: `The quantity of one product can be at most ${String(MAX_LINE_QUANTITY)}`,
      };
    }

    merged.set(productId, total);
  }

  const lines = [...merged]
    .map(([productId, quantity]) => ({ productId, quantity }))
    .sort((a, b) => compareProductIds(a.productId, b.productId));
  return { ok: true, lines };
}
