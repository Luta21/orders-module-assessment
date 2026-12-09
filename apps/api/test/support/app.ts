import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { inject } from 'vitest';
import type { Database } from '../../src/db/types.ts';
import { buildApp, type AppDeps } from '../../src/http/app.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import { testBoss } from './boss.ts';
import { testDb } from './db.ts';
import { testConfig } from './env.ts';

export type TestApp = {
  app: FastifyInstance;
  db: Kysely<Database>;
  /** Every line the API logged, one JSON document per entry. Empty it between tests with `logs.length = 0`. */
  logs: string[];
  /** Closes the app. The database pool and the producer belong to the test file (`closeTestDb`, `closeTestBoss`). */
  stop(): Promise<void>;
};

// The real application over the shared test database and the test producer, with readiness
// always answering and a logger that keeps its lines for assertions. Requests go through
// `app.inject`, so no port is opened. The log level is `info`, so request lines are captured.
export async function startTestApp(
  o: { configOverrides?: Record<string, string>; ports?: AppDeps['ports'] } = {},
): Promise<TestApp> {
  const config = testConfig(inject('databaseUrl'), { LOG_LEVEL: 'info', ...o.configOverrides });
  const db = testDb();
  const logs: string[] = [];
  const app = buildApp({
    config,
    db,
    boss: await testBoss(),
    // The simulated provider unless a test installs a port of its own.
    ports: o.ports ?? { payment: new SimulatedPaymentProvider() },
    readiness: async () => {},
    lifecycle: { draining: false },
    logStream: {
      write(message: string) {
        logs.push(message.trimEnd());
      },
    },
  });
  await app.ready();
  return {
    app,
    db,
    logs,
    async stop() {
      await app.close();
    },
  };
}
