import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { StartAttemptResponse } from '@orders/shared';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import type { Config } from '../../config/index.ts';
import type { Database } from '../../db/types.ts';
import { startAttempt } from '../../modules/orders/attempts.service.ts';
import { handleWebhook, WEBHOOK_RESULTS } from '../../modules/payments/outcome.ts';
import type { PaymentProvider } from '../../modules/payments/ports.ts';
import { rawBodyPlugin } from '../rawBody.ts';

export type PaymentRoutesDeps = {
  db: Kysely<Database>;
  boss: PgBoss;
  config: Config;
  ports: { payment: PaymentProvider };
};

const WebhookResponse = z.object({ result: z.enum(WEBHOOK_RESULTS) });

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

  // The provider's callback (design section 8, "Payment", step 4). Its own scope, because the
  // signature is over the exact bytes of the body, which only a scope with `rawBodyPlugin` keeps. No
  // body schema is declared here: Fastify would validate the body before the signature is looked at,
  // and a request that is not signed gets no answer about its body. `handleWebhook` verifies first,
  // then validates.
  app.register(async (scope) => {
    await scope.register(rawBodyPlugin);
    scope
      .withTypeProvider<ZodTypeProvider>()
      .post(
        '/webhooks/payments',
        { schema: { response: { 200: WebhookResponse } } },
        async (request, reply) => {
          const header = request.headers['payment-signature'];
          const result = await handleWebhook(
            { db: deps.db, boss: deps.boss, config: deps.config, log: request.log },
            {
              rawBody: request.rawBody ?? Buffer.alloc(0),
              signature: typeof header === 'string' ? header : undefined,
              body: request.body,
            },
          );
          return reply.code(200).send(result);
        },
      );
  });
}
