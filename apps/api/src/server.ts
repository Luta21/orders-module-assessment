import { ERROR_CODES } from '@orders/shared';
import { sql } from 'kysely';
import { loadConfigOrExit } from './config/index.ts';
import { createDb } from './db/client.ts';
import { buildApp } from './http/app.ts';
import { installShutdown } from './lifecycle.ts';

// A database that does not answer must turn readiness into a 503, not hang the probe.
const READINESS_TIMEOUT_MS = 3000;

const config = loadConfigOrExit();
const lifecycle = { draining: false };

const db = createDb(config.databaseUrl, {
  onError: (err) => app.log.error({ errorName: err.name }, 'database pool error'),
});

// P3 adds the pg-boss check here (design section 14, readiness).
async function readiness(): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error('readiness timed out'), { code: 'READINESS_TIMEOUT' })),
      READINESS_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([sql`select 1`.execute(db), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const app = buildApp({ config, readiness, lifecycle });

try {
  await app.listen({ host: '127.0.0.1', port: config.apiPort });
} catch (err) {
  app.log.error({ err }, 'api failed to start');
  process.exit(1);
}

// Exercises the symlinked shared package under native type stripping.
app.log.info({ errorCodes: ERROR_CODES.length }, 'error catalogue loaded');
app.log.info({ port: config.apiPort, env: config.nodeEnv }, 'api listening');

installShutdown({
  drainDelayMs: 3000,
  graceMs: 25_000,
  onDrain: () => {
    lifecycle.draining = true;
  },
  close: async () => {
    await app.close();
    await db.destroy();
  },
  log: app.log,
});
