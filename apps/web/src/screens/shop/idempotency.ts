import { isClientError } from '../../api/client.ts';
import { IDEMPOTENCY_KEY } from '../../customer/CustomerContext.tsx';

// The idempotency key rule of design section 11. One key per order intent, kept in `sessionStorage`
// as `{ fingerprint, key }`:
//   - a new fingerprint (a different cart) mints a new key;
//   - the same fingerprint reuses the stored key, which is only left there after an answer the
//     client could not read: a network error, a timeout or a 5xx (the order may exist, and the same
//     key makes the retry replay it instead of creating a second one);
//   - a definite answer (a 2xx, or a 4xx, which the same request would get again) removes the key.

type StoredKey = { fingerprint: string; key: string };

function read(): StoredKey | null {
  try {
    const raw = sessionStorage.getItem(IDEMPOTENCY_KEY);
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const { fingerprint, key } = value as { fingerprint?: unknown; key?: unknown };
    return typeof fingerprint === 'string' && typeof key === 'string' && key !== ''
      ? { fingerprint, key }
      : null;
  } catch {
    return null;
  }
}

/** The key to send for this cart: the stored one for the same fingerprint, else a new one, stored first. */
export function acquireKey(fingerprint: string): string {
  const stored = read();
  if (stored !== null && stored.fingerprint === fingerprint) return stored.key;
  const key = crypto.randomUUID();
  try {
    sessionStorage.setItem(IDEMPOTENCY_KEY, JSON.stringify({ fingerprint, key }));
  } catch {
    // Storage blocked: the key lives for this request only, so a retry mints another.
  }
  return key;
}

/** Forgets the stored key: the next request for any cart mints a new one. */
export function releaseKey(): void {
  try {
    sessionStorage.removeItem(IDEMPOTENCY_KEY);
  } catch {
    // Nothing to remove if storage is not available.
  }
}

/**
 * True when a failed request must keep its key. Only a 4xx is a definite refusal. A network error,
 * a timeout, a 5xx, and a 2xx whose body could not be read all leave the outcome unknown, so the
 * retry has to carry the same key.
 */
export function keepsKeyAfter(error: unknown): boolean {
  return !isClientError(error);
}
