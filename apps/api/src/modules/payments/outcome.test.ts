import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../config/index.ts';
import { AppError } from '../../http/errors.ts';
import { handleWebhook } from './outcome.ts';
import { signPayload } from './webhookSignature.ts';

// The envelope of the payment webhook (design section 8, "Payment", step 4): what is decided before
// the database is opened. The outcome itself (the writes of each decision) is tested against a real
// Postgres in test/integration/payment.test.ts and webhook.test.ts, and the pure decision in U5.
// Here the database and the producer are `undefined`: a request that reached either would throw a
// TypeError, which none of these tests expects.

const SECRET = 'outcome-unit-test-secret-0000000000';

const config = loadConfig({
  DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/db',
  PAYMENT_WEBHOOK_SECRET: SECRET,
});

function captureLog() {
  const lines: string[] = [];
  const log = pino(
    { level: 'info' },
    {
      write(line: string) {
        lines.push(line);
      },
    },
  );
  return {
    log,
    lines,
    entries: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

const deps = (log: ReturnType<typeof captureLog>['log']) => ({
  db: undefined as never,
  boss: undefined as never,
  config,
  log,
});

const nowUnix = () => Math.floor(Date.now() / 1000);

const validEvent = (over: Record<string, unknown> = {}) => ({
  id: `evt_${randomUUID()}`,
  type: 'payment.succeeded',
  createdAt: new Date().toISOString(),
  data: { providerReference: 'sim_pay_abc', amountMinor: 1_000, currency: 'EUR' },
  ...over,
});

// The raw bytes of a body and the header that signs them.
function signed(body: unknown, o: { t?: number; secret?: string } = {}) {
  const rawBody = Buffer.from(JSON.stringify(body));
  return {
    rawBody,
    body,
    signature: signPayload(o.secret ?? SECRET, rawBody, o.t ?? nowUnix()),
  };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err,
  );
}

describe('a signature that does not hold', () => {
  const body = validEvent();
  const good = signed(body);

  const cases: Array<[string, { signature: string | undefined; rawBody: Buffer }, string]> = [
    ['a missing header', { signature: undefined, rawBody: good.rawBody }, 'malformed'],
    ['an empty header', { signature: '', rawBody: good.rawBody }, 'malformed'],
    [
      'a header that is not a signature',
      { signature: 'garbage', rawBody: good.rawBody },
      'malformed',
    ],
    [
      'another secret',
      {
        signature: signed(body, { secret: 'another-secret-0000000000000000000' }).signature,
        rawBody: good.rawBody,
      },
      'mismatch',
    ],
    [
      'a body changed after signing',
      { signature: good.signature, rawBody: Buffer.from(`${good.rawBody.toString()} `) },
      'mismatch',
    ],
    [
      'a timestamp far in the past',
      { signature: signed(body, { t: nowUnix() - 400 }).signature, rawBody: good.rawBody },
      'stale',
    ],
    [
      'a timestamp far in the future',
      { signature: signed(body, { t: nowUnix() + 400 }).signature, rawBody: good.rawBody },
      'stale',
    ],
  ];

  it.each(cases)(
    'answers invalid_signature for %s, says nothing of why, and logs the reason',
    async (_name, input, reason) => {
      const { log, entries, lines } = captureLog();
      const error = await failureOf(handleWebhook(deps(log), { ...input, body }));

      expect(error).toBeInstanceOf(AppError);
      const problem = error as AppError;
      expect(problem.code).toBe('invalid_signature');
      // Nothing for the caller to learn from: no detail, no extras, and the stock message.
      expect(problem.detail).toBeUndefined();
      expect(problem.extra).toBeUndefined();
      expect(problem.message).not.toMatch(/malformed|mismatch|stale|secret|timestamp/i);

      // The operator can tell why, without the secret or the header in the line.
      expect(entries().filter((entry) => entry.level === 40)).toEqual([
        expect.objectContaining({ reason }),
      ]);
      expect(lines.join('\n')).not.toContain(SECRET);
      if (input.signature) expect(lines.join('\n')).not.toContain(input.signature);
    },
  );

  it('is judged before the type of the event: an unsigned body of an unknown type is a 401, not a 200', async () => {
    const { log } = captureLog();
    const body = validEvent({ type: 'payment.refunded' });
    const error = await failureOf(
      handleWebhook(deps(log), {
        rawBody: Buffer.from(JSON.stringify(body)),
        signature: undefined,
        body,
      }),
    );
    expect((error as AppError).code).toBe('invalid_signature');
  });

  it('is judged before the body is looked at: an unsigned body of the wrong shape is a 401, not a 400', async () => {
    const { log } = captureLog();
    const error = await failureOf(
      handleWebhook(deps(log), { rawBody: Buffer.from('[]'), signature: undefined, body: [] }),
    );
    expect((error as AppError).code).toBe('invalid_signature');
  });
});

describe('a signed event of a type this route does not handle', () => {
  it('answers unknown_event_type without writing, and logs the event id only', async () => {
    const { log, entries, lines } = captureLog();
    const body = validEvent({ type: 'payment.refunded' });
    const result = await handleWebhook(deps(log), { ...signed(body), body });

    expect(result).toEqual({ result: 'unknown_event_type' });
    const warnings = entries().filter((entry) => entry.level === 40);
    expect(warnings).toEqual([expect.objectContaining({ eventId: body.id })]);
    // The data of the event stays out of the log.
    expect(lines.join('\n')).not.toContain('sim_pay_abc');
  });

  it('does not call an event type that is not text unknown: it fails validation', async () => {
    const { log } = captureLog();
    const body = validEvent({ type: 5 });
    const error = await failureOf(handleWebhook(deps(log), { ...signed(body), body }));
    expect((error as AppError).code).toBe('validation_error');
  });
});

describe('a signed body that is not an event', () => {
  it.each([
    ['an array', []],
    ['null', null],
    ['a number', 42],
    ['text', 'payment.succeeded'],
    ['an object with no type', {}],
  ])('answers validation_error for %s', async (_name, body) => {
    const { log } = captureLog();
    const error = await failureOf(handleWebhook(deps(log), { ...signed(body), body }));
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('validation_error');
  });

  it.each([
    ['a malformed event id', validEvent({ id: 'evt_not-a-uuid' }), 'id'],
    [
      'an amount that is not a whole number',
      validEvent({
        data: { providerReference: 'sim_pay_abc', amountMinor: 10.5, currency: 'EUR' },
      }),
      'data.amountMinor',
    ],
    [
      'an amount of zero',
      validEvent({ data: { providerReference: 'sim_pay_abc', amountMinor: 0, currency: 'EUR' } }),
      'data.amountMinor',
    ],
    [
      'another currency',
      validEvent({ data: { providerReference: 'sim_pay_abc', amountMinor: 100, currency: 'USD' } }),
      'data.currency',
    ],
    ['a member nobody defined', validEvent({ surprise: true }), ''],
    [
      'a failure reason on a success',
      validEvent({
        data: {
          providerReference: 'sim_pay_abc',
          amountMinor: 100,
          currency: 'EUR',
          failureReason: 'x',
        },
      }),
      'data.failureReason',
    ],
  ])('names where %s is wrong, and never repeats the value', async (_name, body, path) => {
    const { log } = captureLog();
    const error = await failureOf(handleWebhook(deps(log), { ...signed(body), body }));
    const problem = error as AppError;
    expect(problem.code).toBe('validation_error');
    const errors = (problem.extra?.errors ?? []) as { path: string; message: string }[];
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((entry) => entry.path === path)).toBe(true);
  });

  it('never repeats a rejected value in the problem it raises', async () => {
    const { log } = captureLog();
    const body = validEvent({
      data: { providerReference: 'sim_pay_abc', amountMinor: 'SECRET-VALUE-9', currency: 'EUR' },
    });
    const error = await failureOf(handleWebhook(deps(log), { ...signed(body), body }));
    expect(JSON.stringify((error as AppError).extra)).not.toContain('SECRET-VALUE-9');
    expect((error as AppError).message).not.toContain('SECRET-VALUE-9');
  });
});

