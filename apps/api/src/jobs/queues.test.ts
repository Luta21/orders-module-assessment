import { QUEUES } from '@orders/shared';
import { PgBoss } from 'pg-boss';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.ts';
import { producerBossOptions, workerBossOptions } from './boss.ts';
import {
  QUEUE_SPECS,
  resolveQueueSpec,
  retryBudgetSeconds,
  toBossQueueOptions,
  toBossUpdateOptions,
} from './queues.ts';

// The queue table of design section 10 and the pg-boss option names and units recorded by the
// characterisation test (PB-1 to PB-13), checked without a database.

const baseEnv = {
  DATABASE_URL: 'postgres://user:secret@localhost:5432/orders',
  PAYMENT_WEBHOOK_SECRET: 'a-test-secret-of-at-least-32-characters',
};
const configWith = (extra: Record<string, string> = {}) => loadConfig({ ...baseEnv, ...extra });

const RETRYING = [
  QUEUES.expire,
  QUEUES.email,
  QUEUES.emailDlq,
  QUEUES.refund,
  QUEUES.refundDlq,
  QUEUES.webhookDelivery,
] as const;

describe('QUEUE_SPECS', () => {
  it('holds the table of design section 10', () => {
    expect(QUEUE_SPECS).toEqual({
      'order.expire': {
        name: 'order.expire',
        retryLimit: 3,
        retryDelaySeconds: 10,
        retryDelayMaxSeconds: 60,
        expireSeconds: 60,
      },
      'orders.sweep-expired': {
        name: 'orders.sweep-expired',
        retryLimit: 0,
        retryDelaySeconds: 0,
        retryDelayMaxSeconds: 0,
        expireSeconds: 120,
      },
      'email.order-confirmation': {
        name: 'email.order-confirmation',
        deadLetter: 'email.order-confirmation.dlq',
        retryLimit: 23,
        retryDelaySeconds: 30,
        retryDelayMaxSeconds: 3600,
        expireSeconds: 120,
        heartbeatSeconds: 30,
        callTimeoutSeconds: 15,
      },
      // The dead-letter copy takes its own queue's retry options but not its delay cap (PB-8),
      // so the handlers of these two queues retry with no cap: 0 means none.
      'email.order-confirmation.dlq': {
        name: 'email.order-confirmation.dlq',
        retryLimit: 5,
        retryDelaySeconds: 10,
        retryDelayMaxSeconds: 0,
        expireSeconds: 60,
      },
      'refund.process': {
        name: 'refund.process',
        deadLetter: 'refund.process.dlq',
        retryLimit: 10,
        retryDelaySeconds: 30,
        retryDelayMaxSeconds: 900,
        expireSeconds: 120,
        callTimeoutSeconds: 10,
      },
      'refund.process.dlq': {
        name: 'refund.process.dlq',
        retryLimit: 5,
        retryDelaySeconds: 10,
        retryDelayMaxSeconds: 0,
        expireSeconds: 60,
      },
      'provider.webhook-delivery': {
        name: 'provider.webhook-delivery',
        retryLimit: 8,
        retryDelaySeconds: 5,
        retryDelayMaxSeconds: 120,
        expireSeconds: 30,
        callTimeoutSeconds: 10,
      },
      'maintenance.cleanup': {
        name: 'maintenance.cleanup',
        retryLimit: 0,
        retryDelaySeconds: 0,
        retryDelayMaxSeconds: 0,
        expireSeconds: 300,
      },
    });
  });

  it('has one spec for every queue name, each carrying its own name', () => {
    expect(Object.keys(QUEUE_SPECS).sort()).toEqual(Object.values(QUEUES).sort());
    for (const [key, spec] of Object.entries(QUEUE_SPECS)) expect(spec.name).toBe(key);
  });

  it('names only dead-letter queues that have a spec of their own, with retry options of their own', () => {
    for (const spec of Object.values(QUEUE_SPECS)) {
      if (spec.deadLetter === undefined) continue;
      const target = QUEUE_SPECS[spec.deadLetter as keyof typeof QUEUE_SPECS];
      expect(target, spec.deadLetter).toBeDefined();
      expect(target.retryLimit).toBeGreaterThan(0);
      expect(target.deadLetter).toBeUndefined();
    }
  });

  it('lets a job outlive the call it makes, so a hung call is cut before the library re-delivers', () => {
    for (const spec of Object.values(QUEUE_SPECS)) {
      if (spec.callTimeoutSeconds !== undefined) {
        expect(spec.expireSeconds, spec.name).toBeGreaterThan(spec.callTimeoutSeconds);
      }
    }
  });
});

