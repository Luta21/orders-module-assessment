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
  // Test seam: the limits on slow clients, so a test needs no 30 s wait. Production takes the defaults.
  limits?: {
    requestTimeoutMs?: number;
    connectionTimeoutMs?: number;
    // How often Node looks for requests past their limit (30 s unless set).
    connectionsCheckingIntervalMs?: number;
  };
};

// Fastify's own defaults are 0, meaning none: a client that sends part of a body and stops holds a
// connection open for ever (security review, finding 2). The request timeout bounds the time to
// receive a whole request, headers and body; the connection timeout bounds the time a socket may sit
// silent. A request past its limit is answered 408 by Node and the socket is closed.
// Two facts about Node, both measured (a plain `http` server, requests that stall after the headers):
// the check runs on an interval (30 s unless set, so it is set to 5 s), and a request is not expired
// at `requestTimeout` while `headersTimeout` (60 s by default) is larger, because Fastify assigns the
// request timeout after the server is built; so the headers timeout is kept at or below it.
// TLS, HSTS and a front-door request limit belong to the proxy (design section 17).
export const REQUEST_TIMEOUT_MS = 30_000;
export const CONNECTION_TIMEOUT_MS = 60_000;
const HEADERS_TIMEOUT_MS = 20_000;
const CONNECTIONS_CHECKING_INTERVAL_MS = 5_000;

const PROBLEM_CONTENT_TYPE = 'application/problem+json; charset=utf-8';

// Set twice on most answers (here and in the `onSend` hook), which changes nothing. An error Fastify
// answers before it has chosen a route (a bad percent-encoding) skips the hooks, so the problem
// writer sets them as well.
function setSecurityHeaders(reply: FastifyReply): void {
  reply.header('x-content-type-options', 'nosniff');
  reply.header('cache-control', 'no-store');
  reply.header('referrer-policy', 'no-referrer');
}

function sendProblem(request: FastifyRequest, reply: FastifyReply, err: unknown): FastifyReply {
  const { status, body } = toProblem(err, request.id);
  setSecurityHeaders(reply);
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
  const requestTimeout = deps.limits?.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const app = Fastify({
    logger: deps.logStream ? { ...logger, stream: deps.logStream } : logger,
    // Ids are made here, never taken from the caller, so a log search by id cannot be forged.
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    requestTimeout,
    connectionTimeout: deps.limits?.connectionTimeoutMs ?? CONNECTION_TIMEOUT_MS,
    http: {
      headersTimeout: Math.min(HEADERS_TIMEOUT_MS, requestTimeout),
      connectionsCheckingInterval:
        deps.limits?.connectionsCheckingIntervalMs ?? CONNECTIONS_CHECKING_INTERVAL_MS,
    },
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
  // Headers on every answer, errors and framework answers included (security review, finding 6):
  // no content sniffing, no caching (the order detail holds an address and the contents of an order,
  // and a shared cache must not keep it), and no Referer carrying the address of the page. What this
  // process does not set on purpose: Strict-Transport-Security (it speaks plain HTTP behind a proxy,
  // which owns TLS) and a Content-Security-Policy (the answers are JSON; the policy belongs to
  // whatever serves the web app). Design section 17 names both as production items.
  app.addHook('onSend', async (_request, reply, payload) => {
    setSecurityHeaders(reply);
    return payload;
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
