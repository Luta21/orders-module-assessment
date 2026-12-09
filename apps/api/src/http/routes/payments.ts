import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { StartAttemptResponse } from '@orders/shared';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../../db/types.ts';
import { startAttempt } from '../../modules/orders/attempts.service.ts';
import type { PaymentProvider } from '../../modules/payments/ports.ts';

export type PaymentRoutesDeps = { db: Kysely<Database>; ports: { payment: PaymentProvider } };

export function paymentRoutes(app: FastifyInstance, deps: PaymentRoutesDeps): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // Starts a payment attempt for a pending order: 201 with the new attempt, or 200 with the attempt
  // that is already open. It needs no idempotency key: at most one attempt per order is open.
  typed.post(
    '/orders/:id/payment-attempts',
    {
      schema: {
        params: z.object({ id: z.uuid() }),
        response: { 200: StartAttemptResponse, 201: StartAttemptResponse },
      },
    },
    async (request, reply) => {
      const { status, attempt, serverNow } = await startAttempt(deps, request.params.id);
      return reply.code(status).send({ attempt, serverNow });
    },
  );
}
