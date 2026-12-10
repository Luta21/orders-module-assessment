import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, loadConfigOrExit } from './index.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

const DATABASE_URL = 'postgres://orders:orders@localhost:5432/orders';
const SECRET_32 = 's3cr3t-'.padEnd(32, 'k');
const SECRET_31 = 's3cr3t-'.padEnd(31, 'k');

const minimal = { DATABASE_URL, PAYMENT_WEBHOOK_SECRET: SECRET_32 };

function failure(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error('expected loadConfig to throw a ConfigError');
}

function runInChild(env: Record<string, string | undefined>) {
  const script =
    "import { loadConfigOrExit } from './apps/api/src/config/index.ts'; " +
    `loadConfigOrExit(${JSON.stringify(env)});`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
}

describe('loadConfig defaults', () => {
  it('returns the documented defaults for the two required variables', () => {
    const config = loadConfig(minimal);
    expect(config).toEqual({
      nodeEnv: 'development',
      logLevel: 'info',
      databaseUrl: DATABASE_URL,
      apiPort: 3000,
      webhookTargetUrl: 'http://127.0.0.1:3000/api/webhooks/payments',
      webhookToleranceSeconds: 300,
      orderExpirySeconds: 600,
      sweepCron: '* * * * *',
      smtpHost: 'localhost',
      smtpPort: 1025,
      mailFrom: 'orders@example.com',
      paymentWebhookSecret: SECRET_32,
      simulatorEnabled: false,
      refundSimulatorMode: 'success',
      superviseSeconds: 60,
    });
    expect(config.jobRetryBaseSeconds).toBeUndefined();
    expect(config.jobRetryMaxDelaySeconds).toBeUndefined();
    expect(config.jobRetryLimit).toBeUndefined();
    expect(config.callTimeoutSeconds).toBeUndefined();
  });

  it('ignores variables it does not know', () => {
    expect(() => loadConfig({ ...minimal, PATH: '/usr/bin', HOME: '/home/x' })).not.toThrow();
  });

  it('treats an empty or blank value as unset', () => {
    const config = loadConfig({ ...minimal, API_PORT: '', SMTP_HOST: '   ', LOG_LEVEL: '' });
    expect(config.apiPort).toBe(3000);
    expect(config.smtpHost).toBe('localhost');
    expect(config.logLevel).toBe('info');
    expect(failure({ ...minimal, DATABASE_URL: '' }).variables).toContain('DATABASE_URL');
  });

  it('builds the default webhook target from API_PORT and honours an explicit one', () => {
    expect(loadConfig({ ...minimal, API_PORT: '4100' }).webhookTargetUrl).toBe(
      'http://127.0.0.1:4100/api/webhooks/payments',
    );
    expect(
      loadConfig({ ...minimal, API_PORT: '4100', WEBHOOK_TARGET_URL: 'http://api:8080/hook' })
        .webhookTargetUrl,
    ).toBe('http://api:8080/hook');
  });
});

