import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors.ts';

export type HealthDeps = {
  readiness: () => Promise<void>;
  lifecycle: { draining: boolean };
};

function errorCodeOf(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return 'unknown';
}

// Liveness says the process is up. Readiness says it should receive traffic: the injected
// check passes and the process is not draining. A failed check is logged by error code
// only: the error text can carry connection details.
export function healthRoutes(app: FastifyInstance, deps: HealthDeps): void {
  app.get('/health/live', async () => ({ status: 'ok' }));

  app.get('/health/ready', async (request) => {
    if (deps.lifecycle.draining) throw new AppError('service_unavailable');
    try {
      await deps.readiness();
    } catch (err) {
      request.log.warn({ errorCode: errorCodeOf(err) }, 'readiness check failed');
      throw new AppError('service_unavailable');
    }
    return { status: 'ready' };
  });
}
