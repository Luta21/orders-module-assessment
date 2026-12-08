import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    // The exact bytes of a JSON request body. Only set on routes inside a scope that
    // registered `rawBodyPlugin`; `undefined` everywhere else.
    rawBody?: Buffer;
  }
}

// A signature is computed over the exact bytes the sender signed, so the webhook route
// needs them as well as the parsed body. This replaces the JSON parser of the scope it is
// registered in with one that keeps the buffer, then parses it with Fastify's own default
// parser (same prototype-poisoning protection and the same fixed 400 errors, which never
// quote the body). Zod still validates the parsed body.
//
// It does not use fastify-plugin; it opts out of encapsulation the same way, so it applies to
// the scope that registers it and to nothing outside:
//   app.register(async (scope) => { await scope.register(rawBodyPlugin); scope.post(...) })
export async function rawBodyPlugin(app: FastifyInstance): Promise<void> {
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.decorateRequest('rawBody', undefined);
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    // parseAs 'buffer' delivers a Buffer; the type is wider, hence the normalisation.
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
    request.rawBody = bytes;
    // Fastify types the default parser as a callback or promise form; the callback form
    // used here never returns a promise, so `void` records that the result is not awaited.
    void parseJson(request, bytes.toString('utf8'), done);
  });
}

Object.assign(rawBodyPlugin, { [Symbol.for('skip-override')]: true });