describe('loadConfig overrides', () => {
  it('reads every variable it supports', () => {
    const config = loadConfig({
      ...minimal,
      NODE_ENV: 'test',
      LOG_LEVEL: 'debug',
      API_PORT: '4000',
      WEBHOOK_TOLERANCE_SECONDS: '120',
      ORDER_EXPIRY_SECONDS: '30',
      SWEEP_CRON: '*/5 * * * *',
      SMTP_HOST: 'mail.internal',
      SMTP_PORT: '2525',
      MAIL_FROM: 'shop@example.org',
      SIMULATOR_ENABLED: 'true',
      REFUND_SIMULATOR_MODE: 'decline',
      SUPERVISE_SECONDS: '5',
      JOB_RETRY_BASE_SECONDS: '1',
      JOB_RETRY_MAX_DELAY_SECONDS: '2',
      JOB_RETRY_LIMIT: '3',
      CALL_TIMEOUT_SECONDS: '4',
    });
    expect(config).toMatchObject({
      nodeEnv: 'test',
      logLevel: 'debug',
      apiPort: 4000,
      webhookToleranceSeconds: 120,
      orderExpirySeconds: 30,
      sweepCron: '*/5 * * * *',
      smtpHost: 'mail.internal',
      smtpPort: 2525,
      mailFrom: 'shop@example.org',
      simulatorEnabled: true,
      refundSimulatorMode: 'decline',
      superviseSeconds: 5,
      jobRetryBaseSeconds: 1,
      jobRetryMaxDelaySeconds: 2,
      jobRetryLimit: 3,
      callTimeoutSeconds: 4,
    });
  });

  it('accepts the simulator in development and test, and a disabled one in production', () => {
    expect(() => loadConfig({ ...minimal, SIMULATOR_ENABLED: 'true' })).not.toThrow();
    expect(() =>
      loadConfig({ ...minimal, SIMULATOR_ENABLED: 'true', NODE_ENV: 'test' }),
    ).not.toThrow();
    expect(() =>
      loadConfig({ ...minimal, SIMULATOR_ENABLED: 'false', NODE_ENV: 'production' }),
    ).not.toThrow();
    expect(() => loadConfig({ ...minimal, NODE_ENV: 'production' })).not.toThrow();
  });

  it('accepts the edges of the port range and the other cron shapes', () => {
    expect(loadConfig({ ...minimal, API_PORT: '1' }).apiPort).toBe(1);
    expect(loadConfig({ ...minimal, API_PORT: '65535' }).apiPort).toBe(65535);
    expect(loadConfig({ ...minimal, SWEEP_CRON: '0 3 * * 1-5' }).sweepCron).toBe('0 3 * * 1-5');
    expect(loadConfig({ ...minimal, SWEEP_CRON: '0,30 * * * *' }).sweepCron).toBe('0,30 * * * *');
  });
});

