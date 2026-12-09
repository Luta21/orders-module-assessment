import { createHmac, timingSafeEqual } from 'node:crypto';
import type * as Crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { signPayload, verifySignature } from './webhookSignature.ts';

// The real `timingSafeEqual`, wrapped so that a test can see that the signature is compared with
// it. Timing cannot be observed from a unit test, so this is the one way to pin that the
// comparison is not a plain string or buffer equality.
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof Crypto>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

// U7 (design section 13, call C12): the signature of the payment webhook. The header is
// `t=<unix>,v1=<hmac>`, the HMAC-SHA256 of "<t>.<raw body>", compared in constant time, with a
// replay window around `t`. The checks run in this order so that a caller who does not hold the
// secret learns nothing from the answer: the shape of the header, then the signature, then the age.

const SECRET = 'not-a-real-secret-dev-only-0123456789abc';
const BODY = '{"id":"evt_1","type":"payment.succeeded","data":{"amountMinor":55186}}';
const NOW = 1_796_814_000;
const TOLERANCE = 300;

/** The digest written out independently of `signPayload`, so the two cannot share a mistake. */
function digest(secret: string, t: number, body: string | Buffer): string {
  return createHmac('sha256', secret).update(`${t}.`).update(body).digest('hex');
}

function check(
  header: string | undefined,
  body: string | Buffer = BODY,
  now = NOW,
  secret = SECRET,
) {
  return verifySignature(secret, header, Buffer.from(body), now, TOLERANCE);
}

describe('signPayload', () => {
  it('produces t=<unix>,v1=<64 lowercase hex digits>', () => {
    expect(signPayload(SECRET, BODY, NOW)).toMatch(/^t=1796814000,v1=[0-9a-f]{64}$/);
  });

  it('equals a digest computed independently over "<t>.<body>"', () => {
    // A fixed vector: if the secret, the body, `t` or the format of the signed text changes,
    // this changes with it. The expected digest comes from `createHmac` in this file, not from
    // the code under test.
    const secret = 'whsec_test_vector_secret_000000000000';
    const body = '{"id":"evt_fixed","amount":100}';
    expect(signPayload(secret, body, 1_700_000_000)).toBe(
      `t=1700000000,v1=${digest(secret, 1_700_000_000, body)}`,
    );
    // Pinned by value as well, so a change to the signed text ("<t>.<body>") or the algorithm
    // shows up even if `digest` above were changed in step with the code. Computed once with
    // `openssl dgst -sha256 -hmac` over the text 1700000000.{"id":"evt_fixed","amount":100}.
    expect(digest(secret, 1_700_000_000, body)).toBe(
      '3c66d4f5acd42ea7e2ae4c8addd7552d908dcf0f32578ad5fed7a42981b4e8ab',
    );
  });

  it('gives the same header for a body signed as a Buffer and as the same string', () => {
    expect(signPayload(SECRET, Buffer.from(BODY), NOW)).toBe(signPayload(SECRET, BODY, NOW));
  });

  it('signs the bytes it is given, not a re-encoding of them', () => {
    const bytes = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]); // not valid UTF-8
    expect(signPayload(SECRET, bytes, NOW)).toBe(`t=${NOW},v1=${digest(SECRET, NOW, bytes)}`);
  });

  it('changes with the secret, the body and the timestamp', () => {
    const base = signPayload(SECRET, BODY, NOW);
    expect(signPayload(`${SECRET}x`, BODY, NOW)).not.toBe(base);
    expect(signPayload(SECRET, `${BODY} `, NOW)).not.toBe(base);
    expect(signPayload(SECRET, BODY, NOW + 1)).not.toBe(base);
  });
});

describe('verifySignature: a good signature', () => {
  it('verifies what signPayload made', () => {
    expect(check(signPayload(SECRET, BODY, NOW))).toEqual({ ok: true });
  });

  it('verifies a body signed as a Buffer', () => {
    expect(check(signPayload(SECRET, Buffer.from(BODY), NOW))).toEqual({ ok: true });
  });

  it('verifies when the hex digits are upper case', () => {
    const header = signPayload(SECRET, BODY, NOW);
    const upper = header.replace(
      /v1=([0-9a-f]{64})/,
      (_m, hex: string) => `v1=${hex.toUpperCase()}`,
    );
    expect(upper).not.toBe(header);
    expect(check(upper)).toEqual({ ok: true });
  });

  it('verifies the member order v1 first, then t', () => {
    const header = signPayload(SECRET, BODY, NOW);
    const [t, v1] = header.split(',');
    expect(check(`${v1},${t}`)).toEqual({ ok: true });
  });
});

