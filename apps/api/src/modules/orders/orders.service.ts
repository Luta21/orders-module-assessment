import type { QuoteRequest, QuoteResponse } from '@orders/shared';
import type { Kysely } from 'kysely';
import type { Database } from '../../db/types.ts';
import { prepareCart, toQuoteResponse } from './cart.ts';

export type OrdersServiceDeps = { db: Kysely<Database> };

// Prices a cart without side effects: no reservation, no row, no job. Answers for any valid cart, with
// a stock shortage and a coupon that cannot be applied reported as part of the answer.
export async function quoteOrder(
  deps: OrdersServiceDeps,
  body: QuoteRequest,
): Promise<QuoteResponse> {
  return toQuoteResponse(await prepareCart(deps.db, body));
}
