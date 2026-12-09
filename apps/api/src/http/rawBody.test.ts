import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../config/index.ts';
import { buildApp } from './app.ts';
import { rawBodyPlugin } from './rawBody.ts';

function makeApp() {
  const config = loadConfig({
    DATABASE_URL: 'postgres://orders:orders@localhost:5432/orders',
    PAYMENT_WEBHOOK_SECRET: 'x'.repeat(32),
    LOG_LEVEL: 'silent',
  });
  const app = buildApp({
    config,
    // These tests never reach a route that uses the database or the producer, so neither is built.
    db: undefined as never,
    boss: undefined as never,
    ports: undefined as never,
    readiness: async () => {},
    lifecycle: { draining: false },
  });

  // A route that needs the exact bytes: it lives in a scope that has the raw-body parser.
  app.register(async (scope) => {
    await scope.register(rawBodyPlugin);
    scope
      .withTypeProvider<ZodTypeProvider>()
      .post(
        '/api/test/raw',
        { schema: { body: z.object({ a: z.string() }) } },
        async (request) => ({
          parsed: request.body,
          rawBase64: request.rawBody?.toString('base64') ?? null,
        }),
      );
  });

  // A sibling route outside that scope: no raw bytes.
  app
    .withTypeProvider<ZodTypeProvider>()
    .post(
      '/api/test/plain',
      { schema: { body: z.object({ a: z.string() }) } },
      async (request) => ({ hasRawBody: request.rawBody !== undefined, parsed: request.body }),
    );
  return app;
}

describe('rawBodyPlugin (FA-1)', () => {
  it('hands the route the exact bytes and the parsed, validated body', async () => {
    const app = makeApp();
    const payload = '{ "a" : "é" }'; // extra spaces and a non-ASCII character
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/raw',
      headers: { 'content-type': 'application/json' },
      payload,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.parsed).toEqual({ a: 'é' });
    expect(Buffer.from(body.rawBase64, 'base64').equals(Buffer.from(payload, 'utf8'))).toBe(true);
  });

  it('keeps the bytes when the content type carries a charset', async () => {
    const app = makeApp();
    const payload = '{"a":"x"}\n';
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/raw',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      payload,
    });
    expect(response.statusCode).toBe(200);
    expect(Buffer.from(response.json().rawBase64, 'base64').toString('utf8')).toBe(payload);
  });

  it('still validates with Zod: a body that fails the schema is 400 validation_error', async () => {
    const app = makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/raw',
      headers: { 'content-type': 'application/json' },
      payload: '{"a": 5}',
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json().code).toBe('validation_error');
    expect(response.json().errors[0].path).toBe('a');
  });

  it('answers malformed JSON with 400 validation_error', async () => {
    const app = makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/raw',
      headers: { 'content-type': 'application/json' },
      payload: '{"a": ',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
  });

  it('answers an empty JSON body with 400 validation_error', async () => {
    const app = makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/raw',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects a prototype-poisoning key like the default parser does', async () => {
    const app = makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/raw',
      headers: { 'content-type': 'application/json' },
      payload: '{"a":"x","__proto__":{"admin":true}}',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
  });

  it('leaves a sibling route outside the plugin without raw bytes', async () => {
    const app = makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/test/plain',
      headers: { 'content-type': 'application/json' },
      payload: '{"a":"x"}',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ hasRawBody: false, parsed: { a: 'x' } });
  });
});
