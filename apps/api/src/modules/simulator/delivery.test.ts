import { randomUUID } from 'node:crypto';
import { PaymentWebhookEvent, QUEUES } from '@orders/shared';
import type { Job } from 'pg-boss';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../../config/index.ts';
import { FakeEmailSender } from '../notifications/fakeSender.ts';
import { ScriptedRefundProvider } from '../../../test/support/refundProvider.ts';
import { verifySignature } from '../payments/webhookSignature.ts';
import type { DeliveryData } from './decisions.ts';
import { deliverWebhook, deliveryEntry } from './delivery.ts';

// The webhook delivery job (design section 8, "Payment", step 3): posts the signed event to the
// configured URL. Unit tests with an injected fetch; the retries through the real queue and a real
// listener are in test/integration/delivery.test.ts.

const SECRET = 'unit-test-webhook-secret-0000000000';
const TARGET = 'http://127.0.0.1:4011/hooks/payments';

const config: Config = loadConfig({
  DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/db',
  PAYMENT_WEBHOOK_SECRET: SECRET,
  WEBHOOK_TARGET_URL: TARGET,
});

// `verifySignature` takes the raw bytes; the body of a call is text.
const verify = (
  secret: string,
  header: string,
  body: string,
  nowUnix: number,
  toleranceSeconds: number,
) => verifySignature(secret, header, Buffer.from(body), nowUnix, toleranceSeconds);

const EVENT_ID = 'evt_0b6f3a52-4c1e-4d0a-9d2e-5a7c1f8e9b10';

const succeeded: DeliveryData = {
  eventId: EVENT_ID,
  type: 'payment.succeeded',
  providerReference: 'sim_pay_0123456789abcdef01234567',
  amountMinor: 12_345,
  currency: 'EUR',
  createdAt: '2026-12-09T10:00:00.000Z',
};

const failed: DeliveryData = {
  ...succeeded,
  eventId: 'evt_7d1e2f30-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
  type: 'payment.failed',
  failureReason: 'declined_by_simulated_bank',
};

type Call = { url: string; init: RequestInit };

