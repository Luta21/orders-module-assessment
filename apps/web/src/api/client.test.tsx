import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { mockApi, problem } from '../test/render.tsx';
import { ApiError, apiGet, apiPost, isClientError, requestTimeoutMs } from './client.ts';

// The API client (11.1): every failure is an ApiError with a status, a code and a request id, and
// its message never holds a request value.

const Thing = z.object({ id: z.string(), count: z.number() });

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('the request succeeded');
}

afterEach(() => {
  vi.useRealTimers();
});

describe('a successful answer', () => {
  it('is parsed with the schema and sent with no body, content type or key on a GET', async () => {
    const api = mockApi({ 'GET /api/things/1': () => ({ body: { id: 'a', count: 2 } }) });
    await expect(apiGet('/api/things/1', Thing)).resolves.toEqual({ id: 'a', count: 2 });
    const call = api.calls[0];
    expect(call?.method).toBe('GET');
    expect(call?.body).toBeUndefined();
    expect(call?.headers.get('content-type')).toBeNull();
    expect(call?.headers.get('idempotency-key')).toBeNull();
  });

  it('sends a POST body as JSON, and an Idempotency-Key only when one is given', async () => {
    const api = mockApi({
      'POST /api/things': () => ({ status: 201, body: { id: 'b', count: 1 } }),
    });
    await apiPost('/api/things', { name: 'x' }, Thing);
    await apiPost('/api/things', { name: 'y' }, Thing, { idempotencyKey: 'key-1' });
    expect(api.calls[0]?.body).toEqual({ name: 'x' });
    expect(api.calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(api.calls[0]?.headers.get('idempotency-key')).toBeNull();
    expect(api.calls[1]?.headers.get('idempotency-key')).toBe('key-1');
  });

  it('sends a POST with no body when the body is undefined', async () => {
    const api = mockApi({ 'POST /api/things/1/go': () => ({ body: { id: 'c', count: 0 } }) });
    await apiPost('/api/things/1/go', undefined, Thing);
    expect(api.calls[0]?.body).toBeUndefined();
    expect(api.calls[0]?.headers.get('content-type')).toBeNull();
  });

  it('is an unknown error when the answer does not match the schema', async () => {
    mockApi({ 'GET /api/things/1': () => ({ body: { id: 'a', count: 'two' } }) });
    const error = await failure(apiGet('/api/things/1', Thing));
    expect(error).toMatchObject({ status: 200, code: 'unknown', problem: null });
  });
});

describe('a problem+json answer', () => {
  it('keeps the status, the code, the parsed problem and the request id', async () => {
    mockApi({
      'GET /api/things/1': () =>
        problem('insufficient_stock', 409, {
          requestId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
          productId: 'prod_sofa',
          requested: 3,
          available: 1,
        }),
    });
    const error = await failure(apiGet('/api/things/1', Thing));
    expect(error.status).toBe(409);
    expect(error.code).toBe('insufficient_stock');
    expect(error.requestId).toBe('aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa');
    expect(error.problem).toMatchObject({ code: 'insufficient_stock', productId: 'prod_sofa' });
  });

  it('keeps a catalogue code when the body is not exactly one of our problems', async () => {
    mockApi({
      'GET /api/things/1': () => ({
        status: 404,
        body: { code: 'order_not_found' },
        headers: { 'x-request-id': 'req-from-header' },
      }),
    });
    const error = await failure(apiGet('/api/things/1', Thing));
    expect(error).toMatchObject({
      status: 404,
      code: 'order_not_found',
      problem: null,
      requestId: 'req-from-header',
    });
  });

  it('is a 5xx ApiError too, so the caller can decide to retry', async () => {
    mockApi({ 'POST /api/orders': () => problem('service_unavailable', 503) });
    const error = await failure(apiPost('/api/orders', {}, Thing));
    expect(error).toMatchObject({ status: 503, code: 'service_unavailable' });
  });

  it('never puts a request value in the message', async () => {
    mockApi({ 'POST /api/customers/lookup': () => problem('customer_not_found', 404) });
    const error = await failure(
      apiPost('/api/customers/lookup', { email: 'probe.zz9@example.com' }, Thing, {
        idempotencyKey: 'key-zz9',
      }),
    );
    expect(error.message).toBe('Customer not found');
    for (const value of ['probe.zz9', 'example.com', 'key-zz9', '/api/customers/lookup']) {
      expect(error.message).not.toContain(value);
    }
  });
});

describe('a failure with no problem body', () => {
  it('maps a non-JSON 502 to an unknown error and keeps the request id header', async () => {
    mockApi({
      'GET /api/things/1': () => ({
        status: 502,
        body: '<html>Bad gateway</html>',
        headers: { 'content-type': 'text/html', 'x-request-id': 'edge-123' },
      }),
    });
    const error = await failure(apiGet('/api/things/1', Thing));
    expect(error).toMatchObject({
      status: 502,
      code: 'unknown',
      problem: null,
      requestId: 'edge-123',
    });
    expect(error.message).toBe('Unexpected response');
  });

  it('maps a JSON body of another shape to an unknown error', async () => {
    mockApi({ 'GET /api/things/1': () => ({ status: 500, body: { error: 'boom' } }) });
    const error = await failure(apiGet('/api/things/1', Thing));
    expect(error).toMatchObject({ status: 500, code: 'unknown' });
  });

  it('maps a rejected fetch to status 0 and code network', async () => {
    mockApi({
      'GET /api/things/1': () => {
        throw new TypeError('Failed to fetch');
      },
    });
    const error = await failure(apiGet('/api/things/1', Thing));
    expect(error).toMatchObject({ status: 0, code: 'network', problem: null, requestId: null });
    expect(error.message).toBe('Network error');
  });

  it('aborts after requestTimeoutMs and reports a network error', async () => {
    vi.useFakeTimers();
    const api = mockApi({ 'GET /api/things/1': () => new Promise<never>(() => {}) });
    let settled = false;
    const outcome = failure(apiGet('/api/things/1', Thing)).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(requestTimeoutMs - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(error).toMatchObject({ status: 0, code: 'network' });
    expect(api.calls).toHaveLength(1);
    expect(requestTimeoutMs).toBe(10000);
  });

  it('does not abort a request that finished before the timeout', async () => {
    vi.useFakeTimers();
    mockApi({ 'GET /api/things/1': () => ({ body: { id: 'a', count: 1 } }) });
    await expect(apiGet('/api/things/1', Thing)).resolves.toEqual({ id: 'a', count: 1 });
    // The timer was cleared with the request: nothing is left to fire.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is a network error when the caller aborts', async () => {
    mockApi({ 'GET /api/things/1': () => new Promise<never>(() => {}) });
    const controller = new AbortController();
    const outcome = failure(apiGet('/api/things/1', Thing, controller.signal));
    controller.abort();
    await expect(outcome).resolves.toMatchObject({ status: 0, code: 'network' });
  });
});

describe('isClientError', () => {
  it('is true only for an ApiError with a 4xx status', () => {
    expect(isClientError(new ApiError({ status: 404, code: 'order_not_found' }))).toBe(true);
    expect(isClientError(new ApiError({ status: 422, code: 'coupon_invalid' }))).toBe(true);
    expect(isClientError(new ApiError({ status: 503, code: 'service_unavailable' }))).toBe(false);
    expect(isClientError(new ApiError({ status: 0, code: 'network' }))).toBe(false);
    expect(isClientError(new Error('x'))).toBe(false);
  });
});
