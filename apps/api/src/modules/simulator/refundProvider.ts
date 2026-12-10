import { createHash } from 'node:crypto';
import type { Currency } from '@orders/shared';
import type { Config } from '../../config/index.ts';
import { ProviderUnavailable, type RefundOutcome, type RefundProvider } from '../payments/ports.ts';

// The simulated refund provider (design section 5, call C12, requirement R18). It stands in for a
// real provider's "refund this payment" call. This module belongs to the simulator, which
// production deletes together with the rest of `modules/simulator`.
//
// The mode is a function that is called on every call, never cached, so whatever supplies it can
// change between two calls (a test changes a variable; the worker passes the value it loaded from
// `REFUND_SIMULATOR_MODE` at start):
//   - success: a definite success. The reference is derived from the idempotency key, so the call
//     is idempotent the way a real provider's is: the same key always gives the same reference
//     (24 hex digits are 96 bits of a SHA-256, so two keys do not collide in practice).
//   - decline: a definite decline with a fixed reason.
//   - timeout: no answer before the timeout. The port's contract is that this is thrown, never
//     returned, so the call is rejected with `ProviderUnavailable` at once rather than after a
//     real wait; the refund handler bounds every call with its own timer as well, so a provider
//     that never answers is cut too.
// It keeps no state, so a decline or a timeout never changes what a later call answers.
export type RefundSimulatorMode = Config['refundSimulatorMode'];

export class SimulatedRefundProvider implements RefundProvider {
  readonly #mode: () => RefundSimulatorMode;

  constructor(options: { mode: () => RefundSimulatorMode }) {
    this.#mode = options.mode;
  }

  refund(input: {
    idempotencyKey: string;
    providerReference: string;
    amountMinor: number;
    currency: Currency;
  }): Promise<RefundOutcome> {
    const mode = this.#mode();
    switch (mode) {
      case 'success': {
        const digest = createHash('sha256').update(input.idempotencyKey).digest('hex');
        return Promise.resolve({
          kind: 'succeeded',
          providerRefundRef: `sim_ref_${digest.slice(0, 24)}`,
        });
      }
      case 'decline':
        return Promise.resolve({ kind: 'declined', reason: 'declined_by_simulator' });
      case 'timeout':
        return Promise.reject(new ProviderUnavailable('the simulated refund provider timed out'));
      default: {
        // The configuration validates the mode, so this is a programming error. It is a plain
        // error and not `ProviderUnavailable`: an outage is retried for hours, a bug is not.
        const unknown: never = mode;
        return Promise.reject(new Error(`unknown refund simulator mode: ${String(unknown)}`));
      }
    }
  }
}
