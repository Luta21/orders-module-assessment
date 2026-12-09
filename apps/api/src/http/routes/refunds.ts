import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { OrderDetailDto } from '@orders/shared';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import type { Config } from '../../config/index.ts';
import type { Database } from '../../db/types.ts';
import { requestRefund } from '../../modules/refunds/refunds.service.ts';
import { idempotencyKeyOf } from './orders.ts';

export type RefundRoutesDeps = { db: Kysely<Database>; boss: PgBoss; config: Config };

export function refundRoutes(app: FastifyInstance, deps: RefundRoutesDeps): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // Requests the full refund of a paid order (design section 9). 202: the refund is accepted and the
  // worker carries it out, so the answer is the order in `refund_pending`. A replay of the same key
  // answers 202 too, with the order as it is now. The key is read here, after Fastify has validated
  // the id, so a request that is wrong in both ways reports the id.
  typed.post(
    '/orders/:id/refund',
    {
      schema: {
        params: z.object({ id: z.uuid() }),
        response: { 202: OrderDetailDto },
      },
    },
    async (request, reply) => {
      const idempotencyKey = idempotencyKeyOf(request.headers['idempotency-key']);
      const { status, order } = await requestRefund(deps, {
        orderId: request.params.id,
        idempotencyKey,
      });
      return reply.code(status).send(order);
    },
  );
}
