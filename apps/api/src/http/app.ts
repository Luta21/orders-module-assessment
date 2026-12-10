import { randomUUID } from 'node:crypto';
import { serializerCompiler, validatorCompiler } from '@fastify/type-provider-zod';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import type { Config } from '../config/index.ts';
import type { Database } from '../db/types.ts';
import type { PaymentProvider } from '../modules/payments/ports.ts';
import { simulatorRoutes } from '../modules/simulator/routes.ts';
import { AppError, toProblem } from './errors.ts';
import { loggerOptions } from './logging.ts';
import { customerRoutes } from './routes/customers.ts';
import { healthRoutes } from './routes/health.ts';
import { orderRoutes } from './routes/orders.ts';
import { paymentRoutes } from './routes/payments.ts';
import { productRoutes } from './routes/products.ts';
import { refundRoutes } from './routes/refunds.ts';

// Grows phase by phase: P5 added the database and the job producer; P6 adds the payment port; later
// phases add the others (email sender, refund provider).
export type AppDeps = {
  config: Config;
  db: Kysely<Database>;
  // The started producer: a service enqueues through it inside its own transaction.
  boss: PgBoss;
  // The outbound ports (design section 5). Services call them outside any transaction.
  ports: { payment: PaymentProvider };
  readiness: () => Promise<void>;
  lifecycle: { draining: boolean };
  // Test seam: where the logger writes. Defaults to stdout.
  logStream?: { write(message: string): void };
};

const PROBLEM_CONTENT_TYPE = 'application/problem+json; charset=utf-8';

function sendProblem(request: FastifyRequest, reply: FastifyReply, err: unknown): FastifyReply {
  const { status, body } = toProblem(err, request.id);
  // The `onRequest` hook sets it for every request that reaches a route; an error Fastify answers
  // before routing (a path that is too long, a bad percent-encoding) skips the hooks, so it is set
  // here too. Setting the same value twice changes nothing.
  reply.header('x-request-id', request.id);
  if (status >= 500) {
    request.log.error({ err, errorCode: body.code }, 'request failed');
  } else {
    // The code only: the text of a client error can quote the request.
    request.log.info({ errorCode: body.code }, 'request rejected');
  }
  if (status === 503) reply.header('retry-after', '5');
  return reply.code(status).header('content-type', PROBLEM_CONTENT_TYPE).send(body);
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const logger = loggerOptions(deps.config);
  const app = Fastify({
    logger: deps.logStream ? { ...logger, stream: deps.logStream } : logger,
    // Ids are made here, never taken from the caller, so a log search by id cannot be forged.
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    // Errors Fastify answers itself before a route is chosen (a path segment over the length limit,
    // a bad percent-encoding) would otherwise be plain JSON that echoes the path.
    frameworkErrors: (err, request, reply) => {
      void sendProblem(request, reply, err);
    },
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  app.setErrorHandler((err, request, reply) => sendProblem(request, reply, err));
  app.setNotFoundHandler((request, reply) =>
    sendProblem(request, reply, new AppError('not_found')),
  );

  app.register(
    async (api) => {
      healthRoutes(api, deps);
      customerRoutes(api, deps);
      productRoutes(api, deps);
      orderRoutes(api, deps);
      paymentRoutes(api, deps);
      refundRoutes(api, deps);
      // The simulated bank exists only where it is switched on; elsewhere the path is the generic 404.
      if (deps.config.simulatorEnabled) simulatorRoutes(api, deps);
    },
    { prefix: '/api' },
  );
  return app;
}
