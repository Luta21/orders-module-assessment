import type { Currency } from '@orders/shared';
import {
  ProviderUnavailable,
  type RefundOutcome,
  type RefundProvider,
} from '../../src/modules/payments/ports.ts';

// The refund provider that tests give the worker in place of the simulator. A test says what each
// call answers, in order, and can hold a call open until it lets it go, which is how a test makes a
// provider slow or stuck without a timer. It has no clock and no network.
//
// One entry of the script is consumed per call, and every call is recorded, the failed, hung and
// remembered ones included, at the moment it is made. An entry is one of:
//   - a `RefundOutcome`: that definite answer;
//   - 'success': a definite success whose reference is derived from the key (`scripted_ref_<key>`);
//   - 'unavailable': a `ProviderUnavailable`, as a provider that is down or timed out would give;
//   - 'hang': the call stays pending until `release()` or `reset()`, which end it with a
//     `ProviderUnavailable` (an abandoned call is not an answer: a real provider that answers after
//     the caller gave up is simulated by the next call, not by the hung one).
// When the script is empty the default answers; it starts as 'success'.
//
// Memory per key, like a real provider's idempotency: a key that has once answered `succeeded`
// answers that same success, with the same reference, on every later call, whatever the script says
// ("already refunded" for a reused key is a success, design section 5). A declined or unavailable
// answer is not remembered. A remembered call still consumes its script entry.

export type ScriptStep = RefundOutcome | 'success' | 'unavailable' | 'hang';

export type ScriptedCall = {
  idempotencyKey: string;
  providerReference: string;
  amountMinor: number;
  currency: Currency;
};

type RefundInput = ScriptedCall;

export class ScriptedRefundProvider implements RefundProvider {
  /** Every call made, oldest first (copies, so the caller's object can change). */
  readonly calls: ScriptedCall[] = [];

  #script: ScriptStep[] = [];
  #default: ScriptStep = 'success';
  readonly #succeeded = new Map<string, RefundOutcome>();
  readonly #hung = new Set<(error: Error) => void>();

  /** Sets the answers of the next calls, one per call. It replaces an earlier script. */
  script(...steps: ScriptStep[]): void {
    this.#script = [...steps];
  }

  /** Sets what a call answers once the script is empty. */
  setDefault(step: ScriptStep): void {
    this.#default = step;
  }

  /** Ends every call that is hung now with `ProviderUnavailable`. Calls made later are not held. */
  release(): void {
    const hung = [...this.#hung];
    this.#hung.clear();
    for (const reject of hung) reject(new ProviderUnavailable('the held refund call was released'));
  }

  /** Forgets the script, the default, the memory and the calls, and releases hung calls. */
  reset(): void {
    this.release();
    this.#script = [];
    this.#default = 'success';
    this.#succeeded.clear();
    this.calls.length = 0;
  }

  refund(input: RefundInput): Promise<RefundOutcome> {
    this.calls.push({
      idempotencyKey: input.idempotencyKey,
      providerReference: input.providerReference,
      amountMinor: input.amountMinor,
      currency: input.currency,
    });
    const step = this.#script.shift() ?? this.#default;

    const remembered = this.#succeeded.get(input.idempotencyKey);
    if (remembered !== undefined) return Promise.resolve(remembered);

    if (step === 'unavailable') {
      return Promise.reject(new ProviderUnavailable('the scripted refund provider is unavailable'));
    }
    if (step === 'hang') {
      return new Promise<RefundOutcome>((_resolve, reject) => {
        this.#hung.add(reject);
      });
    }

    const outcome: RefundOutcome =
      step === 'success'
        ? { kind: 'succeeded', providerRefundRef: `scripted_ref_${input.idempotencyKey}` }
        : step;
    if (outcome.kind === 'succeeded') this.#succeeded.set(input.idempotencyKey, outcome);
    return Promise.resolve(outcome);
  }
}