describe('loadConfig rejections (U10)', () => {
  const rejected: [string, Record<string, string | undefined>, string][] = [
    ['a missing DATABASE_URL', { PAYMENT_WEBHOOK_SECRET: SECRET_32 }, 'DATABASE_URL'],
    [
      'a DATABASE_URL that is not a postgres URL',
      { ...minimal, DATABASE_URL: 'mysql://u:p@h/db' },
      'DATABASE_URL',
    ],
    ['a missing PAYMENT_WEBHOOK_SECRET', { DATABASE_URL }, 'PAYMENT_WEBHOOK_SECRET'],
    [
      'a PAYMENT_WEBHOOK_SECRET of 31 characters',
      { ...minimal, PAYMENT_WEBHOOK_SECRET: SECRET_31 },
      'PAYMENT_WEBHOOK_SECRET',
    ],
    ['a SWEEP_CRON in words', { ...minimal, SWEEP_CRON: 'every minute' }, 'SWEEP_CRON'],
    ['a SWEEP_CRON of four fields', { ...minimal, SWEEP_CRON: '* * * *' }, 'SWEEP_CRON'],
    ['a SWEEP_CRON of six fields', { ...minimal, SWEEP_CRON: '* * * * * *' }, 'SWEEP_CRON'],
    [
      'the simulator enabled in production',
      { ...minimal, SIMULATOR_ENABLED: 'true', NODE_ENV: 'production' },
      'SIMULATOR_ENABLED',
    ],
    ['SIMULATOR_ENABLED=yes', { ...minimal, SIMULATOR_ENABLED: 'yes' }, 'SIMULATOR_ENABLED'],
    ['SIMULATOR_ENABLED=TRUE', { ...minimal, SIMULATOR_ENABLED: 'TRUE' }, 'SIMULATOR_ENABLED'],
    ['API_PORT=abc', { ...minimal, API_PORT: 'abc' }, 'API_PORT'],
    ['API_PORT=0', { ...minimal, API_PORT: '0' }, 'API_PORT'],
    ['API_PORT=65536', { ...minimal, API_PORT: '65536' }, 'API_PORT'],
    ['SMTP_PORT=0', { ...minimal, SMTP_PORT: '0' }, 'SMTP_PORT'],
    ['ORDER_EXPIRY_SECONDS=0', { ...minimal, ORDER_EXPIRY_SECONDS: '0' }, 'ORDER_EXPIRY_SECONDS'],
    ['ORDER_EXPIRY_SECONDS=-5', { ...minimal, ORDER_EXPIRY_SECONDS: '-5' }, 'ORDER_EXPIRY_SECONDS'],
    [
      'ORDER_EXPIRY_SECONDS=1.5',
      { ...minimal, ORDER_EXPIRY_SECONDS: '1.5' },
      'ORDER_EXPIRY_SECONDS',
    ],
    [
      'WEBHOOK_TOLERANCE_SECONDS=0',
      { ...minimal, WEBHOOK_TOLERANCE_SECONDS: '0' },
      'WEBHOOK_TOLERANCE_SECONDS',
    ],
    ['SUPERVISE_SECONDS=0', { ...minimal, SUPERVISE_SECONDS: '0' }, 'SUPERVISE_SECONDS'],
    [
      'WEBHOOK_TARGET_URL that is not a URL',
      { ...minimal, WEBHOOK_TARGET_URL: 'nope' },
      'WEBHOOK_TARGET_URL',
    ],
    [
      'REFUND_SIMULATOR_MODE=explode',
      { ...minimal, REFUND_SIMULATOR_MODE: 'explode' },
      'REFUND_SIMULATOR_MODE',
    ],
    ['LOG_LEVEL=verbose', { ...minimal, LOG_LEVEL: 'verbose' }, 'LOG_LEVEL'],
    ['NODE_ENV=staging', { ...minimal, NODE_ENV: 'staging' }, 'NODE_ENV'],
    ['JOB_RETRY_LIMIT=0', { ...minimal, JOB_RETRY_LIMIT: '0' }, 'JOB_RETRY_LIMIT'],
    [
      'CALL_TIMEOUT_SECONDS=abc',
      { ...minimal, CALL_TIMEOUT_SECONDS: 'abc' },
      'CALL_TIMEOUT_SECONDS',
    ],
  ];

  it.each(rejected)('throws ConfigError for %s', (_label, env, variable) => {
    const error = failure(env);
    expect(error).toBeInstanceOf(Error);
    expect(error.variables).toContain(variable);
    expect(error.message).toContain(variable);
  });

  it('lists every bad variable when two are wrong at once', () => {
    const error = failure({ ...minimal, API_PORT: 'abc', SWEEP_CRON: 'every minute' });
    expect(error.variables).toEqual(expect.arrayContaining(['API_PORT', 'SWEEP_CRON']));
    expect(error.variables).toHaveLength(2);
  });

  it('lists each missing required variable once, in a stable order', () => {
    const error = failure({ DATABASE_URL: '', PAYMENT_WEBHOOK_SECRET: '' });
    expect(error.variables).toEqual(['DATABASE_URL', 'PAYMENT_WEBHOOK_SECRET']);
  });

  it('never echoes a rejected value (Review Focus 2)', () => {
    const error = failure({
      DATABASE_URL: 'http://dbuser:hunter2@db.internal/orders',
      PAYMENT_WEBHOOK_SECRET: SECRET_31,
      SWEEP_CRON: 'every minute',
      API_PORT: 'port-abc',
    });
    const everything = [error.message, JSON.stringify(error.issues), String(error.stack)].join(
      '\n',
    );
    expect(everything).not.toContain(SECRET_31);
    expect(everything).not.toContain('hunter2');
    expect(everything).not.toContain('every minute');
    expect(everything).not.toContain('port-abc');
    expect(error.variables).toEqual(
      expect.arrayContaining(['DATABASE_URL', 'PAYMENT_WEBHOOK_SECRET', 'SWEEP_CRON', 'API_PORT']),
    );
  });

  it('gives a reason for every variable', () => {
    const error = failure({ ...minimal, PAYMENT_WEBHOOK_SECRET: SECRET_31 });
    expect(error.issues).toHaveLength(1);
    expect(error.issues[0]?.variable).toBe('PAYMENT_WEBHOOK_SECRET');
    expect(error.issues[0]?.reason).toMatch(/32/);
  });
});

