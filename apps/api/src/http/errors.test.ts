import { describe, expect, it } from 'vitest';
import { AppError, issueMessage, toProblem } from './errors.ts';

describe('AppError', () => {
  it('carries a catalogue code, optional detail and extras', () => {
    const error = new AppError('insufficient_stock', 'Not enough stock', { productId: 'p1' });
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('insufficient_stock');
    expect(error.message).toBe('Not enough stock');
    expect(error.extra).toEqual({ productId: 'p1' });
  });

  it('falls back to the catalogue title as its message', () => {
    expect(new AppError('order_not_found').message).toBe('Order not found');
  });
});

describe('toProblem', () => {
  it('maps an AppError to its catalogue status and code', () => {
    const { status, body } = toProblem(new AppError('order_not_found'), 'r1');
    expect(status).toBe(404);
    expect(body).toMatchObject({
      type: 'about:blank',
      title: 'Order not found',
      status: 404,
      code: 'order_not_found',
      requestId: 'r1',
    });
  });

  it('maps an unknown error to 500 internal_error without detail or message', () => {
    const { status, body } = toProblem(new Error('password=hunter2'), 'r1');
    expect(status).toBe(500);
    expect(body.code).toBe('internal_error');
    expect(body).not.toHaveProperty('detail');
    expect(JSON.stringify(body)).not.toContain('hunter2');
  });

  it('maps a thrown non-error to 500 internal_error', () => {
    expect(toProblem('boom', 'r1').status).toBe(500);
    expect(toProblem(undefined, 'r1').body.code).toBe('internal_error');
  });

  it('includes detail for client errors', () => {
    const { body } = toProblem(
      new AppError('payment_not_allowed', 'The order is already paid'),
      'r1',
    );
    expect(body.detail).toBe('The order is already paid');
  });

  it('never includes detail for 500 or 503, even when one was given', () => {
    expect(toProblem(new AppError('internal_error', 'secret'), 'r1').body).not.toHaveProperty(
      'detail',
    );
    expect(toProblem(new AppError('service_unavailable', 'secret'), 'r1').body).not.toHaveProperty(
      'detail',
    );
  });

  it('adds the extras but never lets them replace the reserved fields', () => {
    const { body } = toProblem(
      new AppError('insufficient_stock', undefined, {
        productId: 'p1',
        requested: 3,
        available: 1,
        status: 200,
        code: 'x',
        requestId: 'forged',
        type: 'urn:forged',
        title: 'Forged',
      }),
      'r1',
    );
    expect(body).toMatchObject({ productId: 'p1', requested: 3, available: 1 });
    expect(body).toMatchObject({
      status: 409,
      code: 'insufficient_stock',
      requestId: 'r1',
      type: 'about:blank',
      title: 'Insufficient stock',
    });
  });

  it('maps a Fastify client error to 400 validation_error without echoing its message', () => {
    const parseError = Object.assign(new Error('Unexpected token x in JSON: nobody@example.com'), {
      statusCode: 400,
      code: 'FST_ERR_CTP_INVALID_JSON_BODY',
    });
    const { status, body } = toProblem(parseError, 'r1');
    expect(status).toBe(400);
    expect(body.code).toBe('validation_error');
    expect(JSON.stringify(body)).not.toContain('nobody@example.com');
  });

  it('maps other Fastify 4xx errors (media type, body size) to 400 validation_error', () => {
    for (const statusCode of [413, 415]) {
      const { status, body } = toProblem(Object.assign(new Error('x'), { statusCode }), 'r1');
      expect(status).toBe(400);
      expect(body.code).toBe('validation_error');
    }
  });

  it('treats a Fastify 5xx error as internal_error', () => {
    const { status, body } = toProblem(Object.assign(new Error('x'), { statusCode: 502 }), 'r1');
    expect(status).toBe(500);
    expect(body.code).toBe('internal_error');
  });
});

// A database error is told apart by its SQLSTATE, the `code` the `pg` driver puts on it (design
// section 6). A deadlock or a serialisation failure rolled the transaction back, and the same request
// can succeed on a retry, so it is the retryable 503; any other database error is a bug or an outage
// and stays a 500.
describe('toProblem: database errors', () => {
  const databaseError = (code: string, message = 'driver text with "secret" in it') =>
    Object.assign(new Error(message), { code, severity: 'ERROR' });

  it.each([
    ['a deadlock', '40P01'],
    ['a serialisation failure', '40001'],
  ])('maps %s (%s) to 503 service_unavailable', (_label, code) => {
    const { status, body } = toProblem(databaseError(code), 'r1');
    expect(status).toBe(503);
    expect(body).toMatchObject({ code: 'service_unavailable', status: 503, requestId: 'r1' });
    expect(body).not.toHaveProperty('detail');
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it.each(['23505', '23503', '23514', '57P01', '08006', '42P01'])(
    'keeps SQLSTATE %s a 500 internal_error with no detail',
    (code) => {
      const { status, body } = toProblem(databaseError(code), 'r1');
      expect(status).toBe(500);
      expect(body.code).toBe('internal_error');
      expect(body).not.toHaveProperty('detail');
      expect(JSON.stringify(body)).not.toContain('secret');
    },
  );

  it('does not mistake another library code for a SQLSTATE', () => {
    expect(toProblem(databaseError('ECONNRESET'), 'r1').status).toBe(500);
    expect(toProblem(databaseError('40P011'), 'r1').status).toBe(500);
    expect(toProblem(databaseError('x40001'), 'r1').status).toBe(500);
  });

  it('does not treat a non-string code as a SQLSTATE', () => {
    expect(toProblem(Object.assign(new Error('x'), { code: 40001 }), 'r1').status).toBe(500);
  });
});

describe('issueMessage', () => {
  it('replaces the message of an unknown member, which quotes the key that was sent', () => {
    expect(
      issueMessage({ keyword: 'unrecognized_keys', message: 'Unrecognized key: "zz<b>top"' }),
    ).toBe('Unrecognized member');
  });

  it('keeps the message of every other issue, and has a fallback for a missing one', () => {
    expect(
      issueMessage({ keyword: 'invalid_type', message: 'Invalid input: expected string' }),
    ).toBe('Invalid input: expected string');
    expect(issueMessage({ keyword: 'custom' })).toBe('Invalid value');
  });
});
