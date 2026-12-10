import { writeSync } from 'node:fs';
import { z } from 'zod';

// Start-up configuration (design section 14). One Zod schema over the environment
// strings, shared by both entrypoints (API and worker). A bad value stops the process
// with the variable's name and a reason, and never prints the value: a database URL or
// a webhook secret must not reach a log.

const NODE_ENVS = ['development', 'test', 'production'] as const;
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
const REFUND_SIMULATOR_MODES = ['success', 'decline', 'timeout'] as const;

export type Config = {
  nodeEnv: (typeof NODE_ENVS)[number];
  logLevel: (typeof LOG_LEVELS)[number];
  databaseUrl: string;
  apiPort: number;
  webhookTargetUrl: string;
  webhookToleranceSeconds: number;
  orderExpirySeconds: number;
  sweepCron: string;
  smtpHost: string;
  smtpPort: number;
  mailFrom: string;
  paymentWebhookSecret: string;
  simulatorEnabled: boolean;
  refundSimulatorMode: (typeof REFUND_SIMULATOR_MODES)[number];
  superviseSeconds: number;
  // Test overrides (design section 10). Unset in production.
  jobRetryBaseSeconds?: number;
  jobRetryMaxDelaySeconds?: number;
  jobRetryLimit?: number;
  callTimeoutSeconds?: number;
};

export type ConfigIssue = { variable: string; reason: string };

export class ConfigError extends Error {
  variables: string[];
  issues: ConfigIssue[];

