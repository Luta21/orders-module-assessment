import { hasZodFastifySchemaValidationErrors } from '@fastify/type-provider-zod';
import { ERROR_CATALOGUE, type ErrorCode } from '@orders/shared';

// An error the API means to send to the client: a stable catalogue code, an optional
// human-readable detail and optional extra members for the problem body (for example
// the product that is short of stock). Never put request values in `detail`.
export class AppError extends Error {
  code: ErrorCode;
  detail?: string;
  extra?: Record<string, unknown>;

  constructor(code: ErrorCode, detail?: string, extra?: Record<string, unknown>) {
    super(detail ?? ERROR_CATALOGUE[code].title);
    this.name = 'AppError';
    this.code = code;
    this.detail = detail;
    this.extra = extra;
  }
}

type Classified = { code: ErrorCode; detail?: string; extra?: Record<string, unknown> };

function clientStatusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null || !('statusCode' in err)) return undefined;
  return typeof err.statusCode === 'number' ? err.statusCode : undefined;
}

// The SQLSTATE the `pg` driver puts in the `code` of a database error. Other libraries use `code`
// too (Fastify's `FST_ERR_*`, Node's `ECONNRESET`), so only the exact five-character states below
// are read as one.
const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set([
  '40P01', // deadlock detected
  '40001', // serialization failure
]);

function isRetryableDatabaseError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) return false;
  return typeof err.code === 'string' && RETRYABLE_SQLSTATES.has(err.code);
}

// The text of one validation issue as it may be sent. Zod's own message for an unknown member quotes
// the key the client sent, and a problem never echoes a request value, so that one message is
// replaced by a fixed one. The others quote the schema (the expected type, the allowed options).
export function issueMessage(issue: { keyword: string; message?: string }): string {
  if (issue.keyword === 'unrecognized_keys') return 'Unrecognized member';
  return issue.message ?? 'Invalid value';
}

// Order of the mapping: our own errors; a deadlock or serialization failure (the database rolled the
// transaction back, so the same request can succeed on a retry: 503); a Zod validation failure; any
// other Fastify client error (malformed JSON, unsupported media type, body too large); everything
// else is 500. No text of a non-AppError ever reaches the client: parser errors can quote the body,
// and a database error can quote a row.
function classify(err: unknown): Classified {
  if (err instanceof AppError) return { code: err.code, detail: err.detail, extra: err.extra };

  if (isRetryableDatabaseError(err)) return { code: 'service_unavailable' };

  if (hasZodFastifySchemaValidationErrors(err)) {
    const errors = err.validation.map((issue) => ({
      path: issue.instancePath.split('/').filter(Boolean).join('.'),
      message: issueMessage(issue),
    }));
    return { code: 'validation_error', extra: { errors } };
  }

  const status = clientStatusOf(err);
  if (status !== undefined && status >= 400 && status < 500) return { code: 'validation_error' };

  return { code: 'internal_error' };
}

// RFC 9457 problem body with the catalogue's stable `code`. Extras are added first so they
// can never replace the reserved members, and a 5xx answer never carries a detail.
export function toProblem(
  err: unknown,
  requestId: string,
): { status: number; body: Record<string, unknown> } {
  const { code, detail, extra } = classify(err);
  const { status, title } = ERROR_CATALOGUE[code];

  const body: Record<string, unknown> = { ...extra };
  delete body.detail;
  Object.assign(body, { type: 'about:blank', title, status, code, requestId });
  if (detail !== undefined && status < 500) body.detail = detail;
  return { status, body };
}
