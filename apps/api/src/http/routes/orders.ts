import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { QuoteRequest, QuoteResponse } from '@orders/shared';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { Database } from '../../db/types.ts';
import { quoteOrder } from '../../modules/orders/orders.service.ts';

export type OrderRoutesDeps = { db: Kysely<Database> };

export function orderRoutes(app: FastifyInstance, deps: OrderRoutesDeps): void {
  // Answers 200 for any valid cart. The email is in the body, never in a URL or a log line.
  app
    .withTypeProvider<ZodTypeProvider>()
    .post(
      '/orders/quote',
      { schema: { body: QuoteRequest, response: { 200: QuoteResponse } } },
      async (request) => quoteOrder(deps, request.body),
    );
}
