import { ERROR_CATALOGUE, ERROR_CODES, ProblemJson, type ErrorCode } from '@orders/shared';
import type { z } from 'zod';

// The one place the browser talks to the API (design sections 9 and 11). Every failure is an
// `ApiError`: a problem+json answer carries its catalogue `code`; a network failure or a timeout is
// status 0 and code `network`; anything that is not problem+json, or an answer that does not match
// the shared schema, is code `unknown`. `message` is always a fixed sentence: it never holds a
// request value, a path or text from the server, so it can be shown or logged as it is.

/** A request is aborted after this long: status 0, code `network`. */
export const requestTimeoutMs = 10000;

export type ApiErrorCode = ErrorCode | 'network' | 'unknown';

const FIXED_MESSAGE: Record<'network' | 'unknown', string> = {
  network: 'Network error',
  unknown: 'Unexpected response',
};

function messageFor(code: ApiErrorCode): string {
  if (code === 'network' || code === 'unknown') return FIXED_MESSAGE[code];
  return ERROR_CATALOGUE[code].title;
}

export class ApiError extends Error {
  /** The HTTP status, or 0 when no answer arrived (a network failure or the timeout). */
  status: number;
  /** A catalogue code, `network` or `unknown`. */
  code: string;
  /** The parsed problem body when the server sent one that matches the shared schema. */
  problem: ProblemJson | null;
  /** The server's request id (the problem's `requestId`, else the `x-request-id` header). */
  requestId: string | null;

  constructor(init: {
    status: number;
    code: ApiErrorCode;
    problem?: ProblemJson | null;
    requestId?: string | null;
  }) {
    super(messageFor(init.code));
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.problem = init.problem ?? null;
    this.requestId = init.requestId ?? null;
  }
}

/** True for an error the server answered with a 4xx: the same request would fail the same way. */
export function isClientError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

type RequestOptions = { idempotencyKey?: string; signal?: AbortSignal };

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

function problemError(status: number, json: unknown, headerRequestId: string | null): ApiError {
  const parsed = ProblemJson.safeParse(json);
  if (parsed.success) {
    return new ApiError({
      status,
      code: parsed.data.code,
      problem: parsed.data,
      requestId: parsed.data.requestId || headerRequestId,
    });
  }
  // A body that is not exactly one of our problems, but names a catalogue code: keep the code.
  const code = typeof json === 'object' && json !== null ? (json as { code?: unknown }).code : null;
  if (isErrorCode(code)) {
    return new ApiError({ status, code, requestId: headerRequestId });
  }
  return new ApiError({ status, code: 'unknown', requestId: headerRequestId });
}

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  schema: z.ZodType<T>,
  options: RequestOptions,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, requestTimeoutMs);
  const { signal } = options;
  const onCallerAbort = () => {
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const headers: Record<string, string> = { accept: 'application/json, application/problem+json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (options.idempotencyKey !== undefined) headers['idempotency-key'] = options.idempotencyKey;

  let status: number;
  let requestId: string | null;
  let text: string;
  try {
    const response = await globalThis.fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    status = response.status;
    requestId = response.headers.get('x-request-id');
    text = await response.text();
  } catch {
    // fetch rejects for a network failure and for an abort (the timeout or the caller).
    throw new ApiError({ status: 0, code: 'network' });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }

  let json: unknown = null;
  try {
    json = text === '' ? null : (JSON.parse(text) as unknown);
  } catch {
    json = null;
  }

  if (status < 200 || status >= 300) throw problemError(status, json, requestId);

  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ApiError({ status, code: 'unknown', requestId });
  return parsed.data;
}

/** GET `path` (it starts with `/api/`) and parse the answer with `schema`. */
export function apiGet<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  return request('GET', path, undefined, schema, { signal });
}

/**
 * POST `body` (JSON, or no body when `undefined`) to `path` and parse the answer with `schema`. The
 * `Idempotency-Key` header is sent only when `idempotencyKey` is given.
 */
export function apiPost<T>(
  path: string,
  body: unknown,
  schema: z.ZodType<T>,
  opts: { idempotencyKey?: string; signal?: AbortSignal } = {},
): Promise<T> {
  return request('POST', path, body, schema, opts);
}
