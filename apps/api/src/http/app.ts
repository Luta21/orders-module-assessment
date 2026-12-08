import { randomUUID } from 'node:crypto';
import { serializerCompiler, validatorCompiler } from '@fastify/type-provider-zod';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Config } from '../config/index.ts';
import { AppError, toProblem } from './errors.ts';
import { loggerOptions } from './logging.ts';
import { healthRoutes } from './routes/health.ts';

// Grows phase by phase: P3 adds the pg-boss check to `readiness`, P5 onwards add the
// database, queues and ports.
export type AppDeps = {
  config: Config;
  readiness: () => Promise<void>;
  lifecycle: { draining: boolean };
  // Test seam: where the logger writes. Defaults to stdout.
  logStream?: { write(message: string): void };
};

const PROBLEM_CONTENT_TYPE = 'application/problem+json; charset=utf-8';

function sendProblem(request: FastifyRequest, reply: FastifyReply, err: unknown): FastifyReply {
  const { status, body } = toProblem(err, request.id);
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

  app.register(async (api) => healthRoutes(api, deps), { prefix: '/api' });
  return app;
}
