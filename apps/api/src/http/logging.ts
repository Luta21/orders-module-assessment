import type { FastifyRequest } from 'fastify';
import { stdSerializers } from 'pino';
import type { Config } from '../config/index.ts';

// The members of an error that may reach a log line (design section 14). pino's own `err`
// serializer copies every enumerable property, and a `pg` error carries `detail`, which for a NOT
// NULL or CHECK violation is the whole failing row: `orders`, `customers` and `email_notifications`
// rows hold an address. So this is an allow-list, not a deny-list: a member nobody has looked at is
// not logged. `message` and `stack` include the chain of `cause`s, as pino's serializer builds them.
const LOGGED_ERROR_KEYS = ['code', 'constraint', 'errno', 'syscall'];

// The shape Fastify's logger types ask of an `err` serializer: these three are always present.
export type LoggedError = { type: string; message: string; stack: string; [key: string]: unknown };

export function serializeError(err: unknown): LoggedError {
  // Anything that is not an Error is reduced to a type, so a thrown object is never logged whole.
  if (!(err instanceof Error)) {
    return { type: 'NonError', message: typeof err === 'string' ? err : '', stack: '' };
  }
  const full = stdSerializers.err(err) as unknown as Record<string, unknown>;
  const safe: LoggedError = {
    type: typeof full.type === 'string' ? full.type : 'Error',
    message: typeof full.message === 'string' ? full.message : '',
    stack: typeof full.stack === 'string' ? full.stack : '',
  };
  for (const key of LOGGED_ERROR_KEYS) {
    if (full[key] !== undefined) safe[key] = full[key];
  }
  return safe;
}

// Pino options for Fastify's logger (design section 14). Fastify's default request
// serializer logs `req.url`, query string included, and a customer's email would end up in
// the log (D-009). This one logs the method, the path without its query string, and the id.
export function loggerOptions(config: Config) {
  return {
    level: config.logLevel,
    serializers: {
      err: serializeError,
      req(request: FastifyRequest) {
        return {
          method: request.method,
          path: request.url.split('?')[0],
          id: request.id,
        };
      },
    },
  };
}