  constructor(issues: ConfigIssue[]) {
    super(`Invalid configuration: ${issues.map((issue) => issue.variable).join(', ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
    this.variables = issues.map((issue) => issue.variable);
  }
}

const required = { error: 'is required' };

// A whole number from an environment string, within [min, max].
function wholeNumber(min: number, max = Number.MAX_SAFE_INTEGER) {
  return z
    .string(required)
    .regex(/^\d+$/, 'must be a whole number')
    .transform(Number)
    .pipe(
      z
        .int('must be a whole number')
        .min(min, `must be at least ${min}`)
        .max(max, `must be at most ${max}`),
    );
}

function hasProtocol(value: string, protocols: string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

// Five whitespace-separated fields, each made of digits and the characters * / , -.
// pg-boss validates the real expression when the worker starts (ledger PB-11).
const CRON_FIELD = /^[\d*/,-]+$/;
function isCronShape(value: string): boolean {
  const fields = value.trim().split(/\s+/);
  return fields.length === 5 && fields.every((field) => CRON_FIELD.test(field));
}

// The webhook secret of `.env.example`, which is public. A production process refuses it: whoever
// has read the repository could otherwise sign a "payment succeeded" event for an order they started
// an attempt on (security review, finding 3b). Kept in step with `.env.example` by a config test.
const PUBLISHED_EXAMPLE_WEBHOOK_SECRET = 'not-a-real-secret-dev-only-0123456789abc';

const envShape = {
  NODE_ENV: z
    .enum(NODE_ENVS, { error: `must be one of ${NODE_ENVS.join(', ')}` })
    .default('development'),
  LOG_LEVEL: z
    .enum(LOG_LEVELS, { error: `must be one of ${LOG_LEVELS.join(', ')}` })
    .default('info'),
  DATABASE_URL: z
    .string(required)
    .refine(
      (value) => hasProtocol(value, ['postgres:', 'postgresql:']),
      'must be a postgres:// URL',
    ),
  API_PORT: wholeNumber(1, 65535).default(3000),
  WEBHOOK_TARGET_URL: z
    .string()
    .refine((value) => hasProtocol(value, ['http:', 'https:']), 'must be an http(s) URL')
    .optional(),
  WEBHOOK_TOLERANCE_SECONDS: wholeNumber(1).default(300),
  ORDER_EXPIRY_SECONDS: wholeNumber(1).default(600),
  SWEEP_CRON: z
    .string()
    .refine(isCronShape, 'must be a five-field cron expression, for example "* * * * *"')
    .default('* * * * *'),
  SMTP_HOST: z.string().default('localhost'),
  SMTP_PORT: wholeNumber(1, 65535).default(1025),
  MAIL_FROM: z.string().default('orders@example.com'),
  PAYMENT_WEBHOOK_SECRET: z.string(required).min(32, 'must be at least 32 characters'),
  SIMULATOR_ENABLED: z
    .enum(['true', 'false'], { error: 'must be true or false' })
    .transform((value) => value === 'true')
    .default(false),
  REFUND_SIMULATOR_MODE: z
    .enum(REFUND_SIMULATOR_MODES, { error: `must be one of ${REFUND_SIMULATOR_MODES.join(', ')}` })
    .default('success'),
  SUPERVISE_SECONDS: wholeNumber(1).default(60),
  JOB_RETRY_BASE_SECONDS: wholeNumber(1).optional(),
  JOB_RETRY_MAX_DELAY_SECONDS: wholeNumber(1).optional(),
  JOB_RETRY_LIMIT: wholeNumber(1).optional(),
  CALL_TIMEOUT_SECONDS: wholeNumber(1).optional(),
};

const envSchema = z.object(envShape).superRefine((env, ctx) => {
  if (env.SIMULATOR_ENABLED === true && env.NODE_ENV === 'production') {
    ctx.addIssue({
      code: 'custom',
      path: ['SIMULATOR_ENABLED'],
      message: 'must be false when NODE_ENV is production',
    });
  }
  // The reason names the variable and the rule, never the value.
  if (
    env.NODE_ENV === 'production' &&
    env.PAYMENT_WEBHOOK_SECRET === PUBLISHED_EXAMPLE_WEBHOOK_SECRET
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['PAYMENT_WEBHOOK_SECRET'],
      message: 'must not be the example secret from .env.example when NODE_ENV is production',
    });
  }
});

// Only the variables the schema knows are read, and an empty or blank value counts as unset.
function readEnvironment(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const raw: Record<string, string | undefined> = {};
  for (const name of Object.keys(envShape)) {
    const value = env[name];
    raw[name] = value === undefined || value.trim() === '' ? undefined : value;
  }
  return raw;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const result = envSchema.safeParse(readEnvironment(env));
  if (!result.success) {
    // One entry per variable (its first reason), in schema order. The reason is our own
    // message, never the offending value.
    const reasons = new Map<string, string>();
    for (const issue of result.error.issues) {
      const variable = String(issue.path[0] ?? 'CONFIGURATION');
      if (!reasons.has(variable)) reasons.set(variable, issue.message);
    }
    throw new ConfigError([...reasons].map(([variable, reason]) => ({ variable, reason })));
  }

  const data = result.data;
  return {
    nodeEnv: data.NODE_ENV,
    logLevel: data.LOG_LEVEL,
    databaseUrl: data.DATABASE_URL,
    apiPort: data.API_PORT,
    webhookTargetUrl:
      data.WEBHOOK_TARGET_URL ?? `http://127.0.0.1:${data.API_PORT}/api/webhooks/payments`,
    webhookToleranceSeconds: data.WEBHOOK_TOLERANCE_SECONDS,
    orderExpirySeconds: data.ORDER_EXPIRY_SECONDS,
    sweepCron: data.SWEEP_CRON,
    smtpHost: data.SMTP_HOST,
    smtpPort: data.SMTP_PORT,
    mailFrom: data.MAIL_FROM,
    paymentWebhookSecret: data.PAYMENT_WEBHOOK_SECRET,
    simulatorEnabled: data.SIMULATOR_ENABLED,
    refundSimulatorMode: data.REFUND_SIMULATOR_MODE,
    superviseSeconds: data.SUPERVISE_SECONDS,
    jobRetryBaseSeconds: data.JOB_RETRY_BASE_SECONDS,
    jobRetryMaxDelaySeconds: data.JOB_RETRY_MAX_DELAY_SECONDS,
    jobRetryLimit: data.JOB_RETRY_LIMIT,
    callTimeoutSeconds: data.CALL_TIMEOUT_SECONDS,
  };
}

// For the entrypoints: print the variable names and a reason each to stderr, then exit 1.
// writeSync keeps the message from being lost to a pending asynchronous write.
export function loadConfigOrExit(env: Record<string, string | undefined> = process.env): Config {
  try {
    return loadConfig(env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    const lines = [
      err.message,
      ...err.issues.map((issue) => `  ${issue.variable}: ${issue.reason}`),
      '',
    ];
    writeSync(2, lines.join('\n'));
    process.exit(1);
  }
}
