import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { SimulatorDecisionRequest, SimulatorDecisionResponse } from '@orders/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { recordDecision, type DecisionDeps } from './decisions.ts';

// The simulator's routes. `app.ts` registers this plugin only when `SIMULATOR_ENABLED` is true;
// otherwise the path does not exist and the answer is the generic 404. This plugin is the only code
// that knows the path, so deleting the simulator for production means deleting `modules/simulator`
// and the one line in `app.ts` that registers it.
export function simulatorRoutes(app: FastifyInstance, deps: DecisionDeps): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // The "Simulated bank" panel of the UI calls this with the provider reference of the open attempt.
  typed.post(
    '/simulator/payments/:ref/decision',
    {
      schema: {
        params: z.object({ ref: z.string().min(1).max(128) }),
        body: SimulatorDecisionRequest,
        response: { 202: SimulatorDecisionResponse },
      },
    },
    async (request, reply) => {
      const { status, response } = await recordDecision(
        deps,
        request.params.ref,
        request.body.decision,
      );
      return reply.code(status).send(response);
    },
  );
}
