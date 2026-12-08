import { QUEUES, type QueueName } from '@orders/shared';
import { PgBoss, type ConstructorOptions } from 'pg-boss';
import type { Config } from '../config/index.ts';
import {
  QUEUE_SPECS,
  resolveQueueSpec,
  toBossQueueOptions,
  toBossUpdateOptions,
} from './queues.ts';

// The three roles of design section 10, each a pg-boss instance with its own options. The option
// names and what they do are pinned by the characterisation test (PB-1 to PB-13).
//
//   installer  migrate on, nothing else: started, then stopped, by `db:migrate` (PB-1)
//   producer   migrate, supervision and scheduling off: the API enqueues through it (PB-2)
//   worker     supervision and scheduling on: the worker consumes through it
//
// pg-boss keeps a pool of its own and only the per-call `db` option uses the caller's
// transaction, so `fromKysely` is never the constructor `db`.

export type BossOptions = { onError?: (error: Error) => void };

// A producer sends and reads the queue cache, a few short statements at a time.
const PRODUCER_POOL = 2;
// A worker polls each queue, supervises and schedules.
const WORKER_POOL = 10;
const INSTALLER_POOL = 2;

export function producerBossOptions(config: Config): ConstructorOptions {
  return {
    connectionString: config.databaseUrl,
    max: PRODUCER_POOL,
    migrate: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  };
}

// Recovery of a job whose worker died (heartbeat lost, or expired) runs in the monitor pass,
// which each queue enters once per `monitorIntervalSeconds` (default 60) on a supervise tick, so
// both intervals come from SUPERVISE_SECONDS (PB-10, D-030).
export function workerBossOptions(config: Config): ConstructorOptions {
  return {
    connectionString: config.databaseUrl,
    max: WORKER_POOL,
    migrate: false,
    supervise: true,
    schedule: true,
    superviseIntervalSeconds: config.superviseSeconds,
    monitorIntervalSeconds: config.superviseSeconds,
    registerInstance: false,
  };
}

function installerBossOptions(databaseUrl: string): ConstructorOptions {
  return {
    connectionString: databaseUrl,
    max: INSTALLER_POOL,
    migrate: true,
    supervise: false,
    schedule: false,
    registerInstance: false,
  };
}

// Same shape as the pool listener in db/client.ts: the error class, never the message, which can
// carry a host or a user name.
function reportBossError(error: Error): void {
  process.stderr.write(`pg-boss error: ${error.name}\n`);
}

// Every instance needs an `error` listener: during a database outage the library emits `error`
// events and carries on, and an event nobody listens to would throw inside its timers (PB-13).
async function startBoss(options: ConstructorOptions, onError?: BossOptions['onError']) {
  const boss = new PgBoss(options);
  boss.on('error', onError ?? reportBossError);
  try {
    await boss.start();
  } catch (error) {
    await boss.stop({ graceful: false, timeout: 1000 }).catch(() => undefined);
    throw error;
  }
  return boss;
}

// Started, because even a send with its own transaction reads the queue cache through the
// instance's pool (PB-2).
export function createProducerBoss(config: Config, options: BossOptions = {}): Promise<PgBoss> {
  return startBoss(producerBossOptions(config), options.onError);
}

export function createWorkerBoss(config: Config, options: BossOptions = {}): Promise<PgBoss> {
  return startBoss(workerBossOptions(config), options.onError);
}

// Installs the pg-boss schema, or brings an older one to the version of the pinned library, with
// a short-lived instance that is started and stopped. Safe to run again: with the schema in
// place it changes nothing. The graceful stop waits for the library's background index builds.
export async function installBossSchema(databaseUrl: string): Promise<void> {
  const boss = await startBoss(installerBossOptions(databaseUrl));
  await boss.stop({ graceful: true });
}

// The queues in the order they can be created: a dead-letter queue must exist before the queue
// that names it (PB-7).
function creationOrder(): QueueName[] {
  const names = Object.values(QUEUES);
  const isDeadLetter = (name: QueueName) =>
    Object.values(QUEUE_SPECS).some((spec) => spec.deadLetter === name);
  return [...names.filter(isDeadLetter), ...names.filter((name) => !isDeadLetter(name))];
}

// Creates every queue and brings it to its spec: createQueue does nothing for a queue that
// exists, even with other options, so each queue is created and then updated (PB-7). Run again
// it changes nothing. The retry overrides of the configuration reach the queues here.
export async function ensureQueues(boss: PgBoss, config: Config): Promise<void> {
  for (const name of creationOrder()) {
    const spec = resolveQueueSpec(name, config);
    await boss.createQueue(name, toBossQueueOptions(spec));
    await boss.updateQueue(name, toBossUpdateOptions(spec));
  }
}