describe('resolveQueueSpec', () => {
  it('returns the table untouched when no override is set', () => {
    const config = configWith();
    for (const name of Object.values(QUEUES)) {
      expect(resolveQueueSpec(name, config)).toEqual(QUEUE_SPECS[name]);
    }
  });

  it('applies the test overrides to every retrying queue and leaves the cron queues alone', () => {
    const config = configWith({
      JOB_RETRY_BASE_SECONDS: '1',
      JOB_RETRY_MAX_DELAY_SECONDS: '1',
      JOB_RETRY_LIMIT: '3',
      CALL_TIMEOUT_SECONDS: '2',
    });

    for (const name of [QUEUES.expire, QUEUES.email, QUEUES.refund, QUEUES.webhookDelivery]) {
      expect(resolveQueueSpec(name, config)).toMatchObject({
        retryLimit: 3,
        retryDelaySeconds: 1,
        retryDelayMaxSeconds: 1,
      });
    }
    expect(resolveQueueSpec(QUEUES.email, config).callTimeoutSeconds).toBe(2);
    expect(resolveQueueSpec(QUEUES.refund, config).callTimeoutSeconds).toBe(2);
    expect(resolveQueueSpec(QUEUES.webhookDelivery, config).callTimeoutSeconds).toBe(2);
    // A queue with no call has no call timeout to override.
    expect(resolveQueueSpec(QUEUES.expire, config).callTimeoutSeconds).toBeUndefined();

    // The dead-letter handlers run fast too, but stay uncapped: the library does not copy a cap.
    for (const name of [QUEUES.emailDlq, QUEUES.refundDlq]) {
      expect(resolveQueueSpec(name, config)).toMatchObject({
        retryLimit: 3,
        retryDelaySeconds: 1,
        retryDelayMaxSeconds: 0,
      });
    }

    for (const name of [QUEUES.sweep, QUEUES.cleanup]) {
      expect(resolveQueueSpec(name, config)).toEqual(QUEUE_SPECS[name]);
    }
  });

  it('does not change the table it reads from', () => {
    const before = structuredClone(QUEUE_SPECS);
    resolveQueueSpec(QUEUES.email, configWith({ JOB_RETRY_LIMIT: '2' }));
    expect(QUEUE_SPECS).toEqual(before);
  });
});

describe('retryBudgetSeconds', () => {
  // pg-boss waits retryDelay * 2^n * (1 + random) before retry n, capped at retryDelayMax (PB-6,
  // D-030): the nominal doubling is the minimum, and the maximum doubles each term before the cap.
  it.each([
    [QUEUES.expire, 70, 120],
    [QUEUES.email, 61_410, 64_980],
    [QUEUES.refund, 5430, 6300],
    [QUEUES.webhookDelivery, 515, 630],
    [QUEUES.emailDlq, 310, 620],
    [QUEUES.refundDlq, 310, 620],
  ] as const)('%s waits %i to %i seconds in all', (name, minSeconds, maxSeconds) => {
    expect(retryBudgetSeconds(QUEUE_SPECS[name])).toEqual({ minSeconds, maxSeconds });
  });

  it('is zero for a queue that never retries', () => {
    expect(retryBudgetSeconds(QUEUE_SPECS[QUEUES.sweep])).toEqual({ minSeconds: 0, maxSeconds: 0 });
  });

  it('survives a mail outage of at least 17 hours and at most about 18 (call C19)', () => {
    const { minSeconds, maxSeconds } = retryBudgetSeconds(QUEUE_SPECS[QUEUES.email]);
    expect(minSeconds / 3600).toBeGreaterThan(17);
    expect(maxSeconds / 3600).toBeLessThan(18.1);
  });
});

