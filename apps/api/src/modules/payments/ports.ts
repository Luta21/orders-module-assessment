import type { Currency } from '@orders/shared';

// The outbound ports of the payment flow (design section 5). Application code depends on these
// types, never on a provider, so the simulator can be replaced by a real provider without touching
// the services.
//
// The port rule: every call through a port is made outside any database transaction and carries a
// key derived from one of our own row ids (attempt id, refund id), so a duplicate call has no
// extra effect at the provider.

/** The provider did not give a definite answer: it is down, or the call timed out. Safe to retry with the same key. */
export class ProviderUnavailable extends Error {
  constructor(message = 'the payment provider is unavailable') {
    super(message);
    this.name = 'ProviderUnavailable';
  }
}

export type PaymentProvider = {
  /**
   * Creates the provider's payment session for one attempt. `idempotencyKey` is the attempt id, so a
   * repeated call returns the same reference. Throws `ProviderUnavailable` when there is no answer.
   */
  createPayment(input: {
    idempotencyKey: string;
    amountMinor: number;
    currency: Currency;
  }): Promise<{ providerReference: string }>;
};

/** Definite answers only. "Already refunded" for a reused key is `succeeded`. */
export type RefundOutcome =
  { kind: 'succeeded'; providerRefundRef: string } | { kind: 'declined'; reason: string };

// Declared here with the other port; the simulator implements it in the refunds phase.
export type RefundProvider = {
  /** `idempotencyKey` is the refund id. A timeout or unknown outcome throws `ProviderUnavailable`; the caller retries with the same key. */
  refund(input: {
    idempotencyKey: string;
    providerReference: string;
    amountMinor: number;
    currency: Currency;
  }): Promise<RefundOutcome>;
};
