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

  // The same scope, with no body schema: what the webhook route is. The parser must not refuse a
  // body it cannot parse, because the handler has to verify a signature first.
  app.register(async (scope) => {
    await scope.register(rawBodyPlugin);
    scope.post('/api/test/raw-no-schema', async (request) => ({
      body: request.body ?? null,
      rawBase64: request.rawBody?.toString('base64') ?? null,
    }));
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

describe('rawBodyPlugin: a body it cannot parse is left to the handler (security review, finding 4)', () => {
  const post = (
    app: ReturnType<typeof makeApp>,
    contentType: string | undefined,
    payload: string,
  ) =>
    app.inject({
      method: 'POST',
      url: '/api/test/raw-no-schema',
      headers: contentType === undefined ? {} : { 'content-type': contentType },
      payload,
    });

  it.each([
    ['invalid JSON', 'application/json', '{"a": '],
    ['an empty JSON body', 'application/json', ''],
    ['a prototype-poisoning key', 'application/json', '{"a":"x","__proto__":{"admin":true}}'],
    ['a content type with no parser', 'application/xml', '<a>x</a>'],
    ['form data', 'application/x-www-form-urlencoded', 'a=x'],
  ])(
    'does not answer for %s: the handler runs, with the bytes and no body',
    async (_name, type, payload) => {
      const app = makeApp();
      const response = await post(app, type, payload);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        body: null,
        rawBase64: Buffer.from(payload, 'utf8').toString('base64'),
      });
    },
  );

  it('still hands over the parsed body when it parses', async () => {
    const app = makeApp();
    const response = await post(app, 'application/json', '{"a":"x"}');
    expect(response.json()).toEqual({
      body: { a: 'x' },
      rawBase64: Buffer.from('{"a":"x"}').toString('base64'),
    });
  });

  it('keeps a route with a body schema safe: an unparseable body is still 400 validation_error', async () => {
    const app = makeApp();
    for (const [type, payload] of [
      ['application/json', '{"a": '],
      ['application/xml', '<a>x</a>'],
    ] as const) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/test/raw',
        headers: { 'content-type': type },
        payload,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe('validation_error');
      expect(response.body).not.toContain('<a>');
    }
  });
});