describe('toBossQueueOptions', () => {
  it('maps a retrying queue to the option names and units of pg-boss', () => {
    expect(toBossQueueOptions(QUEUE_SPECS[QUEUES.email])).toEqual({
      deadLetter: 'email.order-confirmation.dlq',
      retryLimit: 23,
      retryDelay: 30,
      retryBackoff: true,
      retryDelayMax: 3600,
      expireInSeconds: 120,
      heartbeatSeconds: 30,
    });
  });

  it('leaves out the cap of an uncapped queue and the dead letter and heartbeat of a plain one', () => {
    expect(toBossQueueOptions(QUEUE_SPECS[QUEUES.emailDlq])).toEqual({
      retryLimit: 5,
      retryDelay: 10,
      retryBackoff: true,
      expireInSeconds: 60,
    });
  });

  it('turns retries off for a cron queue', () => {
    expect(toBossQueueOptions(QUEUE_SPECS[QUEUES.sweep])).toEqual({
      retryLimit: 0,
      expireInSeconds: 120,
    });
  });
});

describe('toBossUpdateOptions', () => {
  // createQueue on an existing queue does nothing (PB-7), so updateQueue carries every option,
  // with an explicit null where a value was removed from the spec.
  it('carries every option, naming a removed cap, heartbeat and dead letter as null', () => {
    expect(toBossUpdateOptions(QUEUE_SPECS[QUEUES.emailDlq])).toEqual({
      deadLetter: null,
      retryLimit: 5,
      retryDelay: 10,
      retryBackoff: true,
      retryDelayMax: null,
      expireInSeconds: 60,
      heartbeatSeconds: null,
    });
    expect(toBossUpdateOptions(QUEUE_SPECS[QUEUES.email])).toEqual({
      deadLetter: 'email.order-confirmation.dlq',
      retryLimit: 23,
      retryDelay: 30,
      retryBackoff: true,
      retryDelayMax: 3600,
      expireInSeconds: 120,
      heartbeatSeconds: 30,
    });
  });

  it('turns backoff off for a queue that never retries', () => {
    expect(toBossUpdateOptions(QUEUE_SPECS[QUEUES.cleanup])).toEqual({
      deadLetter: null,
      retryLimit: 0,
      retryDelay: 0,
      retryBackoff: false,
      retryDelayMax: null,
      expireInSeconds: 300,
      heartbeatSeconds: null,
    });
  });

  it('is derived for every retrying queue from the same spec as the create options', () => {
    for (const name of RETRYING) {
      const create = toBossQueueOptions(QUEUE_SPECS[name]);
      const update = toBossUpdateOptions(QUEUE_SPECS[name]);
      expect(update).toMatchObject(create);
    }
  });
});

describe('pg-boss instance options', () => {
  it('make the producer install nothing, supervise nothing and schedule nothing', () => {
    const options = producerBossOptions(configWith());
    expect(options).toMatchObject({
      connectionString: baseEnv.DATABASE_URL,
      migrate: false,
      supervise: false,
      schedule: false,
      registerInstance: false,
    });
  });

  it('make the worker supervise and schedule, and never migrate', () => {
    expect(workerBossOptions(configWith())).toMatchObject({
      connectionString: baseEnv.DATABASE_URL,
      migrate: false,
      supervise: true,
      schedule: true,
    });
  });

  it('set both the supervise and the monitor interval of the worker from SUPERVISE_SECONDS (PB-10)', () => {
    for (const seconds of ['1', '7', '60']) {
      const options = workerBossOptions(configWith({ SUPERVISE_SECONDS: seconds }));
      expect(options.superviseIntervalSeconds).toBe(Number(seconds));
      expect(options.monitorIntervalSeconds).toBe(Number(seconds));
    }
  });

  it('are accepted by the library', () => {
    expect(() => new PgBoss(producerBossOptions(configWith()))).not.toThrow();
    expect(
      () => new PgBoss(workerBossOptions(configWith({ SUPERVISE_SECONDS: '1' }))),
    ).not.toThrow();
  });
});
