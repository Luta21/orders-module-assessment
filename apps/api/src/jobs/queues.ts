import { QUEUES, type QueueName } from '@orders/shared';
import type { Queue, UpdateQueueOptions } from 'pg-boss';
import type { Config } from '../config/index.ts';

// The queues of design section 10: their retry budgets, job expiry and call timeouts, and how a
// spec becomes the option names and units of pg-boss 12.41.0 (pinned by the characterisation test,
// PB-1 to PB-13). Everything here is a pure function of the table and the configuration.

export type QueueSpec = {
  name: string;
  // The queue that receives a job once its retries are exhausted. It must exist first (PB-7).
  deadLetter?: string;
  // Retries after the first attempt: 3 means four attempts (PB-6).
  retryLimit: number;
  // The base of the exponential backoff: retry n waits base * 2^n, times a random factor in
  // [1, 2] that the library adds (PB-6).
  retryDelaySeconds: number;
  // Cap on one wait. 0 means no cap: a dead-letter copy takes its queue's retry limit, delay and
  // backoff but not the cap (PB-8), so the dead-letter queues are uncapped.
  retryDelayMaxSeconds: number;
  // How long a claimed job may run before the library takes it back and retries it.
  expireSeconds: number;
  // How long a claimed job may go without a heartbeat before the same (at least 10, PB-7).
  heartbeatSeconds?: number;
  // The longest the handler lets its outbound call run; always below expireSeconds.
  callTimeoutSeconds?: number;
};

const NO_RETRY = { retryLimit: 0, retryDelaySeconds: 0, retryDelayMaxSeconds: 0 } as const;

export const QUEUE_SPECS: Record<QueueName, QueueSpec> = {
  [QUEUES.expire]: {
    name: QUEUES.expire,
    retryLimit: 3,
    retryDelaySeconds: 10,
    retryDelayMaxSeconds: 60,
    expireSeconds: 60,
  },
  // A cron queue: the next tick is the retry.
  [QUEUES.sweep]: { name: QUEUES.sweep, ...NO_RETRY, expireSeconds: 120 },
  [QUEUES.email]: {
    name: QUEUES.email,
    deadLetter: QUEUES.emailDlq,
    retryLimit: 23,
    retryDelaySeconds: 30,
    retryDelayMaxSeconds: 3600,
    expireSeconds: 120,
    heartbeatSeconds: 30,
    callTimeoutSeconds: 15,
  },
  [QUEUES.emailDlq]: {
    name: QUEUES.emailDlq,
    retryLimit: 5,
    retryDelaySeconds: 10,
    retryDelayMaxSeconds: 0,
    expireSeconds: 60,
  },
  [QUEUES.refund]: {
    name: QUEUES.refund,
    deadLetter: QUEUES.refundDlq,
    retryLimit: 10,
    retryDelaySeconds: 30,
    retryDelayMaxSeconds: 900,
    expireSeconds: 120,
    callTimeoutSeconds: 10,
  },
  [QUEUES.refundDlq]: {
    name: QUEUES.refundDlq,
    retryLimit: 5,
    retryDelaySeconds: 10,
    retryDelayMaxSeconds: 0,
    expireSeconds: 60,
  },
  [QUEUES.webhookDelivery]: {
    name: QUEUES.webhookDelivery,
    retryLimit: 8,
    retryDelaySeconds: 5,
    retryDelayMaxSeconds: 120,
    expireSeconds: 30,
    callTimeoutSeconds: 10,
  },
  [QUEUES.cleanup]: { name: QUEUES.cleanup, ...NO_RETRY, expireSeconds: 300 },
};

// The table, with the test overrides of the configuration applied (design section 10): tests set
// the retry base, the cap and the limit so that exhaustion and dead-lettering run through the real
// library in seconds. A queue that never retries is left as it is, and so is a queue with no cap
// (the library would not apply one to a dead-letter copy) or with no call.
export function resolveQueueSpec(queue: QueueName, config: Config): QueueSpec {
  const spec = QUEUE_SPECS[queue];
  if (spec.retryLimit === 0) return spec;
  return {
    ...spec,
    retryLimit: config.jobRetryLimit ?? spec.retryLimit,
    retryDelaySeconds: config.jobRetryBaseSeconds ?? spec.retryDelaySeconds,
    retryDelayMaxSeconds:
      spec.retryDelayMaxSeconds === 0
        ? 0
        : (config.jobRetryMaxDelaySeconds ?? spec.retryDelayMaxSeconds),
    ...(spec.callTimeoutSeconds !== undefined && config.callTimeoutSeconds !== undefined
      ? { callTimeoutSeconds: config.callTimeoutSeconds }
      : {}),
  };
}

// The total time a job spends waiting between attempts. pg-boss waits
// min(cap, base * 2^n * (1 + random)) before retry n (PB-6, D-030), so the nominal doubling is
// the shortest the budget can be, and doubling every term before the cap gives the longest.
export function retryBudgetSeconds(spec: QueueSpec): { minSeconds: number; maxSeconds: number } {
  const cap = spec.retryDelayMaxSeconds === 0 ? Infinity : spec.retryDelayMaxSeconds;
  const base = Math.max(spec.retryDelaySeconds, 1);
  let minSeconds = 0;
  let maxSeconds = 0;
  for (let retry = 0; retry < spec.retryLimit; retry++) {
    const nominal = base * 2 ** Math.min(15, retry);
    minSeconds += Math.min(cap, nominal);
    maxSeconds += Math.min(cap, nominal * 2);
  }
  return { minSeconds, maxSeconds };
}

// The options for createQueue, in the library's names and units (seconds throughout).
export function toBossQueueOptions(spec: QueueSpec): Omit<Queue, 'name'> {
  const retries = spec.retryLimit > 0;
  return {
    ...(spec.deadLetter !== undefined ? { deadLetter: spec.deadLetter } : {}),
    retryLimit: spec.retryLimit,
    ...(retries ? { retryDelay: spec.retryDelaySeconds, retryBackoff: true } : {}),
    // The cap needs backoff on, so it is only ever sent with it (PB-7).
    ...(retries && spec.retryDelayMaxSeconds > 0
      ? { retryDelayMax: spec.retryDelayMaxSeconds }
      : {}),
    expireInSeconds: spec.expireSeconds,
    ...(spec.heartbeatSeconds !== undefined ? { heartbeatSeconds: spec.heartbeatSeconds } : {}),
  };
}

// The options for updateQueue. createQueue on an existing queue does nothing, even with other
// options (PB-7), so this is how an existing queue is brought to the spec. Every option is named,
// with null where the spec has none, so removing a cap, a heartbeat or a dead-letter link in the
// table takes effect too.
export function toBossUpdateOptions(spec: QueueSpec): UpdateQueueOptions {
  const retries = spec.retryLimit > 0;
  return {
    deadLetter: spec.deadLetter ?? null,
    retryLimit: spec.retryLimit,
    retryDelay: retries ? spec.retryDelaySeconds : 0,
    retryBackoff: retries,
    retryDelayMax: retries && spec.retryDelayMaxSeconds > 0 ? spec.retryDelayMaxSeconds : null,
    expireInSeconds: spec.expireSeconds,
    heartbeatSeconds: spec.heartbeatSeconds ?? null,
  };
}
