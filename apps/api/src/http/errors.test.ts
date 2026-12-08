import { describe, expect, it } from 'vitest';
import { AppError, toProblem } from './errors.ts';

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
