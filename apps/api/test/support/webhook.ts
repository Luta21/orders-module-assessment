import { randomUUID } from 'node:crypto';
import type { Currency, QueueName } from '@orders/shared';
import type { LightMyRequestResponse } from 'fastify';
import type { Kysely, Transaction } from 'kysely';
import type { PgBoss, SendOptions } from 'pg-boss';
import { inject } from 'vitest';
import type { Database } from '../../src/db/types.ts';
import { buildApp } from '../../src/http/app.ts';
import { signPayload } from '../../src/modules/payments/webhookSignature.ts';
import { SimulatedPaymentProvider } from '../../src/modules/simulator/provider.ts';
import type { TestApp } from './app.ts';
import { testBoss } from './boss.ts';
import { testDb } from './db.ts';
import { TEST_WEBHOOK_SECRET, testConfig } from './env.ts';

// What a test needs to play the payment provider's part: a signed webhook for `app.inject`, the
// post itself, and an application whose job producer can be made to fail.

export const WEBHOOK_URL = '/api/webhooks/payments';

export type SignedEvent = {
  /** The exact text that was signed and must be sent as the body. */
  rawBody: string;
  eventId: string;
  headers: { 'payment-signature': string; 'content-type': 'application/json' };
};

// A payment event, signed the way the delivery job signs it. Defaults: a `payment.succeeded` with a
// fresh event id, signed with the test secret at the host clock. Overrides, each for a test that
// needs the thing to be wrong:
//   secret    another secret                        t        another timestamp (unix seconds)
//   body      another body object (still compact)   rawBody  the exact text to sign and send, so a
//                                                   test can use whitespace or key order that
//                                                   `JSON.stringify` of the parsed body would not give
export function signedEvent(o: {
  secret?: string;
  type?: 'payment.succeeded' | 'payment.failed';
  eventId?: string;
  providerReference: string;
  amountMinor: number;
  currency: Currency;
  failureReason?: string;
  t?: number;
  body?: object;
  rawBody?: string;
}): SignedEvent {
  const eventId = o.eventId ?? `evt_${randomUUID()}`;
  const type = o.type ?? 'payment.succeeded';
  const failureReason =
    o.failureReason ?? (type === 'payment.failed' ? 'declined_by_simulated_bank' : undefined);
  const body = o.body ?? {
    id: eventId,
    type,
    createdAt: new Date().toISOString(),
    data: {
      providerReference: o.providerReference,
      amountMinor: o.amountMinor,
      currency: o.currency,
      ...(failureReason !== undefined ? { failureReason } : {}),
    },
  };
  const rawBody = o.rawBody ?? JSON.stringify(body);
  const t = o.t ?? Math.floor(Date.now() / 1000);
  return {
    rawBody,
    eventId,
    headers: {
      'payment-signature': signPayload(o.secret ?? TEST_WEBHOOK_SECRET, rawBody, t),
      'content-type': 'application/json',
    },
  };
}

// Posts a signed event to the webhook route of `app`. `headers` replaces the signed ones (a test of a
// missing or damaged header), `rawBody` replaces the body after signing (a tampered body).
export function postWebhook(
  app: TestApp['app'],
  event: SignedEvent,
  override: { headers?: Record<string, string>; rawBody?: string } = {},
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: WEBHOOK_URL,
    headers: override.headers ?? event.headers,
    payload: override.rawBody ?? event.rawBody,
  });
}

// The shared test producer, made to fail the jobs of one queue: `send` answers null (as pg-boss does
// when it writes no row, which `enqueue` turns into an error) or throws. Every other call, and every
// send to another queue, goes to the real producer. For the tests of the outbox: a payment whose
// confirmation cannot be queued must not commit.
export async function failingBoss(queue: QueueName, mode: 'null' | 'throw'): Promise<PgBoss> {
  const real = await testBoss();
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'send') {
        return (name: string, data: object, options: SendOptions) => {
          if (name !== queue) return target.send(name, data, options);
          return mode === 'null'
            ? Promise.resolve(null)
            : Promise.reject(new Error('the job producer is unavailable'));
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
}

// The application over the shared test database, with the producer of the caller (see
// `failingBoss`). Like `startTestApp`, which cannot take a producer of its own.
export async function startAppWithBoss(
  boss: PgBoss,
  o: { configOverrides?: Record<string, string> } = {},
): Promise<TestApp> {
  const config = testConfig(inject('databaseUrl'), { LOG_LEVEL: 'info', ...o.configOverrides });
  const db = testDb();
  const logs: string[] = [];
  const app = buildApp({
    config,
    db,
    boss,
    ports: { payment: new SimulatedPaymentProvider() },
    readiness: async () => {},
    lifecycle: { draining: false },
    logStream: { write: (message: string) => void logs.push(message.trimEnd()) },
  });
  await app.ready();
  return { app, db, logs, stop: () => app.close() };
}

// ---- a transaction a test holds open ----------------------------------------------------------------

class Rollback extends Error {}

export type HeldTransaction = {
  /** Ends the transaction and resolves once it has: with a commit, or a rollback that the caller wants. */
  release(finish: 'commit' | 'rollback'): Promise<void>;
};

// Opens a transaction on `db`, runs `work` in it and leaves it open (its locks and uncommitted rows
// stay) until `release`. Race tests use it as the other request: start the request that must wait,
// `waitForLockWait` until it is queued behind this transaction, then `release`. `db` must be a pool
// of its own, so the transaction never takes the connection the request needs.
export async function holdTransaction(
  db: Kysely<Database>,
  work: (trx: Transaction<Database>) => Promise<void>,
): Promise<HeldTransaction> {
  const ready = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<'commit' | 'rollback'>();
  const ended = db
    .transaction()
    .execute(async (trx) => {
      await work(trx);
      ready.resolve();
      if ((await gate.promise) === 'rollback') throw new Rollback();
    })
    .catch((error: unknown) => {
      if (error instanceof Rollback) return;
      ready.reject(error);
      throw error;
    });
  await ready.promise;
  return {
    async release(finish) {
      gate.resolve(finish);
      await ended;
    },
  };
}

// A `fetch` that answers from `app.inject`, so the delivery job of the simulator can be run in the
// test process against the real routes with no port: it keeps the method, the path, the headers and
// the exact body it is given, and returns the status the route answered.
export function fetchInto(app: TestApp['app']): typeof globalThis.fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const response = await app.inject({
      method: (init?.method ?? 'GET') as 'POST',
      url: new URL(String(url)).pathname,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      payload: init?.body as string,
    });
    return new Response(response.body, { status: response.statusCode });
  }) as typeof globalThis.fetch;
}
