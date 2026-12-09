import { createHmac, timingSafeEqual } from 'node:crypto';

// The signature of the payment webhook (design section 8 "Payment", call C12). The header is
//   Payment-Signature: t=<unix seconds>,v1=<hex>
// where v1 is the HMAC-SHA256, keyed with the shared secret, of the text "<t>.<raw body>". The
// raw bytes are signed, never a parsed and re-serialised body, so the sender and the receiver
// cannot disagree about whitespace or key order.
//
// This module is part of the payment simulator's loop: the worker signs, the API verifies. A real
// provider signs on its side, and only `verifySignature` (with that provider's own scheme) stays.

/** Why a header was refused. The route answers 401 `invalid_signature` for all three. */
export type SignatureFailure = 'malformed' | 'stale' | 'mismatch';

export type SignatureResult = { ok: true } | { ok: false; reason: SignatureFailure };

const TIMESTAMP = /^\d{1,12}$/;
const SIGNATURE = /^[0-9a-fA-F]{64}$/;

/** The header value for `rawBody`, signed at `unixSeconds`: `t=<unix>,v1=<64 lowercase hex>`. */
export function signPayload(secret: string, rawBody: Buffer | string, unixSeconds: number): string {
  return `t=${unixSeconds},v1=${digest(secret, unixSeconds, rawBody)}`;
}

/**
 * Checks `header` against the raw body, in this order, so that a caller without the secret learns
 * nothing from the answer beyond "refused":
 *  1. the shape of the header (`malformed`): exactly one `t` of 1 to 12 digits and exactly one
 *     `v1` of 64 hex digits, in either order, and no other member;
 *  2. the signature, in constant time (`mismatch`);
 *  3. the age (`stale`): a timestamp more than `toleranceSeconds` from `nowUnix`, in either
 *     direction. Exactly `toleranceSeconds` away is accepted.
 * The age comes last on purpose: a wrong secret on an old timestamp reports `mismatch`, so the
 * answer cannot be used to measure the server's clock.
 */
export function verifySignature(
  secret: string,
  header: string | undefined,
  rawBody: Buffer,
  nowUnix: number,
  toleranceSeconds: number,
): SignatureResult {
  const parsed = parseHeader(header);
  if (parsed === undefined) return { ok: false, reason: 'malformed' };

  const expected = Buffer.from(digest(secret, parsed.t, rawBody), 'hex');
  const given = Buffer.from(parsed.v1, 'hex');
  // `timingSafeEqual` throws on different lengths. Both are 32 bytes here because the shape was
  // checked, and the length test keeps that true if the shape check ever changes.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'mismatch' };
  }

  if (Math.abs(nowUnix - parsed.t) > toleranceSeconds) return { ok: false, reason: 'stale' };
  return { ok: true };
}

function digest(secret: string, unixSeconds: number, rawBody: Buffer | string): string {
  return createHmac('sha256', secret).update(`${unixSeconds}.`).update(rawBody).digest('hex');
}

function parseHeader(header: string | undefined): { t: number; v1: string } | undefined {
  if (header === undefined) return undefined;
  let t: string | undefined;
  let v1: string | undefined;
  for (const member of header.split(',')) {
    const equals = member.indexOf('=');
    if (equals < 0) return undefined;
    const key = member.slice(0, equals);
    const value = member.slice(equals + 1);
    if (key === 't') {
      if (t !== undefined) return undefined;
      t = value;
    } else if (key === 'v1') {
      if (v1 !== undefined) return undefined;
      v1 = value;
    } else {
      return undefined;
    }
  }
  if (t === undefined || v1 === undefined) return undefined;
  if (!TIMESTAMP.test(t) || !SIGNATURE.test(v1)) return undefined;
  return { t: Number(t), v1 };
}