describe('verifySignature: the comparison', () => {
  it('compares the two signatures, as bytes, with timingSafeEqual', () => {
    const spy = vi.mocked(timingSafeEqual);
    const header = signPayload(SECRET, BODY, NOW);

    spy.mockClear();
    expect(check(header)).toEqual({ ok: true });
    expect(spy).toHaveBeenCalledTimes(1);
    const [given, expected] = spy.mock.calls[0] ?? [];
    expect(Buffer.isBuffer(given)).toBe(true);
    expect(Buffer.isBuffer(expected)).toBe(true);
    expect((given as Buffer).length).toBe(32);
    expect((expected as Buffer).length).toBe(32);

    spy.mockClear();
    expect(check(header, `${BODY} `)).toEqual({ ok: false, reason: 'mismatch' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('does not reach the comparison when the header is malformed', () => {
    const spy = vi.mocked(timingSafeEqual);
    spy.mockClear();
    expect(check('t=1')).toEqual({ ok: false, reason: 'malformed' });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('verifySignature: mismatch', () => {
  const header = signPayload(SECRET, BODY, NOW);

  it('rejects a body changed by one byte', () => {
    expect(check(header, BODY.replace('55186', '55187'))).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('rejects a body with a byte added or removed', () => {
    expect(check(header, `${BODY} `)).toEqual({ ok: false, reason: 'mismatch' });
    expect(check(header, BODY.slice(0, -1))).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('rejects a different secret', () => {
    expect(check(header, BODY, NOW, `${SECRET}x`)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('rejects a v1 with one hex digit changed, in the first and the last position', () => {
    const v1 = header.slice(header.indexOf('v1=') + 3);
    const flip = (hex: string, at: number) =>
      hex.slice(0, at) + (hex[at] === '0' ? '1' : '0') + hex.slice(at + 1);
    for (const at of [0, 31, 63]) {
      expect(check(`t=${NOW},v1=${flip(v1, at)}`)).toEqual({ ok: false, reason: 'mismatch' });
    }
  });

  it('rejects a timestamp that was changed after signing', () => {
    const v1 = header.slice(header.indexOf('v1=') + 3);
    expect(check(`t=${NOW + 1},v1=${v1}`)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('rejects an all-zero signature of the right length', () => {
    expect(check(`t=${NOW},v1=${'0'.repeat(64)}`)).toEqual({ ok: false, reason: 'mismatch' });
  });
});

describe('verifySignature: the replay window', () => {
  const at = (t: number) => signPayload(SECRET, BODY, t);

  it('accepts a timestamp 299 s old and one exactly 300 s old', () => {
    expect(check(at(NOW - 299))).toEqual({ ok: true });
    expect(check(at(NOW - 300))).toEqual({ ok: true });
  });

  it('accepts a timestamp exactly 300 s in the future, and the same moment', () => {
    expect(check(at(NOW + 300))).toEqual({ ok: true });
    expect(check(at(NOW))).toEqual({ ok: true });
  });

  it('rejects a timestamp 301 s old as stale', () => {
    expect(check(at(NOW - 301))).toEqual({ ok: false, reason: 'stale' });
  });

  it('rejects a timestamp 301 s in the future as stale', () => {
    expect(check(at(NOW + 301))).toEqual({ ok: false, reason: 'stale' });
  });

  it('reports mismatch, not stale, for a wrong secret on a timestamp 301 s old', () => {
    // The signature is judged before the age, so a caller without the secret cannot use the
    // answer to learn how far off the server's clock is.
    const stale = signPayload(`${SECRET}x`, BODY, NOW - 301);
    expect(check(stale)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('reports mismatch, not stale, for a changed body on a timestamp 301 s old', () => {
    expect(check(at(NOW - 301), `${BODY} `)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('uses the tolerance it is given', () => {
    const header = at(NOW - 61);
    expect(verifySignature(SECRET, header, Buffer.from(BODY), NOW, 60)).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(verifySignature(SECRET, header, Buffer.from(BODY), NOW, 61)).toEqual({ ok: true });
  });

  it('accepts only the exact timestamp when the tolerance is 0', () => {
    expect(verifySignature(SECRET, at(NOW), Buffer.from(BODY), NOW, 0)).toEqual({ ok: true });
    expect(verifySignature(SECRET, at(NOW - 1), Buffer.from(BODY), NOW, 0)).toEqual({
      ok: false,
      reason: 'stale',
    });
  });
});

describe('verifySignature: malformed headers', () => {
  const hex = '0123456789abcdef'.repeat(4);

  it.each([
    ['a missing header', undefined],
    ['an empty header', ''],
    ['only a timestamp', 't=1'],
    ['only a signature', 'v1=abc'],
    ['a signature of 63 digits', `t=1,v1=${hex.slice(0, 63)}`],
    ['a signature of 65 digits', `t=1,v1=${hex}0`],
    ['a signature that is not hex', `t=1,v1=${'g'.repeat(64)}`],
    ['a timestamp that is not a number', `t=x,v1=${hex}`],
    ['an empty timestamp', `t=,v1=${hex}`],
    ['a negative timestamp', `t=-1,v1=${hex}`],
    ['a fractional timestamp', `t=1.5,v1=${hex}`],
    ['a timestamp with a plus sign', `t=+1,v1=${hex}`],
    ['a timestamp of 13 digits', `t=1234567890123,v1=${hex}`],
    ['a repeated timestamp', `t=1,t=2,v1=${hex}`],
    ['a repeated signature', `t=1,v1=${hex},v1=${hex}`],
    ['an extra member', `t=1,v1=${hex},v0=ab`],
    ['an extra member that looks harmless', `t=1,v1=${hex},extra=1`],
    ['spaces around the members', `t=1, v1=${hex}`],
    ['a member without a value', `t=1,v1`],
    ['a trailing comma', `t=1,v1=${hex},`],
    ['only commas', ',,'],
  ] as const)('is malformed: %s', (_name, header) => {
    expect(check(header)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('judges the shape before the signature, so a wrong secret on a bad shape is malformed', () => {
    expect(check(`t=1,v1=${hex.slice(0, 63)}`, BODY, NOW, `${SECRET}x`)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('accepts a timestamp of 1 digit and one of 12 digits as well formed (the age then decides)', () => {
    expect(check(`t=1,v1=${hex}`)).toEqual({ ok: false, reason: 'mismatch' });
    expect(check(`t=999999999999,v1=${hex}`)).toEqual({ ok: false, reason: 'mismatch' });
  });
});
