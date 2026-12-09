import { createHash } from 'node:crypto';
import type { Currency } from '@orders/shared';
import type { PaymentProvider } from '../payments/ports.ts';

// The simulated payment provider (design section 5, call C12). It stands in for a real provider's
// "create a payment" call. This module belongs to the simulator, which production deletes together
// with the rest of `modules/simulator`.
//
// The reference is derived from the idempotency key, so the call is idempotent the way a real
// provider's is: the same key always gives the same reference, and two keys do not collide in
// practice (24 hex digits are 96 bits of a SHA-256). It keeps no state and cannot fail.
export class SimulatedPaymentProvider implements PaymentProvider {
  createPayment(input: {
    idempotencyKey: string;
    amountMinor: number;
    currency: Currency;
  }): Promise<{ providerReference: string }> {
    const digest = createHash('sha256').update(input.idempotencyKey).digest('hex');
    return Promise.resolve({ providerReference: `sim_pay_${digest.slice(0, 24)}` });
  }
}
