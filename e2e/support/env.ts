import path from 'node:path';

// Constants of the end-to-end stack (design section 13, tests E1 to E3). One place, so a port or a
// URL is never typed twice. The ports are the ones `docker-compose.yml` publishes and the ones the
// API and the Vite dev server default to: the run uses them as they are and refuses to start if one
// is taken (see `stack.ts`), it never moves to another port and never stops somebody else's process.

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
export const ARTIFACTS_DIR = path.join(REPO_ROOT, 'e2e', '.artifacts');
export const LOG_DIR = path.join(ARTIFACTS_DIR, 'logs');
export const PIDFILE = path.join(ARTIFACTS_DIR, 'pids.json');

/** A Compose project of its own: `down -v` of it can never touch the `orders` project and its volume. */
export const COMPOSE_PROJECT = 'orders-e2e';

export const PORTS = {
  postgres: 5433,
  smtp: 1025,
  mailpit: 8025,
  api: 3000,
  web: 5173,
} as const;

// 127.0.0.1 everywhere (the API listens on it, the Vite proxy points at it, Compose binds it), so
// no run depends on how `localhost` resolves.
export const URLS = {
  web: `http://127.0.0.1:${PORTS.web}`,
  api: `http://127.0.0.1:${PORTS.api}`,
  mailpit: `http://127.0.0.1:${PORTS.mailpit}`,
} as const;

/**
 * How long an order lives in this stack, in seconds. E1 and E3 finish well inside it; E2 waits for
 * it. It is the only business-time knob the tests turn (design section 13: "a short TTL only in
 * end-to-end tests").
 */
export const ORDER_EXPIRY_SECONDS = 45;

/** The seeded customers and the facts the tests rely on (`apps/api/seed/`). */
export const SEED = {
  alice: { id: 'cus_alice', email: 'alice@example.com', name: 'Alice Morgan', currency: 'GBP' },
} as const;

/**
 * The environment of the API and the worker: the values of `.env.example`, with the simulator on, a
 * short order lifetime and a short supervise interval. It is built here and passed whole to each
 * process, so a developer's own `.env` (which `npm run start:api` would read) cannot change a run.
 */
export function serviceEnv(): Record<string, string> {
  return {
    NODE_ENV: 'development',
    LOG_LEVEL: 'info',
    DATABASE_URL: `postgres://orders:orders@127.0.0.1:${PORTS.postgres}/orders`,
    API_PORT: String(PORTS.api),
    WEBHOOK_TARGET_URL: `${URLS.api}/api/webhooks/payments`,
    WEBHOOK_TOLERANCE_SECONDS: '300',
    ORDER_EXPIRY_SECONDS: String(ORDER_EXPIRY_SECONDS),
    SWEEP_CRON: '* * * * *',
    SUPERVISE_SECONDS: '5',
    SIMULATOR_ENABLED: 'true',
    REFUND_SIMULATOR_MODE: 'success',
    // The fake development secret of `.env.example` (public, 40 characters).
    PAYMENT_WEBHOOK_SECRET: 'not-a-real-secret-dev-only-0123456789abc',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(PORTS.smtp),
    MAIL_FROM: 'orders@example.com',
  };
}