describe('a body that could not be parsed, so the route passes none (security review, finding 4)', () => {
  const garbage = Buffer.from('{"id": ');

  it('is a 401 when it is not signed: nothing is said about the body', async () => {
    const { log, entries } = captureLog();
    const error = await failureOf(
      handleWebhook(deps(log), {
        rawBody: garbage,
        signature: undefined,
        body: undefined,
      }),
    );
    expect((error as AppError).code).toBe('invalid_signature');
    expect((error as AppError).extra).toBeUndefined();
    expect(entries().filter((entry) => entry.level === 40)).toEqual([
      expect.objectContaining({ reason: 'malformed' }),
    ]);
  });

  it('is a 401 when the signature is wrong, whatever the bytes are', async () => {
    const { log } = captureLog();
    const error = await failureOf(
      handleWebhook(deps(log), {
        rawBody: garbage,
        signature: signPayload('another-secret-0000000000000000000', garbage.toString(), nowUnix()),
        body: undefined,
      }),
    );
    expect((error as AppError).code).toBe('invalid_signature');
  });

  it('is a 400 validation_error when it is signed: it is not an event, and no value is named', async () => {
    const { log } = captureLog();
    const error = await failureOf(
      handleWebhook(deps(log), {
        rawBody: garbage,
        signature: signPayload(SECRET, garbage.toString(), nowUnix()),
        body: undefined,
      }),
    );
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('validation_error');
    expect((error as AppError).detail).toBeUndefined();
    expect(JSON.stringify((error as AppError).extra)).not.toContain('"id"');
  });
});

describe('a signed event with a member nobody defined (security review, finding 5)', () => {
  it('says "Unrecognized member" and never repeats the key that was sent', async () => {
    const { log, lines } = captureLog();
    const body = validEvent({ 'zz<b>top-secret-key': 1 });
    const error = await failureOf(handleWebhook(deps(log), { ...signed(body), body }));
    const problem = error as AppError;
    expect(problem.code).toBe('validation_error');
    const errors = (problem.extra?.errors ?? []) as { path: string; message: string }[];
    expect(errors).toEqual([{ path: '', message: 'Unrecognized member' }]);
    expect(JSON.stringify(problem.extra)).not.toContain('top-secret-key');
    expect(problem.message).not.toContain('top-secret-key');
    expect(lines.join('\n')).not.toContain('top-secret-key');
  });
});
