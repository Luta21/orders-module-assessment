import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { ProductDto } from '@orders/shared';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../../db/types.ts';
import { listForCustomer } from '../../modules/catalog/catalog.repo.ts';
import { findById } from '../../modules/customers/customers.repo.ts';
import { AppError } from '../errors.ts';

export type ProductRoutesDeps = { db: Kysely<Database> };

// Strict, like every request: a misspelt parameter is a 400, not a silently ignored filter.
const ProductsQuery = z.strictObject({ customerId: z.string().min(1).max(64) });

// The catalogue in the customer's currency. The customer is named by id, never by email, so no
// address can reach a URL or a request log (D-009).
export function productRoutes(app: FastifyInstance, deps: ProductRoutesDeps): void {
  app
    .withTypeProvider<ZodTypeProvider>()
    .get(
      '/products',
      { schema: { querystring: ProductsQuery, response: { 200: z.array(ProductDto) } } },
      async (request) => {
        const customer = await findById(deps.db, request.query.customerId);
        if (!customer) throw new AppError('customer_not_found');
        return listForCustomer(deps.db, customer);
      },
    );
}
