import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client.ts';
import { alice, mockApi, problem } from '../test/render.tsx';
import {
  CART_KEY,
  CUSTOMER_KEY,
  CustomerProvider,
  IDEMPOTENCY_KEY,
  useCustomer,
} from './CustomerContext.tsx';

// 11.1: the customer is identified through the lookup, kept in localStorage, restored on the next
// visit, forgotten (with the cart and the idempotency key) on `clear()`, and a stored value that
// does not parse is ignored.

const LOOKUP_ALICE = {
  id: 'cus_alice',
  name: 'Alice Morgan',
  deliveryCountry: 'GB',
  orderCurrency: 'GBP',
};

function useIdentified() {
  return renderHook(() => useCustomer(), { wrapper: CustomerProvider });
}

describe('restoring', () => {
  it('starts with nobody when nothing is stored', () => {
    expect(useIdentified().result.current.customer).toBeNull();
  });

  it('restores a stored customer', () => {
    localStorage.setItem(CUSTOMER_KEY, JSON.stringify(alice));
    expect(useIdentified().result.current.customer).toEqual(alice);
  });

  it.each([
    ['text that is not JSON', 'not json {'],
    ['JSON that is not an object', '"alice"'],
    ['an object with a member missing', JSON.stringify({ id: 'cus_alice', name: 'Alice' })],
    ['an unknown currency', JSON.stringify({ ...alice, currency: 'USD' })],
    ['an empty id', JSON.stringify({ ...alice, id: '' })],
  ])('ignores %s', (_name, stored) => {
    localStorage.setItem(CUSTOMER_KEY, stored);
    expect(useIdentified().result.current.customer).toBeNull();
  });
});

describe('identify', () => {
  it('looks the address up, stores the customer and returns it', async () => {
    const api = mockApi({ 'POST /api/customers/lookup': () => ({ body: LOOKUP_ALICE }) });
    const { result } = useIdentified();

    let returned: unknown;
    await act(async () => {
      returned = await result.current.identify('  Alice@Example.com ');
    });

    expect(api.calls[0]?.body).toEqual({ email: 'alice@example.com' });
    expect(returned).toEqual(alice);
    expect(result.current.customer).toEqual(alice);
    expect(JSON.parse(localStorage.getItem(CUSTOMER_KEY) ?? 'null')).toEqual(alice);
  });

  it('rejects with the ApiError for an unknown address and stores nothing', async () => {
    mockApi({ 'POST /api/customers/lookup': () => problem('customer_not_found', 404) });
    const { result } = useIdentified();

    let error: unknown;
    await act(async () => {
      error = await result.current.identify('nobody@example.com').catch((e: unknown) => e);
    });

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: 'customer_not_found' });
    expect(result.current.customer).toBeNull();
    expect(localStorage.getItem(CUSTOMER_KEY)).toBeNull();
  });

  it('keeps the previous customer when the lookup fails', async () => {
    localStorage.setItem(CUSTOMER_KEY, JSON.stringify(alice));
    mockApi({ 'POST /api/customers/lookup': () => problem('service_unavailable', 503) });
    const { result } = useIdentified();

    await act(async () => {
      await result.current.identify('brian@example.com').catch(() => undefined);
    });

    expect(result.current.customer).toEqual(alice);
  });
});

describe('clear', () => {
  it('forgets the customer, the cart and the idempotency key', () => {
    localStorage.setItem(CUSTOMER_KEY, JSON.stringify(alice));
    localStorage.setItem(CART_KEY, '{"lines":[{"productId":"prod_sofa","quantity":1}]}');
    sessionStorage.setItem(IDEMPOTENCY_KEY, '{"fingerprint":"f","key":"k"}');
    localStorage.setItem('unrelated', 'kept');
    const { result } = useIdentified();

    act(() => {
      result.current.clear();
    });

    expect(result.current.customer).toBeNull();
    expect(localStorage.getItem(CUSTOMER_KEY)).toBeNull();
    expect(localStorage.getItem(CART_KEY)).toBeNull();
    expect(sessionStorage.getItem(IDEMPOTENCY_KEY)).toBeNull();
    expect(localStorage.getItem('unrelated')).toBe('kept');
  });

  it('uses the documented storage keys', () => {
    expect([CUSTOMER_KEY, CART_KEY, IDEMPOTENCY_KEY]).toEqual([
      'orders.customer',
      'orders.cart',
      'orders.idem',
    ]);
  });
});

describe('useCustomer', () => {
  it('throws outside a CustomerProvider', () => {
    expect(() => renderHook(() => useCustomer())).toThrow('CustomerProvider');
  });
});
