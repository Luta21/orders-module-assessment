import { Writable } from 'node:stream';
import { QUEUES } from '@orders/shared';
import pg from 'pg';
import pino from 'pino';
import type { Job, PgBoss } from 'pg-boss';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.ts';
import { serializeError } from '../http/logging.ts';
import { registerHandlers, storableError, type HandlerContext } from './registry.ts';

// Finding 6.6 of the security review, the storage half: pg-boss writes the error a handler throws
// into `pgboss.job.output` with every own property of it, and a `pg` error's `detail` is the whole
// failing row. The registry therefore passes the library a fresh error. The real library and a real
// database error are in `test/integration/hardening.test.ts`; this file holds the function.

const PROBE = 'job-leak-probe@example.com';

function databaseError(): pg.DatabaseError {
  const err = new pg.DatabaseError(
    'null value in column "to_email" of relation "email_notifications" violates not-null constraint',
    110,
    'error',
  );
  err.code = '23502';
  err.detail = `Failing row contains (n1, o1, ${PROBE}, queued, 0, null).`;
  err.constraint = 'email_notifications_to_email_nn';
  err.table = 'email_notifications';
  err.column = 'to_email';
  err.where = `PL/pgSQL ... ${PROBE}`;
  return err;
}

// The way the library serializes: it keeps the own enumerable properties plus name, message, stack.
function storedAsLibraryDoes(err: Error): string {
  return JSON.stringify({
    ...err,
    name: err.name,
    message: err.message,
    stack: err.stack,
  });
}

describe('storableError', () => {
  it('is a new error that keeps the name, message, stack, code and constraint', () => {
    const original = databaseError();
    const safe = storableError(original);
    expect(safe).not.toBe(original);
    expect(safe).toBeInstanceOf(Error);
    expect(safe.name).toBe(original.name);
    expect(safe.message).toBe(original.message);
    expect(safe.stack).toBe(original.stack);
    expect(safe).toMatchObject({ code: '23502', constraint: 'email_notifications_to_email_nn' });
  });

  it('carries no other member: nothing a failing row could be in survives', () => {
    const safe = storableError(databaseError());
    expect(Object.keys(safe).sort()).toEqual(['code', 'constraint', 'name']);
    expect(safe).not.toHaveProperty('detail');
    expect(safe).not.toHaveProperty('where');
    expect(safe).not.toHaveProperty('table');
    expect(safe).not.toHaveProperty('column');
    expect(storedAsLibraryDoes(safe)).not.toContain(PROBE);
    // The control: the original, stored the way the library does, holds the row.
    expect(storedAsLibraryDoes(databaseError())).toContain(PROBE);
  });

  it('drops a cause and any member nobody has looked at', () => {
    const err = Object.assign(new Error('could not save', { cause: databaseError() }), {
      customerEmail: PROBE,
    });
    const safe = storableError(err);
    expect(safe.cause).toBeUndefined();
    expect(safe).not.toHaveProperty('customerEmail');
    expect(storedAsLibraryDoes(safe)).not.toContain(PROBE);
  });

  it('keeps a numeric code, and ignores a code or constraint of another type', () => {
    expect(storableError(Object.assign(new Error('x'), { code: 42 }))).toMatchObject({ code: 42 });
    const odd = storableError(
      Object.assign(new Error('x'), { code: { email: PROBE }, constraint: [PROBE] }),
    );
    expect(odd).not.toHaveProperty('code');
    expect(odd).not.toHaveProperty('constraint');
  });

  it('answers a value that is not an error with an error of its own, naming nothing of the value', () => {
    for (const thrown of [PROBE, { email: PROBE }, undefined, null, 7]) {
      const safe = storableError(thrown);
      expect(safe).toBeInstanceOf(Error);
      expect(safe.message).not.toContain(PROBE);
      expect(Object.keys(safe)).toEqual([]);
    }
  });
});

describe('registerHandlers: what a failed handler passes on and logs', () => {
  it('rethrows the fresh error to the library and logs the sanitised one, with the job ids', async () => {
    const callbacks = new Map<string, (jobs: Job[]) => Promise<void>>();
    const boss = {
      work: async (queue: string, _options: unknown, callback: (jobs: Job[]) => Promise<void>) => {
        callbacks.set(queue, callback);
        return 'worker-id';
      },
      schedule: async () => undefined,
    } as unknown as PgBoss;

    const lines: string[] = [];
    const log = pino(
      { level: 'info', serializers: { err: serializeError } },
      new Writable({
        write(chunk, _encoding, done) {
          lines.push(String(chunk));
          done();
        },
      }),
    );
    const original = databaseError();
    const ctx: HandlerContext = {
      db: undefined as never,
      config: loadConfig({
        DATABASE_URL: 'postgres://orders:orders@localhost:5432/orders',
        PAYMENT_WEBHOOK_SECRET: 'x'.repeat(32),
      }),
      log,
      email: undefined as never,
      refund: undefined as never,
    };
    await registerHandlers(
      boss,
      [
        {
          queue: QUEUES.expire,
          handle: async () => {
            throw original;
          },
        },
      ],
      ctx,
    );

    const callback = callbacks.get(QUEUES.expire);
    expect(callback).toBeDefined();
    const failure: unknown = await callback!([{ id: 'job-1' } as Job]).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBe(original);
    expect(failure).toMatchObject({ code: '23502', message: original.message });
    expect(storedAsLibraryDoes(failure as Error)).not.toContain(PROBE);
    const text = lines.join('');
    expect(text).toContain('job handler failed');
    expect(text).toContain('job-1');
    expect(text).toContain('email_notifications_to_email_nn');
    expect(text).not.toContain(PROBE);
  });
});
