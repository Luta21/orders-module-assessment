import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { CustomerDto, CustomerLookupRequest } from '@orders/shared';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { Database } from '../../db/types.ts';
import { toCustomerDto } from '../../modules/customers/customer.dto.ts';
import { findByEmail } from '../../modules/customers/customers.repo.ts';
import { AppError } from '../errors.ts';

export type CustomerRoutesDeps = { db: Kysely<Database> };

// Identifies the customer for the shop. The email travels in the body only, never in a URL, and the
// answer carries an id the later calls use instead (D-009). An unknown address is a 404 that does
// not repeat it. Anyone can ask whether an address is a customer: with no authentication that is a
// known limitation (design section 14, email enumeration).
export function customerRoutes(app: FastifyInstance, deps: CustomerRoutesDeps): void {
  app
    .withTypeProvider<ZodTypeProvider>()
    .post(
      '/customers/lookup',
      { schema: { body: CustomerLookupRequest, response: { 200: CustomerDto } } },
      async (request) => {
        const customer = await findByEmail(deps.db, request.body.email);
        if (!customer) throw new AppError('customer_not_found');
        return toCustomerDto(customer);
      },
    );
}
