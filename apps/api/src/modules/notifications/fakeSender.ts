import type { EmailMessage, EmailSender } from './ports.ts';

/**
 * The sender that tests give the handler in place of SMTP. It records every message it was given,
 * fails when it is told to (`failNext`, `failAlways`), and can hold a call open until the test
 * lets it go (`hangUntilReleased`), which is how a test makes a send slow or stuck without a
 * timer. It has no clock and no network.
 *
 * An outcome is decided in this order, after any hang: a pending `failNext` count, then
 * `failAlways`, then success.
 */
export class FakeEmailSender implements EmailSender {
  /** Every message sent successfully, oldest first (copies, so the caller's object can change). */
  readonly sent: EmailMessage[] = [];
  /** How many times `send` was called, failed calls and calls still in flight included. */
  calls = 0;

  #failuresLeft = 0;
  #failNextError: unknown;
  #alwaysFailWith: { error: unknown } | undefined;
  #hang: { gate: Promise<void>; open(): void; enter(): void } | undefined;
  // Bumped by reset(): a call that was in flight then finishes without recording anything.
  #epoch = 0;

  /** The next `count` sends throw `error`. A later call replaces the count and the error. */
  failNext(count: number, error: unknown): void {
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`failNext needs a whole number of failures, got ${String(count)}`);
    }
    this.#failuresLeft = count;
    this.#failNextError = error;
  }

  /** Every send throws `error` until `reset()`. A pending `failNext` count still goes first. */
  failAlways(error: unknown): void {
    this.#alwaysFailWith = { error };
  }

  /**
   * Holds every call made from now until `release()`: it stays pending, and `entered` resolves
   * when the first call has reached the hold. After the release the held calls carry on (they can
   * still fail or succeed as set) and new calls are not held. Only one hang can be set at a time.
   */
  hangUntilReleased(): { release(): void; entered: Promise<void> } {
    if (this.#hang !== undefined) {
      throw new Error('a hang is already set: release it or reset() first');
    }
    let open!: () => void;
    let enter!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const hang = { gate, open, enter };
    this.#hang = hang;
    return {
      entered,
      release: () => {
        if (this.#hang === hang) this.#hang = undefined;
        open();
      },
    };
  }

  /** Forgets everything, and lets any held call go (it records nothing). */
  reset(): void {
    this.#epoch += 1;
    this.sent.length = 0;
    this.calls = 0;
    this.#failuresLeft = 0;
    this.#failNextError = undefined;
    this.#alwaysFailWith = undefined;
    this.#hang?.open();
    this.#hang = undefined;
  }

  async send(message: EmailMessage): Promise<void> {
    const epoch = this.#epoch;
    this.calls += 1;
    const hang = this.#hang;
    if (hang !== undefined) {
      hang.enter();
      await hang.gate;
    }
    if (epoch !== this.#epoch) return;
    if (this.#failuresLeft > 0) {
      this.#failuresLeft -= 1;
      throw this.#failNextError;
    }
    if (this.#alwaysFailWith !== undefined) throw this.#alwaysFailWith.error;
    this.sent.push({ ...message });
  }
}
