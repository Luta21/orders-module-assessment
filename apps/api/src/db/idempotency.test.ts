import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashRequest } from './idempotency.ts';

// The hash of what a request means (design section 8, "Create order", step 2). Two requests with the
// same intent must hash the same however the client happened to write them, and two with different
// intent must not.

describe('hashRequest', () => {
  const intent = {
    customerId: 'cus_alice',
    lines: [
      ['prod_notebook', 2],
      ['prod_sofa', 1],
    ],
    coupon: 'SAVE10',
  };

  it('is a SHA-256 in lower-case hex', () => {
    expect(hashRequest(intent)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hashes the canonical JSON: keys sorted, no spaces, arrays in order', () => {
    const expected = createHash('sha256')
      .update('{"a":1,"b":[1,2],"c":{"x":null,"y":"s"}}')
      .digest('hex');
    expect(hashRequest({ c: { y: 's', x: null }, b: [1, 2], a: 1 })).toBe(expected);
  });

  it('is the same for objects whose keys are written in another order, at any depth', () => {
    const reordered = {
      coupon: 'SAVE10',
      lines: [
        ['prod_notebook', 2],
        ['prod_sofa', 1],
      ],
      customerId: 'cus_alice',
    };
    expect(hashRequest(reordered)).toBe(hashRequest(intent));
    expect(hashRequest({ a: { x: 1, y: 2 }, b: 3 })).toBe(hashRequest({ b: 3, a: { y: 2, x: 1 } }));
  });

  it("differs when an array's order differs", () => {
    const swapped = { ...intent, lines: [intent.lines[1], intent.lines[0]] };
    expect(hashRequest(swapped)).not.toBe(hashRequest(intent));
  });

  it('differs when a value differs, including its type', () => {
    expect(hashRequest({ ...intent, coupon: 'SAVE20' })).not.toBe(hashRequest(intent));
    expect(hashRequest({ ...intent, coupon: null })).not.toBe(hashRequest(intent));
    expect(hashRequest({ n: 1 })).not.toBe(hashRequest({ n: '1' }));
    expect(hashRequest({ n: 1 })).not.toBe(hashRequest({ n: 2 }));
  });

  it('differs when a key is added', () => {
    expect(hashRequest({ ...intent, note: 'x' })).not.toBe(hashRequest(intent));
  });

  it('treats an undefined member like an absent one, as JSON does', () => {
    expect(hashRequest({ a: 1, b: undefined })).toBe(hashRequest({ a: 1 }));
  });

  it('keeps null distinct from an absent member', () => {
    expect(hashRequest({ a: 1, b: null })).not.toBe(hashRequest({ a: 1 }));
  });

  it('is stable: the same intent gives the same hash on every call', () => {
    expect(hashRequest(intent)).toBe(hashRequest(structuredClone(intent)));
  });

  it('does not let one string stand for two structures', () => {
    expect(hashRequest(['a,b'])).not.toBe(hashRequest(['a', 'b']));
    expect(hashRequest({ 'a":1,"b': 2 })).not.toBe(hashRequest({ a: 1, b: 2 }));
  });
});
