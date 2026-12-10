import { readdirSync, readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.ts';
import { buildApp } from './app.ts';
import { loggerOptions, serializeError } from './logging.ts';

// Finding 6.6 of the security review: a database error's `detail` is the whole failing row for a
// NOT NULL or CHECK violation, and `customers`, `orders` and `email_notifications` rows hold an
// address. pino's default `err` serializer copies every enumerable property of an error into the
// log line, so the API's and the worker's loggers use `serializeError`, an allow-list.

const PROBE = 'row-leak-probe@example.com';

// A `pg` error as the driver builds it from a server's ErrorResponse: every field a Postgres
// error carries, with the failing row in `detail`.
function databaseError(): pg.DatabaseError {
  const err = new pg.DatabaseError(
    'new row for relation "customers" violates check constraint "customers_completed_orders_count_chk"',
    120,
    'error',
  );
  err.code = '23514';
  err.severity = 'ERROR';
  err.detail = `Failing row contains (cus_t1, Test Customer, ${PROBE}, GB, GBP, -1, 0).`;
  err.schema = 'public';
  err.table = 'customers';
  err.column = 'email';
  err.dataType = 'text';
  err.constraint = 'customers_completed_orders_count_chk';
  err.where = `SQL statement "insert ... ${PROBE}"`;
  err.routine = 'ExecConstraints';
  err.position = '12';
  err.internalQuery = `select '${PROBE}'`;
  return err;
}

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(String(chunk));
      callback();
    },
  });
  return {
    lines,
    stream,
    parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

describe('serializeError', () => {
  it('keeps what finds the failing statement and drops every other member of a database error', () => {
    const out = serializeError(databaseError());
    expect(out).toMatchObject({
      type: 'DatabaseError',
      code: '23514',
      constraint: 'customers_completed_orders_count_chk',
    });
    expect(String(out.message)).toContain('customers_completed_orders_count_chk');
    expect(typeof out.stack).toBe('string');
    expect(Object.keys(out).sort()).toEqual(['code', 'constraint', 'message', 'stack', 'type']);
    expect(JSON.stringify(out)).not.toContain(PROBE);
  });

  it('keeps errno and syscall of a network error, and drops its address and port', () => {
    const err = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
      errno: -61,
      syscall: 'connect',
      address: '10.0.0.7',
      port: 5432,
    });
    expect(serializeError(err)).toMatchObject({
      type: 'Error',
      code: 'ECONNREFUSED',
      errno: -61,
      syscall: 'connect',
    });
    expect(serializeError(err)).not.toHaveProperty('address');
    expect(serializeError(err)).not.toHaveProperty('port');
  });

  it('drops a member nobody has looked at: it is an allow-list', () => {
    const err = Object.assign(new Error('boom'), { customerEmail: PROBE, payload: { to: PROBE } });
    const out = serializeError(err);
    expect(out).not.toHaveProperty('customerEmail');
    expect(out).not.toHaveProperty('payload');
    expect(JSON.stringify(out)).not.toContain(PROBE);
  });

  it('reduces a thrown object to its type, and keeps a thrown string', () => {
    expect(serializeError({ email: PROBE, detail: PROBE })).toEqual({
      type: 'NonError',
      message: '',
      stack: '',
    });
    expect(serializeError(undefined)).toEqual({ type: 'NonError', message: '', stack: '' });
    expect(serializeError('plain text')).toEqual({
      type: 'NonError',
      message: 'plain text',
      stack: '',
    });
  });

  it('keeps the chain of causes in the message and the stack, as pino builds them, and nothing else of a cause', () => {
    const inner = databaseError();
    const outer = new Error('could not save the order', { cause: inner });
    const out = serializeError(outer);
    expect(String(out.message)).toContain('could not save the order');
    expect(JSON.stringify(out)).not.toContain(PROBE);
    expect(out).not.toHaveProperty('cause');
  });
});

describe('a plain pino logger with the serializer', () => {
  it('writes a database error without its detail, and the unfixed default does write it', () => {
    const fixed = capture();
    pino({ level: 'info', serializers: { err: serializeError } }, fixed.stream).error(
      { err: databaseError() },
      'job handler failed',
    );
    expect(fixed.lines.join('')).not.toContain(PROBE);
    const entry = fixed.parsed()[0] as { err: Record<string, unknown> };
    expect(entry.err).toMatchObject({ type: 'DatabaseError', code: '23514' });
    expect(entry.err).not.toHaveProperty('detail');

    // The control: pino's own serializer, which is what the logger used before, writes the row.
    const plain = capture();
    pino({ level: 'info' }, plain.stream).error({ err: databaseError() }, 'job handler failed');
    expect(plain.lines.join('')).toContain(PROBE);
  });
});

describe('the API logger', () => {
  const baseEnv = {
    DATABASE_URL: 'postgres://orders:orders@localhost:5432/orders',
    PAYMENT_WEBHOOK_SECRET: 'x'.repeat(32),
  };

  it('uses the serializer in its options', () => {
    const options = loggerOptions(loadConfig({ ...baseEnv }));
    expect(options.serializers.err).toBe(serializeError);
  });

  it('logs a 500 from a database error without the failing row, and answers without it too', async () => {
    const { lines, stream } = capture();
    const app = buildApp({
      config: loadConfig({ ...baseEnv, LOG_LEVEL: 'info' }),
      db: undefined as never,
      boss: undefined as never,
      ports: undefined as never,
      readiness: async () => {},
      lifecycle: { draining: false },
      logStream: stream,
    });
    app.get('/api/test/db-error', async () => {
      throw databaseError();
    });
    const response = await app.inject({ method: 'GET', url: '/api/test/db-error' });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain(PROBE);

    const text = lines.join('');
    expect(text).toContain('request failed');
    // It still says which constraint failed: the log is of use to an operator.
    expect(text).toContain('customers_completed_orders_count_chk');
    expect(text).not.toContain(PROBE);
    expect(text).not.toContain('Failing row');
    expect(text).not.toContain('"detail"');
  });
});

describe('every logger the application builds', () => {
  // Wherever a pino instance is made in production code, it is given the serializer. The worker is
  // a script, so no unit test can start it; this is the guard against a second logger that is not
  // told (the review named the API's logger, `worker.ts` and "wherever else").
  const sourceRoot = fileURLToPath(new URL('..', import.meta.url));
  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sources(path);
      return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
    });
  }

  it('passes the err serializer to every pino() call in src', () => {
    const calls: string[] = [];
    for (const path of sources(sourceRoot)) {
      const text = readFileSync(path, 'utf8');
      for (const match of text.matchAll(/\bpino\(/g)) {
        const statement = text.slice(match.index, text.indexOf(');', match.index) + 2);
        calls.push(`${relative(sourceRoot, path)}: ${statement}`);
        expect(statement, path).toContain('err: serializeError');
      }
    }
    // The worker's logger exists, so the scan is not vacuous.
    expect(calls.some((call) => call.startsWith('worker.ts'))).toBe(true);
  });
});
