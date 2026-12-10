import { CURRENCIES, CustomerDto, type Currency } from '@orders/shared';
import { createContext, use, useCallback, useMemo, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { apiPost } from '../api/client.ts';

// Identification, not authentication (design section 11): the lookup returns a customer id, which
// is kept in `localStorage` with the name and the address the customer typed. The address travels
// only in request bodies, never in a URL.

export type StoredCustomer = {
  id: string;
  name: string;
  email: string;
  currency: Currency;
  country: string;
};

/** The three keys of the browser storage this app owns. `clear()` removes all of them. */
export const CUSTOMER_KEY = 'orders.customer';
export const CART_KEY = 'orders.cart';
/** In `sessionStorage`: `{ fingerprint, key }` of the order request in flight (the Shop owns it). */
export const IDEMPOTENCY_KEY = 'orders.idem';

const StoredCustomerSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  email: z.string(),
  currency: z.enum(CURRENCIES),
  country: z.string(),
});

function readStored(): StoredCustomer | null {
  try {
    const raw = localStorage.getItem(CUSTOMER_KEY);
    if (raw === null) return null;
    const parsed = StoredCustomerSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    // A value that does not parse, or storage that is not available: not identified.
    return null;
  }
}

function writeStored(customer: StoredCustomer): void {
  try {
    localStorage.setItem(CUSTOMER_KEY, JSON.stringify(customer));
  } catch {
    // Storage full or blocked: the customer stays identified for this page only.
  }
}

function removeAll(): void {
  try {
    localStorage.removeItem(CUSTOMER_KEY);
    localStorage.removeItem(CART_KEY);
    sessionStorage.removeItem(IDEMPOTENCY_KEY);
  } catch {
    // Nothing to remove if storage is not available.
  }
}

type CustomerContextValue = {
  customer: StoredCustomer | null;
  /** Looks the address up; rejects with `ApiError` (404 `customer_not_found` for an unknown one). */
  identify: (email: string) => Promise<StoredCustomer>;
  /** Forgets the customer, the cart and the idempotency key. */
  clear: () => void;
};

const CustomerContext = createContext<CustomerContextValue | null>(null);

export function CustomerProvider({ children }: { children: ReactNode }) {
  const [customer, setCustomer] = useState<StoredCustomer | null>(readStored);

  const identify = useCallback(async (email: string): Promise<StoredCustomer> => {
    const typed = email.trim().toLowerCase();
    const found = await apiPost('/api/customers/lookup', { email: typed }, CustomerDto);
    const stored: StoredCustomer = {
      id: found.id,
      name: found.name,
      email: typed,
      currency: found.orderCurrency,
      country: found.deliveryCountry,
    };
    writeStored(stored);
    setCustomer(stored);
    return stored;
  }, []);

  const clear = useCallback(() => {
    removeAll();
    setCustomer(null);
  }, []);

  const value = useMemo(() => ({ customer, identify, clear }), [customer, identify, clear]);
  return <CustomerContext value={value}>{children}</CustomerContext>;
}

export function useCustomer(): CustomerContextValue {
  const value = use(CustomerContext);
  if (value === null) throw new Error('useCustomer needs a CustomerProvider above it');
  return value;
}
