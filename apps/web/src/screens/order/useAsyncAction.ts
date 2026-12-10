import { useCallback, useRef, useState } from 'react';

/**
 * Runs an async action at most once at a time. A second call while the first is still running does
 * nothing, so a double click sends one request. The lock is a ref (set in the same tick as the first
 * call), because a `pending` state would only reach the second click after a re-render.
 * A failure is kept in `error`, never thrown to the caller.
 */
export function useAsyncAction<A extends unknown[], T>(action: (...args: A) => Promise<T>) {
  const latest = useRef(action);
  latest.current = action;
  const locked = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const run = useCallback(async (...args: A): Promise<{ ok: true; value: T } | { ok: false }> => {
    if (locked.current) return { ok: false };
    locked.current = true;
    setPending(true);
    setError(null);
    try {
      return { ok: true, value: await latest.current(...args) };
    } catch (caught) {
      setError(caught);
      return { ok: false };
    } finally {
      locked.current = false;
      setPending(false);
    }
  }, []);

  const reset = useCallback(() => {
    setError(null);
  }, []);

  return { run, pending, error, reset };
}