describe('the published example webhook secret (security review, finding 3b)', () => {
  // `.env.example` is public, so its secret is known to anyone who has read the repository. A
  // production process refuses it: with it, anyone could sign a "payment succeeded" event.
  const example = readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8')
    .split('\n')
    .find((line) => line.startsWith('PAYMENT_WEBHOOK_SECRET='))
    ?.slice('PAYMENT_WEBHOOK_SECRET='.length)
    .trim();

  it('reads a secret from .env.example, so the test cannot pass on an empty string', () => {
    expect(example?.length).toBeGreaterThanOrEqual(32);
  });

  it('is rejected when NODE_ENV is production, naming the variable and never printing the value', () => {
    const error = failure({
      DATABASE_URL,
      PAYMENT_WEBHOOK_SECRET: example,
      NODE_ENV: 'production',
    });
    expect(error.variables).toEqual(['PAYMENT_WEBHOOK_SECRET']);
    expect(error.issues[0]?.reason).toMatch(/example/i);
    const everything = [error.message, JSON.stringify(error.issues), String(error.stack)].join(
      '\n',
    );
    expect(everything).not.toContain(example);
  });

  it('is accepted in development and test, where it is meant to be used', () => {
    expect(() =>
      loadConfig({ DATABASE_URL, PAYMENT_WEBHOOK_SECRET: example, NODE_ENV: 'development' }),
    ).not.toThrow();
    expect(() =>
      loadConfig({ DATABASE_URL, PAYMENT_WEBHOOK_SECRET: example, NODE_ENV: 'test' }),
    ).not.toThrow();
    expect(() => loadConfig({ DATABASE_URL, PAYMENT_WEBHOOK_SECRET: example })).not.toThrow();
  });

  it('accepts another secret in production', () => {
    expect(() =>
      loadConfig({ DATABASE_URL, PAYMENT_WEBHOOK_SECRET: SECRET_32, NODE_ENV: 'production' }),
    ).not.toThrow();
  });

  it('exits 1 as a process, naming the variable and not printing the secret', () => {
    const result = runInChild({
      DATABASE_URL,
      PAYMENT_WEBHOOK_SECRET: example,
      NODE_ENV: 'production',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('PAYMENT_WEBHOOK_SECRET');
    expect(result.stderr).not.toContain(example);
  });
});

describe('loadConfigOrExit', () => {
  it('returns the config when the environment is valid', () => {
    expect(loadConfigOrExit(minimal).databaseUrl).toBe(DATABASE_URL);
  });

  it('exits 1 and names the missing variable on stderr when run as a process', () => {
    const result = runInChild({});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Invalid configuration:');
    expect(result.stderr).toContain('DATABASE_URL');
    expect(result.stderr).toContain('PAYMENT_WEBHOOK_SECRET');
    expect(result.stdout).toBe('');
  });

  it('exits 1 for a short secret without printing the secret', () => {
    const result = runInChild({ DATABASE_URL, PAYMENT_WEBHOOK_SECRET: SECRET_31 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('PAYMENT_WEBHOOK_SECRET');
    expect(result.stderr).not.toContain(SECRET_31);
  });

  it('exits 1 for the simulator in production, naming SIMULATOR_ENABLED', () => {
    const result = runInChild({ ...minimal, SIMULATOR_ENABLED: 'true', NODE_ENV: 'production' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('SIMULATOR_ENABLED');
  });

  it('exits 0 and prints nothing for a valid environment', () => {
    const result = runInChild(minimal);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });
});
