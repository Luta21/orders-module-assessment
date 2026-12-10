import { ERROR_CATALOGUE, type ErrorCode } from '@orders/shared';
import type { QueryClient } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, onTestFinished } from 'vitest';
import { AppProviders } from '../App.tsx';
import { CUSTOMER_KEY, type StoredCustomer } from '../customer/CustomerContext.tsx';
import { createQueryClient } from '../query.ts';
import { AppRoutes } from '../routes.tsx';

// Test support for every web test (design section 13, W1 to W4). `renderApp` renders the real
// router and providers; `mockApi` stands in for the server; `problem` builds an error answer.

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

/** The seeded customers the tests use. */
export const alice: StoredCustomer = {
  id: 'cus_alice',
  name: 'Alice Morgan',
  email: 'alice@example.com',
  currency: 'GBP',
  country: 'GB',
};
export const brian: StoredCustomer = {
  id: 'cus_brian',
  name: 'Brian Doyle',
  email: 'brian@example.com',
  currency: 'EUR',
  country: 'IE',
};

type RenderOptions = {
  /** Identified before the first render (written to `localStorage`); `null` or absent: nobody. */
  customer?: StoredCustomer | null;
  /** Pass `vi.advanceTimersByTime` when the test uses fake timers, so `user` can click. */
  advanceTimers?: (ms: number) => void | Promise<void>;
};

/**
 * Renders the real routes and providers inside a `MemoryRouter` at `route`, with a fresh query
 * client (no retry delay) and empty browser storage. Returns the Testing Library result plus `user`
 * (a `userEvent` instance) and the `queryClient`.
 */
export function renderApp(route: string, opts: RenderOptions = {}) {
  localStorage.clear();
  sessionStorage.clear();
  if (opts.customer) localStorage.setItem(CUSTOMER_KEY, JSON.stringify(opts.customer));
  const queryClient: QueryClient = createQueryClient({ retryDelayMs: 0 });
  const user: UserEvent = userEvent.setup(
    opts.advanceTimers ? { advanceTimers: opts.advanceTimers } : {},
  );
  const result = render(
    <AppProviders queryClient={queryClient}>
      <MemoryRouter initialEntries={[route]}>
        <AppRoutes />
      </MemoryRouter>
    </AppProviders>,
  );
  return { ...result, user, queryClient };
}

// ---- the fake server ---------------------------------------------------------------------------

export type MockRequest = { method: string; url: URL; body: unknown; headers: Headers };
export type MockReply = { status?: number; body?: unknown; headers?: Record<string, string> };
export type MockHandler = (request: MockRequest) => MockReply | Promise<MockReply>;
export type MockCall = MockRequest & { path: string };

function parseBody(raw: unknown): unknown {
  if (typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

/**
 * Replaces `globalThis.fetch`. A handler is found by `"METHOD /path"` (the query string is ignored)
 * or, if the key has one, by `"METHOD /path?query"` (tried first). A request nobody handles rejects
 * the fetch and fails the test, naming the method and path. The handler may return a promise that
 * never settles (a request that hangs); an aborted request rejects with an `AbortError`.
 * `restore()` is called for you when the test ends.
 */
export function mockApi(handlers: Record<string, MockHandler>) {
  const original = globalThis.fetch;
  const calls: MockCall[] = [];
  const unmatched: string[] = [];

  const mocked = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const call: MockCall = {
      method,
      url,
      path: url.pathname,
      body: parseBody(init?.body),
      headers: new Headers(init?.headers),
    };
    calls.push(call);

    const handler =
      handlers[`${method} ${url.pathname}${url.search}`] ?? handlers[`${method} ${url.pathname}`];
    if (!handler) {
      unmatched.push(`${method} ${url.pathname}`);
      throw new TypeError(`mockApi: no handler for ${method} ${url.pathname}`);
    }

    const reply = await abortable(Promise.resolve(handler(call)), init?.signal);
    const status = reply.status ?? 200;
    const body = reply.body;
    const isJson = body !== undefined && typeof body !== 'string';
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const headers = new Headers({
      ...(isJson ? { 'content-type': 'application/json' } : {}),
      ...reply.headers,
    });
    return new Response(status === 204 || status === 304 ? null : text, { status, headers });
  };

  globalThis.fetch = mocked;
  const restore = () => {
    globalThis.fetch = original;
  };
  try {
    onTestFinished(() => {
      restore();
      if (unmatched.length > 0) {
        throw new Error(`mockApi: unmatched requests: ${unmatched.join(', ')}`);
      }
    });
  } catch {
    // Called outside a test (a setup file): the caller restores.
  }
  return { calls, unmatched, restore };
}

const DEFAULT_REQUEST_ID = '11111111-1111-4111-8111-111111111111';

/**
 * An error answer for `mockApi`: a problem+json body with the catalogue title, `status` (the
 * catalogue's when omitted), the code and a request id, plus the members in `extra` (for example
 * `{ reason: 'expired' }` or `{ quote }`), which also may replace the request id.
 */
export function problem(
  code: ErrorCode,
  status: number = ERROR_CATALOGUE[code].status,
  extra: Record<string, unknown> = {},
): MockReply {
  const requestId = typeof extra.requestId === 'string' ? extra.requestId : DEFAULT_REQUEST_ID;
  return {
    status,
    body: {
      type: 'about:blank',
      title: ERROR_CATALOGUE[code].title,
      status,
      code,
      requestId,
      ...extra,
    },
    headers: {
      'content-type': 'application/problem+json; charset=utf-8',
      'x-request-id': requestId,
    },
  };
}
