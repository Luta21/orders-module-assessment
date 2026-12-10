import { Writable } from 'node:stream';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../config/index.ts';
import { AppError } from './errors.ts';
import { buildApp } from './app.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const baseEnv = {
  DATABASE_URL: 'postgres://orders:orders@localhost:5432/orders',
  PAYMENT_WEBHOOK_SECRET: 'x'.repeat(32),
};

function makeApp(
  options: {
    readiness?: () => Promise<void>;
    lifecycle?: { draining: boolean };
    logLevel?: string;
    logStream?: Writable;
  } = {},
) {
  const config = loadConfig({ ...baseEnv, LOG_LEVEL: options.logLevel ?? 'silent' });
  const app = buildApp({
    config,
    // These tests never reach a route that uses the database or the producer, so neither is built.
    db: undefined as never,
    boss: undefined as never,
    ports: undefined as never,
    readiness: options.readiness ?? (async () => {}),
    lifecycle: options.lifecycle ?? { draining: false },
    logStream: options.logStream,
  });
  app
    .withTypeProvider<ZodTypeProvider>()
    .post('/api/test/echo', { schema: { body: z.object({ n: z.int() }) } }, async (request) => ({
      n: request.body.n,
    }));
  app.get('/api/test/boom', async () => {
    throw new Error('exploded with password=hunter2');
  });
  app.get('/api/test/stock', async () => {
    throw new AppError('insufficient_stock', undefined, {
      productId: 'p1',
      requested: 2,
      available: 1,
    });
  });
  return app;
}

function captureLogs() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(String(chunk));
      callback();
    },
  });
  return { lines, stream };
}

describe('problem+json', () => {
  it('answers an unknown route with 404 not_found', async () => {
    const app = makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({ code: 'not_found', status: 404, type: 'about:blank' });
  });

  it('answers an unknown path outside /api the same way', async () => {
    const app = makeApp();
    const response = await app.inject({ method: 'GET', url: '/' });
    expect(response.statusCode).toBe(404);
    expect(response.json().code).toBe('not_found');
  });

  it('turns a thrown AppError into its catalogue status with extras', async () => {
    const app = makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/test/stock' });
    expect(response.statusCode).toBe(409);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({
      code: 'insufficient_stock',
      productId: 'p1',
      requested: 2,
      available: 1,
    });
  });

  it('turns an unexpected error into 500 internal_error without leaking its message', async () => {
    const app = makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/test/boom' });
    expect(response.statusCode).toBe(500);
    expect(response.json().code).toBe('internal_error');
    expect(response.body).not.toContain('hunter2');
    expect(response.json()).not.toHaveProperty('detail');
  });

  it('logs an unexpected error with its error object', async () => {
    const { lines, stream } = captureLogs();
    const app = makeApp({ logLevel: 'info', logStream: stream });
    await app.inject({ method: 'GET', url: '/api/test/boom' });
    expect(lines.join('')).toContain('exploded with password=hunter2');
  });
});

describe('request id', () => {
  it('generates a UUID per request, echoes it in the header and the problem body', async () => {
    const app = makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/nope' });
    const id = response.headers['x-request-id'];
    expect(id).toMatch(UUID);
    expect(response.json().requestId).toBe(id);
  });

  it('sets the header on successful responses too', async () => {
    const app = makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/health/live' });
    expect(response.headers['x-request-id']).toMatch(UUID);
  });

  it('ignores an incoming x-request-id', async () => {
    const app = makeApp();
    const response = await app.inject({
      method: 'GET',
      url: '/api/health/live',
      headers: { 'x-request-id': 'abc' },
    });
    expect(response.headers['x-request-id']).not.toBe('abc');
    expect(response.headers['x-request-id']).toMatch(UUID);
  });
});

