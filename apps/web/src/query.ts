import { QueryClient } from '@tanstack/react-query';
import { isClientError } from './api/client.ts';

// Server state (design section 11). A 4xx answer is final, so it is not retried; anything else
// (a 5xx, a network failure) is retried once. Nothing refetches on window focus: the Order screen
// polls on its own schedule and every other screen refetches when it is opened.

export function createQueryClient(options: { retryDelayMs?: number } = {}): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (failureCount, error) => !isClientError(error) && failureCount < 1,
        ...(options.retryDelayMs === undefined ? {} : { retryDelay: options.retryDelayMs }),
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
}

/** One function per query, so a key is built in one place and invalidated by its prefix. */
export const queryKeys = {
  catalogue: (customerId: string) => ['catalogue', customerId] as const,
  quote: (hash: string) => ['quote', hash] as const,
  order: (id: string) => ['order', id] as const,
  orders: (customerId: string | null, filters: Record<string, string | undefined> = {}) =>
    ['orders', customerId, filters] as const,
};
