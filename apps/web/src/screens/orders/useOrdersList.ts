import { OrderListResponse, type OrderListItemDto } from '@orders/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { apiGet } from '../../api/client.ts';
import { queryKeys } from '../../query.ts';

export type OrdersFilters = {
  /** Only this customer's orders; `null` lists everyone's. */
  customerId: string | null;
  paymentStatus: string;
  orderStatus: string;
};

function pathFor(filters: OrdersFilters, cursor: string | null): string {
  const params = new URLSearchParams();
  if (filters.customerId) params.set('customerId', filters.customerId);
  if (filters.paymentStatus) params.set('paymentStatus', filters.paymentStatus);
  if (filters.orderStatus) params.set('orderStatus', filters.orderStatus);
  if (cursor) params.set('cursor', cursor);
  const query = params.toString();
  return query ? `/api/orders?${query}` : '/api/orders';
}

/**
 * The orders list, newest first, one keyset page at a time. The filters are part of the query key,
 * so a change of filter is a different query that starts at the first page with no cursor. The
 * result is dropped as soon as nobody looks at it (`gcTime: 0`), so going back to an earlier filter
 * starts again at the first page too.
 */
export function useOrdersList(filters: OrdersFilters) {
  const query = useInfiniteQuery({
    queryKey: queryKeys.orders(filters.customerId, {
      paymentStatus: filters.paymentStatus || undefined,
      orderStatus: filters.orderStatus || undefined,
    }),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      apiGet(pathFor(filters, pageParam), OrderListResponse, signal),
    getNextPageParam: (last) => last.nextCursor,
    gcTime: 0,
  });

  // Pages are appended in order; an order that two pages both hold is shown once.
  const orders = useMemo(() => {
    const seen = new Set<string>();
    const all: OrderListItemDto[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const order of page.items) {
        if (seen.has(order.id)) continue;
        seen.add(order.id);
        all.push(order);
      }
    }
    return all;
  }, [query.data]);

  return { ...query, orders };
}
