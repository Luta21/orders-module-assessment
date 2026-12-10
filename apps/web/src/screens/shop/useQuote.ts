import { QuoteResponse, type QuoteRequest } from '@orders/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { apiPost } from '../../api/client.ts';
import { queryKeys } from '../../query.ts';

/** How long the cart must stay still before it is priced (design section 11: debounced). */
export const QUOTE_DEBOUNCE_MS = 300;

export type QuoteState =
  /** Nothing to price: the cart is empty. */
  | { status: 'idle' }
  /** The cart changed and the answer for it has not arrived. Never shows an older total. */
  | { status: 'pending' }
  | { status: 'error'; error: unknown }
  /** The server's quote for exactly the cart on screen. */
  | { status: 'ready'; quote: QuoteResponse };

type Settled = { hash: string | null; request: QuoteRequest | null };

/**
 * The server's quote for a cart (`POST /orders/quote`), debounced. The query is keyed by the request
 * itself, so a newer cart is a different query: the latest wins, an older answer is never read, and
 * its request is aborted. A quote counts as `ready` only when it is for the cart that is on screen
 * now, so "Place order" can never send a total the customer did not see.
 */
export function useQuote(request: QuoteRequest | null) {
  const queryClient = useQueryClient();
  const hash = request === null ? null : JSON.stringify(request);

  // `settled` is the cart the quote is being asked for; it follows `request` after the debounce
  // (an emptied cart follows at once).
  const [settled, setSettled] = useState<Settled>({ hash, request });
  useEffect(() => {
    if (hash === null) {
      setSettled({ hash: null, request: null });
      return;
    }
    const timer = setTimeout(() => {
      setSettled({ hash, request });
    }, QUOTE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
    // `request` is a function of `hash`, so the hash alone says when the cart changed.
  }, [hash]);

  const query = useQuery({
    queryKey: queryKeys.quote(settled.hash ?? ''),
    queryFn: ({ signal }) => {
      if (settled.request === null) throw new Error('no cart to price');
      return apiPost('/api/orders/quote', settled.request, QuoteResponse, { signal });
    },
    enabled: settled.request !== null,
    // A 4xx would fail the same way again, and the page offers its own retry for the rest. The
    // answer is not kept once nothing shows it: a quote is only as good as the stock it saw.
    retry: false,
    gcTime: 0,
  });

  const current = hash !== null && hash === settled.hash;
  let state: QuoteState;
  if (hash === null) state = { status: 'idle' };
  else if (!current || query.isFetching) state = { status: 'pending' };
  else if (query.isError) state = { status: 'error', error: query.error };
  else if (query.data !== undefined) state = { status: 'ready', quote: query.data };
  else state = { status: 'pending' };

  const refetch = query.refetch;
  /** Asks the server again for the same cart (after an error, or a refused order). */
  const refresh = useCallback(() => {
    void refetch();
  }, [refetch]);

  const settledHash = settled.hash;
  /** Replaces the answer with a fresher one the server already sent for this cart (`price_changed`). */
  const adopt = useCallback(
    (quote: QuoteResponse) => {
      if (settledHash !== null) queryClient.setQueryData(queryKeys.quote(settledHash), quote);
    },
    [queryClient, settledHash],
  );

  return { state, refresh, adopt };
}
