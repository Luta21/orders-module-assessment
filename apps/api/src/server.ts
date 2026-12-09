import { ERROR_CODES } from '@orders/shared';
import { PgBoss } from 'pg-boss';
import { loadConfigOrExit } from './config/index.ts';
import { createDb } from './db/client.ts';
import { buildApp } from './http/app.ts';
import { bossCheck, composeReadiness, dbCheck, type ReadinessCheck } from './http/readiness.ts';
import { producerBossOptions } from './jobs/boss.ts';
import { installShutdown } from './lifecycle.ts';
import { SimulatedPaymentProvider } from './modules/simulator/provider.ts';

// A database that does not answer must turn readiness into a 503, not hang the probe.
const READINESS_TIMEOUT_MS = 3000;
// A producer has no job in flight of its own: its requests finished when the server closed.
const BOSS_STOP_TIMEOUT_MS = 5000;

// Bounds the whole probe: a pool behind a blocked network waits for a connection indefinitely. The
// wait bounds a probe, it is not a business mechanism, which is why a timer is allowed here.
function withTimeout(check: ReadinessCheck, timeoutMs: number): ReadinessCheck {
  return async () => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(Object.assign(new Error('readiness timed out'), { code: 'READINESS_TIMEOUT' })),
        timeoutMs,
      );
    });
    try {
      await Promise.race([check(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}

const config = loadConfigOrExit();
const lifecycle = { draining: false };

const db = createDb(config.databaseUrl, {
  onError: (err) => app.log.error({ errorName: err.name }, 'database pool error'),
});

// The API only produces jobs (design section 10): no migration, no supervision, no scheduling.
// Every pg-boss instance needs an `error` listener, so a lost connection is logged and survived
// (PB-13).
const boss = new PgBoss(producerBossOptions(config));
boss.on('error', (err) => app.log.error({ errorName: err.name }, 'pg-boss error'));
boss.on('warning', ({ data }) => {
  if ('type' in data && data.type === 'start_retry' && 'error' in data) {
    app.log.warn({ reason: data.error }, 'pg-boss producer is not started yet, retrying');
  }
});
let bossStarted = false;

const readiness = withTimeout(
  composeReadiness([dbCheck(db), bossCheck(boss, () => bossStarted)]),
  READINESS_TIMEOUT_MS,
);

// The payment port is the simulator: the one provider there is. A real provider replaces it here.
const ports = { payment: new SimulatedPaymentProvider() };

const app = buildApp({ config, db, boss, ports, readiness, lifecycle });

try {
  await app.listen({ host: '127.0.0.1', port: config.apiPort });
} catch (err) {
  app.log.error({ err }, 'api failed to start');
  process.exit(1);
}

// Exercises the symlinked shared package under native type stripping.
app.log.info({ errorCodes: ERROR_CODES.length }, 'error catalogue loaded');
app.log.info({ port: config.apiPort, env: config.nodeEnv }, 'api listening');

// Started in the background and retried by the library until it works (waits of 1 s doubling to
// 30 s), so a database that is down, or a pg-boss schema that `db:migrate` has not installed yet,
// leaves the process serving liveness with readiness at 503 rather than crashing (PB-14). Readiness
// turns 200 on its own once the start succeeds. A shutdown cancels the retries.
void boss.start({ attempts: Number.MAX_SAFE_INTEGER }).then(
  () => {
    bossStarted = true;
    app.log.info('pg-boss producer started');
  },
  (err: unknown) => {
    if (lifecycle.draining) return;
    app.log.error({ err }, 'pg-boss producer failed to start');
  },
);

installShutdown({
  drainDelayMs: 3000,
  graceMs: 25_000,
  onDrain: () => {
    lifecycle.draining = true;
  },
  close: async () => {
    // `app.close()` closes the idle keep-alive connections once, when it starts. A connection that
    // is busy then goes idle after its answer and would stay open for Fastify's 72 s keep-alive
    // timeout, past the grace period, so each one is closed as it goes idle. A lifecycle timer, not
    // a business mechanism.
    const sweep = setInterval(() => app.server.closeIdleConnections(), 200);
    try {
      await app.close();
    } finally {
      clearInterval(sweep);
    }
    await boss.stop({ graceful: true, timeout: BOSS_STOP_TIMEOUT_MS });
    await db.destroy();
  },
  log: app.log,
});
