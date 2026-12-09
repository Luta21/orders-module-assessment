import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { ScriptedRefundProvider } from '../../../test/support/refundProvider.ts';
import { ProviderUnavailable, type RefundOutcome } from '../payments/ports.ts';
import { SimulatedRefundProvider } from './refundProvider.ts';

// The simulated refund provider (design section 5, port `RefundProvider`; call C12, test double of
// requirement R18) and the scripted provider that the refund tests use in its place. The
// simulator keeps no state: the mode is read on every call, so it can change without a restart.

type Mode = 'success' | 'decline' | 'timeout';

const KEY = '5b1c3f0e-6a52-4d5e-9d2b-0a1f9c7e8d11';
const OTHER_KEY = '5b1c3f0e-6a52-4d5e-9d2b-0a1f9c7e8d12';

// What a promise has done once its pending microtasks have run and the event loop has turned once:
// it settled one way or the other, or it is still pending. A test of a held call asserts on this, so
// a call that is wrongly never released fails with a plain assertion instead of waiting for the
// test timeout.
async function stateOf(promise: Promise<unknown>): Promise<'pending' | 'resolved' | 'rejected'> {
  return Promise.race([
    promise.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    ),
    nextTurn().then(() => 'pending' as const),
  ]);
}

const input = (idempotencyKey = KEY) => ({
  idempotencyKey,
  providerReference: 'sim_pay_000000000000000000000000',
  amountMinor: 4321,
  currency: 'GBP' as const,
});

describe('SimulatedRefundProvider in success mode', () => {
  const provider = new SimulatedRefundProvider({ mode: () => 'success' });

  it('succeeds with a reference of the form sim_ref_ and 24 lower-case hex digits', async () => {
    const outcome = await provider.refund(input());
    expect(outcome.kind).toBe('succeeded');
    if (outcome.kind !== 'succeeded') return;
    expect(outcome.providerRefundRef).toMatch(/^sim_ref_[0-9a-f]{24}$/);
  });

  it('derives the reference from the first 24 hex digits of the SHA-256 of the key', async () => {
    // Written out here, not taken from the code under test, so a change of the derivation shows.
    const expected = createHash('sha256').update(KEY).digest('hex').slice(0, 24);
    expect(await provider.refund(input())).toEqual({
      kind: 'succeeded',
      providerRefundRef: `sim_ref_${expected}`,
    });
  });

  it('answers a repeated call with the same key by the same reference', async () => {
    const first = await provider.refund(input());
    const second = await provider.refund(input());
    expect(second).toEqual(first);
  });

  it('gives two different keys two different references', async () => {
    const a = await provider.refund(input(KEY));
    const b = await provider.refund(input(OTHER_KEY));
    expect(a).not.toEqual(b);
  });

  it('depends on the key alone, not on the amount, the currency or the payment reference', async () => {
    const a = await provider.refund({
      idempotencyKey: KEY,
      providerReference: 'sim_pay_aaaaaaaaaaaaaaaaaaaaaaaa',
      amountMinor: 1,
      currency: 'GBP',
    });
    const b = await provider.refund({
      idempotencyKey: KEY,
      providerReference: 'sim_pay_bbbbbbbbbbbbbbbbbbbbbbbb',
      amountMinor: 99,
      currency: 'EUR',
    });
    expect(a).toEqual(b);
  });

  it('answers many different keys without a collision', async () => {
    const references = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const outcome = await provider.refund(input(`refund-${i}`));
      if (outcome.kind === 'succeeded') references.add(outcome.providerRefundRef);
    }
    expect(references.size).toBe(2000);
  });
});

describe('SimulatedRefundProvider in decline mode', () => {
  const provider = new SimulatedRefundProvider({ mode: () => 'decline' });

  it('answers a definite decline with the reason declined_by_simulator', async () => {
    expect(await provider.refund(input())).toEqual({
      kind: 'declined',
      reason: 'declined_by_simulator',
    });
  });

  it('declines every key and every amount alike', async () => {
    const a = await provider.refund(input(KEY));
    const b = await provider.refund({ ...input(OTHER_KEY), amountMinor: 1, currency: 'EUR' });
    expect(a).toEqual(b);
  });
});

