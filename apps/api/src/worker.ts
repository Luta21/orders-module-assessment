import { QUEUES } from '@orders/shared';
import pino from 'pino';
import { loadConfigOrExit } from './config/index.ts';
import { createDb } from './db/client.ts';
import { serializeError } from './http/logging.ts';
import { createWorkerBoss } from './jobs/boss.ts';
import { resolveQueueSpec } from './jobs/queues.ts';
import { HANDLER_ENTRIES, registerHandlers } from './jobs/registry.ts';
import { installShutdown } from './lifecycle.ts';
import { SmtpEmailSender } from './modules/notifications/smtpSender.ts';
import { SimulatedRefundProvider } from './modules/simulator/refundProvider.ts';

// The worker entrypoint (design sections 10 and 14): consumes the queues, owns the cron schedules
// and runs pg-boss supervision. It installs nothing: the pg-boss schema and the queues come from
// `npm run db:migrate`, and a worker started before that exits 1 with the library's message.

// Total time from the first signal to exit. A handler still running when the stop timeout passes
// is aborted and its job goes back to another worker (PB-12), so the stop timeout is shorter than
// the total, leaving the pool time to close before the grace timer would exit 1.
const GRACE_MS = 25_000;
const BOSS_STOP_TIMEOUT_MS = 20_000;

const config = loadConfigOrExit();
// The same `err` serializer as the API's logger: a database error's `detail` holds a whole row.
const log = pino({ level: config.logLevel, serializers: { err: serializeError } });

const db = createDb(config.databaseUrl, {
  onError: (err) => log.error({ errorName: err.name }, 'database pool error'),
});

// Every pg-boss instance needs an `error` listener (PB-13): a lost connection is logged and the
// instance carries on when the database returns, with no restart.
const boss = await createWorkerBoss(config, {
  onError: (err) => log.error({ errorName: err.name }, 'pg-boss error'),
}).catch(async (err: unknown) => {
  log.error(
    { err },
    'worker failed to start: if the database is new, run npm run db:migrate first',
  );
  await db.destroy();
  return process.exit(1);
});

// The SMTP call gets the same time limit as the queue's call timeout (design section 10: 15 s,
// overridable by CALL_TIMEOUT_SECONDS for tests).
const email = new SmtpEmailSender({
  host: config.smtpHost,
  port: config.smtpPort,
  callTimeoutMs: (resolveQueueSpec(QUEUES.email, config).callTimeoutSeconds ?? 15) * 1000,
});

// The refund simulator: `REFUND_SIMULATOR_MODE` says whether a refund succeeds, is declined or
// times out. It is a stand-in for a real provider and is removed in production with the rest of
// `modules/simulator`.
const refund = new SimulatedRefundProvider({ mode: () => config.refundSimulatorMode });

const { registered } = await registerHandlers(boss, HANDLER_ENTRIES, {
  db,
  config,
  log,
  email,
  refund,
});
log.info({ queues: registered, env: config.nodeEnv }, 'worker started');

installShutdown({
  drainDelayMs: 0,
  graceMs: GRACE_MS,
  // Nothing to flip: a worker has no probe to answer, and `stop` below ends the fetching first.
  onDrain: () => undefined,
  close: async () => {
    // Graceful: stops fetching, then waits for the handlers in flight, up to the timeout (PB-12).
    await boss.stop({ graceful: true, timeout: BOSS_STOP_TIMEOUT_MS });
    await db.destroy();
  },
  log,
});
