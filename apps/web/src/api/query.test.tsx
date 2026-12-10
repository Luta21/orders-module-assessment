import { QueryObserver, type QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { createQueryClient, queryKeys } from '../query.ts';
import { ApiError } from './client.ts';

// 11.1: a 4xx answer is final and never retried; a 5xx or a network failure is retried once.

async function attempts(client: QueryClient, error: unknown): Promise<number> {
  let calls = 0;
  const observer = new QueryObserver(client, {
    queryKey: ['probe', String(error)],
    queryFn: () => {
      calls += 1;
      return Promise.reject(error instanceof Error ? error : new Error('failed'));
    },
  });
  await new Promise<void>((resolve) => {
    const stop = observer.subscribe((result) => {
      if (result.status === 'error') {
        stop();
        resolve();
      }
    });
  });
  return calls;
}

describe('createQueryClient', () => {
  it.each([
    ['a 404', new ApiError({ status: 404, code: 'order_not_found' }), 1],
    ['a 422', new ApiError({ status: 422, code: 'coupon_invalid' }), 1],
    ['a 400', new ApiError({ status: 400, code: 'validation_error' }), 1],
    ['a 503', new ApiError({ status: 503, code: 'service_unavailable' }), 2],
    ['a 500', new ApiError({ status: 500, code: 'internal_error' }), 2],
    ['a network failure', new ApiError({ status: 0, code: 'network' }), 2],
    ['an error that is not an ApiError', new Error('boom'), 2],
  ])('runs the query %s %i time(s) in all', async (_name, error, expected) => {
    const client = createQueryClient({ retryDelayMs: 0 });
    await expect(attempts(client, error)).resolves.toBe(expected);
  });

  it('does not refetch on window focus and does not retry a mutation', () => {
    const options = createQueryClient().getDefaultOptions();
    expect(options.queries?.refetchOnWindowFocus).toBe(false);
    expect(options.mutations?.retry).toBe(false);
  });
});

describe('queryKeys', () => {
  it('builds arrays from the customer, the hash, the id and the filters', () => {
    expect(queryKeys.catalogue('cus_alice')).toEqual(['catalogue', 'cus_alice']);
    expect(queryKeys.quote('abc')).toEqual(['quote', 'abc']);
    expect(queryKeys.order('o-1')).toEqual(['order', 'o-1']);
    expect(queryKeys.orders(null, { paymentStatus: 'paid' })).toEqual([
      'orders',
      null,
      { paymentStatus: 'paid' },
    ]);
    expect(queryKeys.orders('cus_alice')).toEqual(['orders', 'cus_alice', {}]);
  });

  it('gives a different key for a different customer', () => {
    expect(queryKeys.catalogue('cus_alice')).not.toEqual(queryKeys.catalogue('cus_brian'));
  });
});
