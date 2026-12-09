import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import {
  CreateOrderRequest,
  OrderDetailDto,
  OrderListQuery,
  OrderListResponse,
  QuoteRequest,
  QuoteResponse,
} from '@orders/shared';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import type { Config } from '../../config/index.ts';
import type { Database } from '../../db/types.ts';
import { listOrders } from '../../modules/orders/list.ts';
import { createOrder, quoteOrder } from '../../modules/orders/orders.service.ts';
import { AppError } from '../errors.ts';

export type OrderRoutesDeps = { db: Kysely<Database>; boss: PgBoss; config: Config };

const IdempotencyKey = z.uuid();

// The key is read here, after Fastify has validated the body, so a request that is wrong in both
// ways reports the body. A key that is absent is its own error; one that is present and not a UUID is
// a validation error. It is lower-cased so one key written in two cases is one key.
function idempotencyKeyOf(header: string | string[] | undefined): string {
  if (header === undefined) throw new AppError('idempotency_key_required');
  const parsed = IdempotencyKey.safeParse(header);
  if (!parsed.success) {
    throw new AppError('validation_error', undefined, {
      errors: [{ path: 'headers.idempotency-key', message: 'Must be a UUID' }],
    });
  }
  return parsed.data.toLowerCase();
}

export function orderRoutes(app: FastifyInstance, deps: OrderRoutesDeps): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // The orders list: filters by customer id (never by email), payment status and order status, newest
  // first, keyset on the order number. Items carry the customer's name and no address.
  typed.get(
    '/orders',
    { schema: { querystring: OrderListQuery, response: { 200: OrderListResponse } } },
    async (request) => listOrders(deps.db, request.query),
  );

  // Answers 200 for any valid cart. The email is in the body, never in a URL or a log line.
  typed.post(
    '/orders/quote',
    { schema: { body: QuoteRequest, response: { 200: QuoteResponse } } },
    async (request) => quoteOrder(deps, request.body),
  );

  // Creates an order and reserves its stock. A replay of the same key and request answers 201 with
  // the order as it is now.
  typed.post(
    '/orders',
    { schema: { body: CreateOrderRequest, response: { 201: OrderDetailDto } } },
    async (request, reply) => {
      const idempotencyKey = idempotencyKeyOf(request.headers['idempotency-key']);
      const { status, order } = await createOrder(deps, { idempotencyKey, body: request.body });
      return reply.code(status).send(order);
    },
  );
}