// A fetch that records its calls and answers from `answer` (a Response, or an error to throw).
function fakeFetch(answer: (n: number) => Response | Error) {
  const calls: Call[] = [];
  const fetch = ((url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const result = answer(calls.length);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

// A logger that keeps what it writes, so a test can read the entries back.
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

const bodyOf = (call: Call): string => call.init.body as string;
const headerOf = (call: Call, name: string): string =>
  new Headers(call.init.headers).get(name) ?? '';

const ok = () => new Response(null, { status: 204 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the request', () => {
  it('posts to the configured URL exactly as configured, as JSON', async () => {
    const { fetch, calls } = fakeFetch(ok);
    await deliverWebhook({ data: succeeded }, { config, log: captureLog().log, fetch });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(TARGET);
    expect(calls[0]?.init.method).toBe('POST');
    expect(headerOf(calls[0]!, 'content-type')).toBe('application/json');
  });

  it('sends a body that is a valid payment.succeeded event', async () => {
    const { fetch, calls } = fakeFetch(ok);
    await deliverWebhook({ data: succeeded }, { config, log: captureLog().log, fetch });

    const body = JSON.parse(bodyOf(calls[0]!)) as unknown;
    expect(body).toEqual({
      id: EVENT_ID,
      type: 'payment.succeeded',
      createdAt: '2026-12-09T10:00:00.000Z',
      data: {
        providerReference: 'sim_pay_0123456789abcdef01234567',
        amountMinor: 12_345,
        currency: 'EUR',
      },
    });
    expect(PaymentWebhookEvent.safeParse(body).success).toBe(true);
  });

  it('sends a body that is a valid payment.failed event, with its reason', async () => {
    const { fetch, calls } = fakeFetch(ok);
    await deliverWebhook({ data: failed }, { config, log: captureLog().log, fetch });

    const body = JSON.parse(bodyOf(calls[0]!)) as unknown;
    expect(body).toEqual({
      id: failed.eventId,
      type: 'payment.failed',
      createdAt: '2026-12-09T10:00:00.000Z',
      data: {
        providerReference: 'sim_pay_0123456789abcdef01234567',
        amountMinor: 12_345,
        currency: 'EUR',
        failureReason: 'declined_by_simulated_bank',
      },
    });
    expect(PaymentWebhookEvent.safeParse(body).success).toBe(true);
  });

  it('does not follow a redirect, so the signed body never goes anywhere else', async () => {
    const { fetch, calls } = fakeFetch(ok);
    await deliverWebhook({ data: succeeded }, { config, log: captureLog().log, fetch });
    expect(calls[0]?.init.redirect).toBe('manual');
  });
});

describe('the signature', () => {
  it('is made over the exact body that is sent and verifies at the time of the call', async () => {
    const { fetch, calls } = fakeFetch(ok);
    const now = 1_796_000_000;
    await deliverWebhook(
      { data: succeeded },
      { config, log: captureLog().log, fetch, nowUnix: () => now },
    );

    const header = headerOf(calls[0]!, 'payment-signature');
    expect(header).toMatch(/^t=1796000000,v1=[0-9a-f]{64}$/);
    expect(verify(SECRET, header, bodyOf(calls[0]!), now, 300)).toEqual({ ok: true });
    // Another secret, or a body that differs by one byte, does not verify.
    expect(
      verify('another-secret-000000000000000000', header, bodyOf(calls[0]!), now, 300),
    ).toEqual({ ok: false, reason: 'mismatch' });
    expect(verify(SECRET, header, `${bodyOf(calls[0]!)} `, now, 300)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('is made afresh on every call: the same body, a new timestamp, each verifying at its own time', async () => {
    const first = fakeFetch(ok);
    const second = fakeFetch(ok);
    const t1 = 1_796_000_000;
    const t2 = t1 + 3_600; // a retry an hour later
    await deliverWebhook(
      { data: succeeded },
      { config, log: captureLog().log, fetch: first.fetch, nowUnix: () => t1 },
    );
    await deliverWebhook(
      { data: succeeded },
      { config, log: captureLog().log, fetch: second.fetch, nowUnix: () => t2 },
    );

    // Byte for byte the same body: the retry carries the same event id.
    expect(bodyOf(second.calls[0]!)).toBe(bodyOf(first.calls[0]!));
    const h1 = headerOf(first.calls[0]!, 'payment-signature');
    const h2 = headerOf(second.calls[0]!, 'payment-signature');
    expect(h1).toMatch(/^t=1796000000,/);
    expect(h2).toMatch(/^t=1796003600,/);
    expect(h2).not.toBe(h1);
    // The later one is inside the receiver's tolerance at its own time, which is the point of
    // signing again: the first header would be stale by then.
    const tolerance = config.webhookToleranceSeconds;
    expect(verify(SECRET, h2, bodyOf(second.calls[0]!), t2, tolerance)).toEqual({
      ok: true,
    });
    expect(verify(SECRET, h1, bodyOf(first.calls[0]!), t2, tolerance)).toEqual({
      ok: false,
      reason: 'stale',
    });
  });

  it('is made at the time of the call, not at the time of the decision', async () => {
    // createdAt is the database time of the decision. A retry long after it must still be fresh.
    const { fetch, calls } = fakeFetch(ok);
    const decidedAt = Math.floor(Date.parse(succeeded.createdAt) / 1000);
    const now = decidedAt + 7 * 3_600;
    await deliverWebhook(
      { data: succeeded },
      { config, log: captureLog().log, fetch, nowUnix: () => now },
    );
    const header = headerOf(calls[0]!, 'payment-signature');
    expect(header).toMatch(new RegExp(`^t=${now},`));
    expect(verify(SECRET, header, bodyOf(calls[0]!), now, config.webhookToleranceSeconds)).toEqual({
      ok: true,
    });
  });

  it('uses the host clock at the time of the call when no clock is injected', async () => {
    // A frozen host clock, set a long way from when this file loaded, so a time taken once at
    // load (or at the first call) cannot pass for the time of the call.
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = fakeFetch(ok);
    const second = fakeFetch(ok);
    vi.setSystemTime(new Date(1_900_000_000_000));
    await deliverWebhook(
      { data: succeeded },
      { config, log: captureLog().log, fetch: first.fetch },
    );
    vi.setSystemTime(new Date(1_900_000_000_000 + 5_000));
    await deliverWebhook(
      { data: succeeded },
      { config, log: captureLog().log, fetch: second.fetch },
    );

    expect(headerOf(first.calls[0]!, 'payment-signature')).toMatch(/^t=1900000000,/);
    expect(headerOf(second.calls[0]!, 'payment-signature')).toMatch(/^t=1900000005,/);
  });
});

describe('the outcome of a call', () => {
  it.each([200, 201, 202, 204])('completes on %i', async (status) => {
    const { log, lines } = captureLog();
    const { fetch, calls } = fakeFetch(() => new Response(null, { status }));
    await expect(
      deliverWebhook({ data: succeeded }, { config, log, fetch }),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(lines).toEqual([]);
  });

  it.each([400, 401, 403, 404, 410, 422])(
    'treats %i as permanent: returns normally, logs one error with the event id and no body',
    async (status) => {
      const { log, entries, lines } = captureLog();
      const { fetch, calls } = fakeFetch(
        () => new Response('SECRET-RESPONSE-BODY-TEXT', { status }),
      );
      await expect(
        deliverWebhook({ data: succeeded }, { config, log, fetch }),
      ).resolves.toBeUndefined();

      expect(calls).toHaveLength(1);
      const errors = entries().filter((entry) => (entry.level as number) >= 50);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ eventId: EVENT_ID, status });
      expect(lines.join('\n')).not.toContain('SECRET-RESPONSE-BODY-TEXT');
      expect(lines.join('\n')).not.toContain(SECRET);
    },
  );

  it.each([429, 500, 502, 503, 504])(
    'throws on %i, so the library retries (and logs nothing itself: the registry does)',
    async (status) => {
      const { log, lines } = captureLog();
      const { fetch, calls } = fakeFetch(
        () => new Response('SECRET-RESPONSE-BODY-TEXT', { status }),
      );
      const error = await deliverWebhook({ data: succeeded }, { config, log, fetch }).then(
        () => undefined,
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(String(status));
      // What is thrown is logged by the registry: it must not hold the secret or the response body.
      expect((error as Error).message).not.toContain(SECRET);
      expect((error as Error).message).not.toContain('SECRET-RESPONSE-BODY-TEXT');
      expect(calls).toHaveLength(1);
      expect(lines).toEqual([]);
    },
  );

  it.each([301, 307])(
    'throws on a redirect (%i): it is not a success, and it is not followed',
    async (status) => {
      const { fetch, calls } = fakeFetch(
        () => new Response(null, { status, headers: { location: 'http://127.0.0.1:1/elsewhere' } }),
      );
      await expect(
        deliverWebhook({ data: succeeded }, { config, log: captureLog().log, fetch }),
      ).rejects.toThrow(String(status));
      expect(calls).toHaveLength(1);
    },
  );

  it('throws when the connection fails', async () => {
    const { fetch } = fakeFetch(() => new TypeError('fetch failed'));
    await expect(
      deliverWebhook({ data: succeeded }, { config, log: captureLog().log, fetch }),
    ).rejects.toThrow('webhook delivery failed: no answer');
  });

  it('throws when the call is aborted', async () => {
    const { fetch } = fakeFetch(() => new DOMException('The operation was aborted', 'AbortError'));
    await expect(
      deliverWebhook({ data: succeeded }, { config, log: captureLog().log, fetch }),
    ).rejects.toThrow('webhook delivery failed: no answer');
  });
});

describe('the time limit', () => {
  it('cuts a call that never answers at CALL_TIMEOUT_SECONDS', async () => {
    const limited = loadConfig({
      DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/db',
      PAYMENT_WEBHOOK_SECRET: SECRET,
      WEBHOOK_TARGET_URL: TARGET,
      CALL_TIMEOUT_SECONDS: '1',
    });
    // A fetch that waits for its signal and then fails the way the real one does.
    const hanging = ((_url: string | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return; // no signal: waits for ever, and the test times out
        signal.addEventListener('abort', () => reject(signal.reason as Error));
      })) as typeof globalThis.fetch;

    await expect(
      deliverWebhook(
        { data: succeeded },
        { config: limited, log: captureLog().log, fetch: hanging },
      ),
    ).rejects.toThrow('webhook delivery failed: timeout');
  }, 5_000);

  it('limits a call to 10 seconds unless the configuration says otherwise, and to the override when it does', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { fetch } = fakeFetch(ok);
    await deliverWebhook({ data: succeeded }, { config, log: captureLog().log, fetch });
    expect(timeout).toHaveBeenLastCalledWith(10_000);

    const overridden = loadConfig({
      DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/db',
      PAYMENT_WEBHOOK_SECRET: SECRET,
      CALL_TIMEOUT_SECONDS: '3',
    });
    await deliverWebhook({ data: succeeded }, { config: overridden, log: captureLog().log, fetch });
    expect(timeout).toHaveBeenLastCalledWith(3_000);
  });
});

describe('the handler entry', () => {
  const jobOf = (data: DeliveryData): Job =>
    ({ id: randomUUID(), name: QUEUES.webhookDelivery, data }) as unknown as Job;

  it('works the webhook delivery queue', () => {
    expect(deliveryEntry.queue).toBe(QUEUES.webhookDelivery);
    expect(deliveryEntry.schedule).toBeUndefined();
  });

  it('delivers each job of a fetch, in order, with the configuration and the log of the context', async () => {
    const { fetch, calls } = fakeFetch(ok);
    vi.stubGlobal('fetch', fetch);
    await deliveryEntry.handle([jobOf(succeeded), jobOf(failed)], {
      db: undefined as never,
      config,
      log: captureLog().log,
      email: new FakeEmailSender(),
      refund: new ScriptedRefundProvider(),
    });

    expect(calls.map((call) => (JSON.parse(bodyOf(call)) as { id: string }).id)).toEqual([
      EVENT_ID,
      failed.eventId,
    ]);
    expect(calls.every((call) => call.url === TARGET)).toBe(true);
  });

  it('lets a failure through, so the library retries the job', async () => {
    vi.stubGlobal('fetch', fakeFetch(() => new Response(null, { status: 503 })).fetch);
    await expect(
      deliveryEntry.handle([jobOf(succeeded)], {
        db: undefined as never,
        config,
        log: captureLog().log,
        email: new FakeEmailSender(),
        refund: new ScriptedRefundProvider(),
      }),
    ).rejects.toThrow('503');
  });

  it('completes a job whose delivery was refused for good', async () => {
    vi.stubGlobal('fetch', fakeFetch(() => new Response(null, { status: 404 })).fetch);
    await expect(
      deliveryEntry.handle([jobOf(succeeded)], {
        db: undefined as never,
        config,
        log: captureLog().log,
        email: new FakeEmailSender(),
        refund: new ScriptedRefundProvider(),
      }),
    ).resolves.toBeUndefined();
  });
});