describe('validation', () => {
  it('answers a schema failure with 400 validation_error and the failing path', async () => {
    const app = makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/echo',
      payload: { n: 'x' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    expect(body.errors[0].path).toBe('n');
    expect(typeof body.errors[0].message).toBe('string');
  });

  it('does not echo the rejected value', async () => {
    const app = makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/echo',
      payload: { n: 'SECRET-VALUE-123' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('SECRET-VALUE-123');
  });

  it('answers malformed JSON with 400 validation_error and does not echo the text', async () => {
    const app = makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"n": nobody@example.com',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
    expect(response.body).not.toContain('nobody@example.com');
  });

  it('answers an unsupported media type with 400 validation_error', async () => {
    const app = makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/echo',
      headers: { 'content-type': 'text/plain' },
      payload: 'hello',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
  });
});

describe('health', () => {
  it('live answers 200 ok', async () => {
    const app = makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/health/live' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  it('is only served under /api', async () => {
    const app = makeApp();
    const response = await app.inject({ method: 'GET', url: '/health/live' });
    expect(response.statusCode).toBe(404);
  });

  it('ready answers 200 when readiness resolves', async () => {
    const app = makeApp();
    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready' });
  });

  it('ready answers 503 service_unavailable with Retry-After when readiness rejects', async () => {
    const app = makeApp({
      readiness: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({ code: 'service_unavailable', status: 503 });
    expect(response.json()).not.toHaveProperty('detail');
  });

  it('ready answers 503 with Retry-After while draining, without calling readiness', async () => {
    let called = false;
    const lifecycle = { draining: false };
    const app = makeApp({
      lifecycle,
      readiness: async () => {
        called = true;
      },
    });
    lifecycle.draining = true;
    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(called).toBe(false);
  });

  it('live stays 200 while draining', async () => {
    const app = makeApp({ lifecycle: { draining: true } });
    const response = await app.inject({ method: 'GET', url: '/api/health/live' });
    expect(response.statusCode).toBe(200);
  });

  it('logs only the error code of a failed readiness check, never its text', async () => {
    const { lines, stream } = captureLogs();
    const app = makeApp({
      logLevel: 'info',
      logStream: stream,
      readiness: async () => {
        throw Object.assign(new Error('connect to 10.0.0.5 failed password=hunter2'), {
          code: 'ECONNREFUSED',
        });
      },
    });
    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });
    expect(response.statusCode).toBe(503);
    const logs = lines.join('');
    expect(logs).toContain('ECONNREFUSED');
    expect(logs).not.toContain('hunter2');
    expect(logs).not.toContain('10.0.0.5');
    expect(response.body).not.toContain('hunter2');
  });
});

describe('logging', () => {
  it('drops the query string from request logs (Review Focus 1)', async () => {
    const { lines, stream } = captureLogs();
    const app = makeApp({ logLevel: 'info', logStream: stream });
    const response = await app.inject({
      method: 'GET',
      url: '/api/health/live?email=nobody@example.com',
    });
    expect(response.statusCode).toBe(200);
    const logs = lines.join('');
    expect(lines.length).toBeGreaterThan(0);
    expect(logs).not.toContain('nobody@example.com');
    expect(logs).not.toContain('email=');
    expect(logs).toContain('/api/health/live');
  });

  it('logs the method, the path and the request id of each request', async () => {
    const { lines, stream } = captureLogs();
    const app = makeApp({ logLevel: 'info', logStream: stream });
    const response = await app.inject({ method: 'GET', url: '/api/health/live' });
    const requestLine = lines
      .map((line) => JSON.parse(line) as { req?: Record<string, unknown>; reqId?: string })
      .find((entry) => entry.req);
    expect(requestLine?.req).toMatchObject({ method: 'GET', path: '/api/health/live' });
    expect(requestLine?.reqId).toBe(response.headers['x-request-id']);
  });

  it('does not log the body of a rejected request', async () => {
    const { lines, stream } = captureLogs();
    const app = makeApp({ logLevel: 'info', logStream: stream });
    await app.inject({
      method: 'POST',
      url: '/api/test/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"email": "nobody@example.com"',
    });
    expect(lines.join('')).not.toContain('nobody@example.com');
  });
});

// Security review, finding 6: no header told a browser not to sniff a body, not to cache it, or not
// to send the address of the page in a Referer. The order detail holds an address and the contents
// of an order, so a shared cache must not keep it. Strict-Transport-Security and a content security
// policy belong to the proxy and the static host, which this process does not stand in for.
describe('security headers on every answer', () => {
  const EXPECTED = {
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  };

  const answers: Array<[string, () => Promise<{ headers: Record<string, unknown> }>]> = [];
  const request = (method: 'GET' | 'POST', url: string, payload?: object | string) => {
    const app = makeApp();
    app.get('/api/test/ok', async () => ({ ok: true }));
    return app.inject({
      method,
      url,
      ...(payload === undefined
        ? {}
        : { payload, headers: { 'content-type': 'application/json' } }),
    });
  };
  answers.push(
    ['a 200', () => request('GET', '/api/test/ok')],
    ['a 200 from a health route', () => request('GET', '/api/health/live')],
    ['a 404 for an unknown path', () => request('GET', '/api/nope')],
    ['a 404 for an unknown path outside /api', () => request('GET', '/')],
    ['a 400 from schema validation', () => request('POST', '/api/test/echo', { n: 'x' })],
    ['a 400 for malformed JSON', () => request('POST', '/api/test/echo', '{"n": ')],
    ['a 400 from the framework for a bad percent-encoding', () => request('GET', '/api/%zz')],
    ['a 409 from an AppError', () => request('GET', '/api/test/stock')],
    ['a 500', () => request('GET', '/api/test/boom')],
  );

  it.each(answers)('is on %s', async (_name, send) => {
    const response = await send();
    for (const [name, value] of Object.entries(EXPECTED)) {
      expect(response.headers[name], name).toBe(value);
    }
  });

  it('is on a 503 from readiness, beside Retry-After', async () => {
    const app = makeApp({
      readiness: async () => {
        throw new Error('database down');
      },
    });
    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    for (const [name, value] of Object.entries(EXPECTED)) {
      expect(response.headers[name], name).toBe(value);
    }
  });

  it('is on a 401 from the webhook, whose body is not parsed before the signature', async () => {
    const response = await request('POST', '/api/webhooks/payments', '{"id": ');
    expect(response.statusCode).toBe(401);
    for (const [name, value] of Object.entries(EXPECTED)) {
      expect(response.headers[name], name).toBe(value);
    }
  });

  it('does not change the content type or the request id of a problem', async () => {
    const response = await request('GET', '/api/nope');
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.headers['x-request-id']).toBeDefined();
  });
});
