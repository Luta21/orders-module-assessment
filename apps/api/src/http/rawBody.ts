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
// parser (same prototype-poisoning protection, and its errors never quote the body). Zod still
// validates the parsed body.
//
// A body that does not parse is not rejected here: the bytes are kept and the body is `undefined`,
// so the handler can verify the signature first and answer 400 only to a caller that signed (an
// `undefined` body fails the event schema like any other body that is not an event). Any other
// content type goes the same way (design section 8: the signature is judged before the body is
// read).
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
    void parseJson(request, bytes.toString('utf8'), (err, parsed) => {
      if (err) done(null, undefined);
      else done(null, parsed);
    });
  });
  // The catch-all for every other content type (XML, form data): the same bytes kept, no body.
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (request, body, done) => {
    request.rawBody = Buffer.isBuffer(body) ? body : Buffer.from(body);
    done(null, undefined);
  });
}

Object.assign(rawBodyPlugin, { [Symbol.for('skip-override')]: true });
