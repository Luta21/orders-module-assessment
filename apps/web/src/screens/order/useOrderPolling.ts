import { OrderDetailDto } from '@orders/shared';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet } from '../../api/client.ts';
import { queryKeys } from '../../query.ts';
import { decidePoll, pollMode, remainingMs, serverOffsetMs } from './polling.ts';

export type PollStop = 'capped' | 'gave_up' | null;

/**
 * The order, kept fresh by the schedule of `polling.ts`. One timer is armed after every answer (or
 * failure) and looks again when the policy says; it never runs while the page is unmounted. The
 * countdown ticks once a second while the order is pending, and the clock it is read against is the
 * browser's, moved by the server's offset taken at the last fetch.
 */
export function useOrderPolling(id: string) {
  const query = useQuery({
    queryKey: queryKeys.order(id),
    queryFn: ({ signal }) =>
      apiGet(`/api/orders/${encodeURIComponent(id)}`, OrderDetailDto, signal),
  });
  const { data: order, dataUpdatedAt, errorUpdatedAt, refetch } = query;

  const fastSince = useRef<number | null>(null);
  const refreshedAt = useRef<number | null>(null);
  const [stopped, setStopped] = useState<PollStop>(null);
  const [now, setNow] = useState(() => Date.now());

  const offsetMs = order ? serverOffsetMs(order.serverNow, dataUpdatedAt) : 0;
  const pending = order?.paymentStatus === 'pending';

  // The countdown: one tick a second while the order is pending, refreshed with every answer.
  useEffect(() => {
    setNow(Date.now());
    if (!pending) return;
    const ticker = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      clearInterval(ticker);
    };
  }, [pending, dataUpdatedAt]);

  // The schedule: after each answer or failure, decide when to look again.
  useEffect(() => {
    if (!order) return;
    const nowMs = Date.now();
    if (pollMode(order) === 'fast') fastSince.current ??= nowMs;
    else fastSince.current = null;

    const decision = decidePoll({
      order,
      nowMs,
      anchorMs: Math.max(dataUpdatedAt, errorUpdatedAt),
      offsetMs: serverOffsetMs(order.serverNow, dataUpdatedAt),
      fastSinceMs: fastSince.current,
      refreshedAtMs: refreshedAt.current,
    });
    setStopped(decision.kind === 'capped' || decision.kind === 'gave_up' ? decision.kind : null);
    if (decision.kind !== 'wait') return;

    const timer = setTimeout(() => {
      setNow(Date.now());
      void refetch();
    }, decision.delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [order, dataUpdatedAt, errorUpdatedAt, refetch]);

  /** The customer asked for a fresh look: restart the cap and the 90 s window, and fetch now. */
  const refresh = useCallback(() => {
    refreshedAt.current = Date.now();
    fastSince.current = null;
    setStopped(null);
    void refetch();
  }, [refetch]);

  return {
    order,
    error: query.error,
    isLoading: query.isPending,
    isFetching: query.isFetching,
    stopped,
    refresh,
    nowMs: now,
    /** Milliseconds until `expiresAt` by the server's clock; null before the first answer. */
    remainingMs: order ? remainingMs(order, now, offsetMs) : null,
  };
}
