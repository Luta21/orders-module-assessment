import type { FastifyRequest } from 'fastify';
import type { Config } from '../config/index.ts';

// Pino options for Fastify's logger (design section 14). Fastify's default request
// serializer logs `req.url`, query string included, and a customer's email would end up in
// the log (D-009). This one logs the method, the path without its query string, and the id.
export function loggerOptions(config: Config) {
  return {
    level: config.logLevel,
    serializers: {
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
