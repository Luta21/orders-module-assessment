import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SimulatedPaymentProvider } from './provider.ts';

// The simulated payment provider (design section 5, port `PaymentProvider`; call C12). It is the
// stand-in for a real provider's "create a payment" call: it keeps no state and cannot fail, and a
// repeated call with one idempotency key answers with one reference, as a real provider would.

const provider = new SimulatedPaymentProvider();
const call = (idempotencyKey: string) =>
  provider.createPayment({ idempotencyKey, amountMinor: 1234, currency: 'GBP' });

describe('SimulatedPaymentProvider.createPayment', () => {
  it('answers a repeated call with the same key by the same reference', async () => {
    const key = '5b1c3f0e-6a52-4d5e-9d2b-0a1f9c7e8d11';
    const first = await call(key);
    const second = await call(key);
    expect(second).toEqual(first);
  });

  it('gives two different keys two different references', async () => {
    const a = await call('5b1c3f0e-6a52-4d5e-9d2b-0a1f9c7e8d11');
    const b = await call('5b1c3f0e-6a52-4d5e-9d2b-0a1f9c7e8d12');
    expect(a.providerReference).not.toBe(b.providerReference);
  });

  it('gives a reference of the form sim_pay_ and 24 lower-case hex digits', async () => {
    const { providerReference } = await call('5b1c3f0e-6a52-4d5e-9d2b-0a1f9c7e8d11');
    expect(providerReference).toMatch(/^sim_pay_[0-9a-f]{24}$/);
  });

  it('derives the reference from the first 24 hex digits of the SHA-256 of the key', async () => {
    // Written out here, not taken from the code under test, so a change of the derivation shows.
    const key = 'attempt-key';
    const expected = createHash('sha256').update(key).digest('hex').slice(0, 24);
    expect((await call(key)).providerReference).toBe(`sim_pay_${expected}`);
  });

  it('does not depend on the amount or the currency, only on the key', async () => {
    const key = '5b1c3f0e-6a52-4d5e-9d2b-0a1f9c7e8d11';
    const a = await provider.createPayment({
      idempotencyKey: key,
      amountMinor: 1,
      currency: 'GBP',
    });
    const b = await provider.createPayment({
      idempotencyKey: key,
      amountMinor: 99,
      currency: 'EUR',
    });
    expect(a).toEqual(b);
  });

  it('answers many different keys without a collision', async () => {
    const references = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      references.add((await call(`key-${i}`)).providerReference);
    }
    expect(references.size).toBe(2000);
  });
});