describe('SimulatedRefundProvider in timeout mode', () => {
  const provider = new SimulatedRefundProvider({ mode: () => 'timeout' });

  it('rejects with ProviderUnavailable, the port’s way to say there was no answer', async () => {
    await expect(provider.refund(input())).rejects.toBeInstanceOf(ProviderUnavailable);
    await expect(provider.refund(input())).rejects.toMatchObject({ name: 'ProviderUnavailable' });
  });

  it('returns a rejected promise and does not throw at the call', async () => {
    // A caller that has not yet attached its handler must not see a synchronous exception.
    let pending: Promise<RefundOutcome> | undefined;
    expect(() => {
      pending = provider.refund(input());
    }).not.toThrow();
    await expect(pending).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it('says nothing about the key or the amount in its message', async () => {
    const error: unknown = await provider.refund(input()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const { message } = error as Error;
    expect(message).not.toContain(KEY);
    expect(message).not.toContain('4321');
  });
});

describe('SimulatedRefundProvider reading its mode', () => {
  it('reads the mode on every call, so a change takes effect without a restart', async () => {
    let mode: Mode = 'success';
    const provider = new SimulatedRefundProvider({ mode: () => mode });

    expect((await provider.refund(input())).kind).toBe('succeeded');
    mode = 'decline';
    expect((await provider.refund(input())).kind).toBe('declined');
    mode = 'timeout';
    await expect(provider.refund(input())).rejects.toBeInstanceOf(ProviderUnavailable);
    mode = 'success';
    expect((await provider.refund(input())).kind).toBe('succeeded');
  });

  it('reads it exactly once per call, and not at construction', async () => {
    let reads = 0;
    const provider = new SimulatedRefundProvider({
      mode: () => {
        reads += 1;
        return 'success';
      },
    });
    expect(reads).toBe(0);
    await provider.refund(input());
    expect(reads).toBe(1);
    await provider.refund(input());
    await provider.refund(input());
    expect(reads).toBe(3);
  });

  it('keeps no state between calls: a decline does not make a later success decline', async () => {
    const modes: Mode[] = ['decline', 'timeout', 'success'];
    const provider = new SimulatedRefundProvider({ mode: () => modes.shift() ?? 'success' });
    expect((await provider.refund(input())).kind).toBe('declined');
    await expect(provider.refund(input())).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(await provider.refund(input())).toEqual({
      kind: 'succeeded',
      providerRefundRef: `sim_ref_${createHash('sha256').update(KEY).digest('hex').slice(0, 24)}`,
    });
  });

  it('refuses a mode it does not know with a plain error, not with an answer', async () => {
    // The configuration validates the mode, so this is a programming error: it must not look like
    // a provider outage (which the worker would retry for hours) or like a success.
    const provider = new SimulatedRefundProvider({ mode: () => 'explode' as Mode });
    const error: unknown = await provider.refund(input()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ProviderUnavailable);
  });
});

// The scripted provider is a test double that the proofs of the refund worker rely on, so its own
// behaviour is pinned here.
describe('ScriptedRefundProvider', () => {
  const ok = (ref: string): RefundOutcome => ({ kind: 'succeeded', providerRefundRef: ref });
  const declined = (reason: string): RefundOutcome => ({ kind: 'declined', reason });

  it('succeeds by default, with a reference derived from the key', async () => {
    const provider = new ScriptedRefundProvider();
    expect(await provider.refund(input(KEY))).toEqual({
      kind: 'succeeded',
      providerRefundRef: `scripted_ref_${KEY}`,
    });
    expect(await provider.refund(input(OTHER_KEY))).toEqual({
      kind: 'succeeded',
      providerRefundRef: `scripted_ref_${OTHER_KEY}`,
    });
  });

  it('consumes one scripted entry per call, in order, then repeats the default', async () => {
    const provider = new ScriptedRefundProvider();
    provider.script('unavailable', declined('card_closed'), ok('ref_fixed'), 'success');

    await expect(provider.refund(input('k1'))).rejects.toBeInstanceOf(ProviderUnavailable);
    expect(await provider.refund(input('k2'))).toEqual(declined('card_closed'));
    expect(await provider.refund(input('k3'))).toEqual(ok('ref_fixed'));
    expect(await provider.refund(input('k4'))).toEqual(ok('scripted_ref_k4'));
    // The script is empty: the initial default, a success, answers from here on.
    expect(await provider.refund(input('k5'))).toEqual(ok('scripted_ref_k5'));
    expect(await provider.refund(input('k6'))).toEqual(ok('scripted_ref_k6'));
  });

  it('replaces an earlier script when script is called again', async () => {
    const provider = new ScriptedRefundProvider();
    provider.script('unavailable', 'unavailable');
    provider.script(declined('second'));
    expect(await provider.refund(input('k1'))).toEqual(declined('second'));
    expect(await provider.refund(input('k2'))).toEqual(ok('scripted_ref_k2'));
  });

  it('repeats the default set by setDefault once the script is empty', async () => {
    const provider = new ScriptedRefundProvider();
    provider.setDefault('unavailable');
    provider.script(ok('ref_first'));

    expect(await provider.refund(input('k1'))).toEqual(ok('ref_first'));
    await expect(provider.refund(input('k2'))).rejects.toBeInstanceOf(ProviderUnavailable);
    await expect(provider.refund(input('k3'))).rejects.toBeInstanceOf(ProviderUnavailable);

    provider.setDefault(declined('always'));
    expect(await provider.refund(input('k4'))).toEqual(declined('always'));
    expect(await provider.refund(input('k5'))).toEqual(declined('always'));

    provider.setDefault('success');
    expect(await provider.refund(input('k6'))).toEqual(ok('scripted_ref_k6'));
  });

  describe('memory per key', () => {
    it('answers a key that once succeeded with the same success on every later call', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script(ok('ref_one'), 'unavailable', declined('ignored'));

      expect(await provider.refund(input(KEY))).toEqual(ok('ref_one'));
      // Whatever the script says now, "already refunded" is a success with the same reference.
      expect(await provider.refund(input(KEY))).toEqual(ok('ref_one'));
      expect(await provider.refund(input(KEY))).toEqual(ok('ref_one'));
    });

    it('still consumes one scripted entry per call, so a remembered call does not shift the script', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script(ok('ref_one'), 'unavailable', declined('third'));

      await provider.refund(input(KEY)); // consumes ok('ref_one')
      await provider.refund(input(KEY)); // remembered: consumes 'unavailable'
      expect(await provider.refund(input(OTHER_KEY))).toEqual(declined('third'));
    });

    it('does not carry the success over to another key', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script(ok('ref_one'), 'unavailable');
      await provider.refund(input(KEY));
      await expect(provider.refund(input(OTHER_KEY))).rejects.toBeInstanceOf(ProviderUnavailable);
    });

    it('does not remember a decline or an outage: the next call for the key follows the script', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script(declined('no'), 'unavailable', ok('ref_late'));
      expect(await provider.refund(input(KEY))).toEqual(declined('no'));
      await expect(provider.refund(input(KEY))).rejects.toBeInstanceOf(ProviderUnavailable);
      expect(await provider.refund(input(KEY))).toEqual(ok('ref_late'));
      // And now it is remembered.
      provider.setDefault('unavailable');
      expect(await provider.refund(input(KEY))).toEqual(ok('ref_late'));
    });

    it('answers a remembered key at once even when the script says hang', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script(ok('ref_one'), 'hang');
      await provider.refund(input(KEY));
      expect(await provider.refund(input(KEY))).toEqual(ok('ref_one'));
    });
  });

  describe('hang and release', () => {
    it('keeps a hung call pending until release, then rejects it with ProviderUnavailable', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script('hang');

      const call = provider.refund(input(KEY));
      expect(await stateOf(call)).toBe('pending');
      expect(await stateOf(call)).toBe('pending');
      expect(provider.calls).toHaveLength(1);

      provider.release();
      expect(await stateOf(call)).toBe('rejected');
      await expect(call).rejects.toBeInstanceOf(ProviderUnavailable);
    });

    it('rejects every hung call on release, with the outage error and never an answer', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script('hang', 'hang');
      const first = provider.refund(input('k1'));
      const second = provider.refund(input('k2'));
      expect(await stateOf(first)).toBe('pending');
      expect(await stateOf(second)).toBe('pending');
      provider.release();
      expect(await stateOf(first)).toBe('rejected');
      expect(await stateOf(second)).toBe('rejected');
      await expect(first).rejects.toBeInstanceOf(ProviderUnavailable);
      await expect(second).rejects.toBeInstanceOf(ProviderUnavailable);
    });

    it('lets a later call hang again after a release, and answer once the script moves on', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script('hang', 'hang', ok('ref_after'));
      const first = provider.refund(input('k1'));
      provider.release();
      expect(await stateOf(first)).toBe('rejected');
      await expect(first).rejects.toBeInstanceOf(ProviderUnavailable);

      const second = provider.refund(input('k2'));
      expect(await stateOf(second)).toBe('pending');
      provider.release();
      expect(await stateOf(second)).toBe('rejected');

      expect(await provider.refund(input('k3'))).toEqual(ok('ref_after'));
    });

    it('does nothing on release when no call is hung', async () => {
      const provider = new ScriptedRefundProvider();
      provider.release();
      expect(await provider.refund(input(KEY))).toEqual(ok(`scripted_ref_${KEY}`));
    });

    it('can hang by default', async () => {
      const provider = new ScriptedRefundProvider();
      provider.setDefault('hang');
      const first = provider.refund(input('k1'));
      const second = provider.refund(input('k2'));
      expect(await stateOf(first)).toBe('pending');
      expect(await stateOf(second)).toBe('pending');
      provider.release();
      expect(await stateOf(first)).toBe('rejected');
      expect(await stateOf(second)).toBe('rejected');
    });
  });

  describe('calls', () => {
    it('records every call, failed, declined, hung and remembered ones included, in order', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script('unavailable', declined('no'), 'hang', ok('ref_one'), 'unavailable');

      await provider.refund(input('k1')).catch(() => undefined);
      await provider.refund({ ...input('k2'), amountMinor: 10, currency: 'EUR' });
      const hung = provider.refund(input('k3'));
      expect(await stateOf(hung)).toBe('pending');
      await provider.refund(input('k4'));
      await provider.refund(input('k4'));

      expect(provider.calls.map((call) => call.idempotencyKey)).toEqual([
        'k1',
        'k2',
        'k3',
        'k4',
        'k4',
      ]);
      expect(provider.calls[1]).toEqual({
        idempotencyKey: 'k2',
        providerReference: 'sim_pay_000000000000000000000000',
        amountMinor: 10,
        currency: 'EUR',
      });

      provider.release();
      expect(await stateOf(hung)).toBe('rejected');
    });

    it('records the call at the moment it is made, before any answer', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script('hang');
      const pending = provider.refund(input(KEY));
      expect(provider.calls).toHaveLength(1);
      provider.release();
      expect(await stateOf(pending)).toBe('rejected');
    });

    it('keeps a copy: changing the object that was passed in does not change the record', async () => {
      const provider = new ScriptedRefundProvider();
      const passed = input(KEY);
      await provider.refund(passed);
      passed.amountMinor = 1;
      passed.idempotencyKey = 'changed';
      expect(provider.calls[0]).toMatchObject({ idempotencyKey: KEY, amountMinor: 4321 });
    });
  });

  describe('reset', () => {
    it('forgets the calls, the script, the default and the memory, and releases hung calls', async () => {
      const provider = new ScriptedRefundProvider();
      provider.script(ok('ref_one'), 'hang', declined('left over'));
      provider.setDefault('unavailable');
      await provider.refund(input(KEY));
      const hung = provider.refund(input(OTHER_KEY));
      expect(await stateOf(hung)).toBe('pending');

      provider.reset();
      expect(await stateOf(hung)).toBe('rejected');
      await expect(hung).rejects.toBeInstanceOf(ProviderUnavailable);
      expect(provider.calls).toHaveLength(0);

      // The script is gone, the default is a success again, and the key is no longer remembered.
      expect(await provider.refund(input(KEY))).toEqual(ok(`scripted_ref_${KEY}`));
      expect(await provider.refund(input(OTHER_KEY))).toEqual(ok(`scripted_ref_${OTHER_KEY}`));
    });
  });
});
