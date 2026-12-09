import { describe, expect, it } from 'vitest';
import { FakeEmailSender } from './fakeSender.ts';
import type { EmailMessage } from './ports.ts';

// The fake sender is what every handler test uses in place of SMTP, so its own behaviour is
// pinned here: it records what it was given, fails exactly as often as it was told to, counts a
// failed call as a call, and can hold a call open until the test says so.

function message(n: number): EmailMessage {
  return {
    to: `customer${String(n)}@example.com`,
    from: 'orders@example.com',
    messageId: `<order-confirmation-${String(n)}@orders.local>`,
    subject: `Order ORD-${String(100000 + n)} confirmed`,
    text: `text ${String(n)}`,
    html: `<p>html ${String(n)}</p>`,
  };
}

/** Lets every already-queued promise reaction and one macrotask run, so "still pending" is a fact. */
const settleQueue = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Waits for a promise that must settle, and fails with a message that says which one did not
 * (instead of leaving the test to the runner's timeout). Only ever used on a promise the code under
 * test is meant to settle: a call that was held and then released, or `entered`.
 */
async function soon<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not settle within 1 s`)), 1000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const smtp550 = Object.assign(new Error('refused'), { code: 'EENVELOPE', responseCode: 550 });

describe('FakeEmailSender: recording', () => {
  it('starts empty', () => {
    const sender = new FakeEmailSender();
    expect(sender.sent).toEqual([]);
    expect(sender.calls).toBe(0);
  });

  it('records every message it sends, in order', async () => {
    const sender = new FakeEmailSender();
    await sender.send(message(1));
    await sender.send(message(2));
    await sender.send(message(3));
    expect(sender.sent).toEqual([message(1), message(2), message(3)]);
    expect(sender.calls).toBe(3);
  });

  it('records a copy, so a later change to the caller’s object does not rewrite history', async () => {
    const sender = new FakeEmailSender();
    const original = message(1);
    await sender.send(original);
    original.subject = 'changed afterwards';
    expect(sender.sent[0]?.subject).toBe('Order ORD-100001 confirmed');
  });

  it('records the same message twice when it is sent twice (it does not deduplicate)', async () => {
    const sender = new FakeEmailSender();
    await sender.send(message(1));
    await sender.send(message(1));
    expect(sender.sent).toHaveLength(2);
  });
});

describe('FakeEmailSender: failNext', () => {
  it('throws the given error for the next two sends and then succeeds', async () => {
    const sender = new FakeEmailSender();
    sender.failNext(2, smtp550);
    await expect(sender.send(message(1))).rejects.toBe(smtp550);
    await expect(sender.send(message(2))).rejects.toBe(smtp550);
    await expect(sender.send(message(3))).resolves.toBeUndefined();
    expect(sender.sent).toEqual([message(3)]);
  });

  it('fails exactly once for a count of one, and not at all for a count of zero', async () => {
    const once = new FakeEmailSender();
    once.failNext(1, smtp550);
    await expect(once.send(message(1))).rejects.toBe(smtp550);
    await expect(once.send(message(2))).resolves.toBeUndefined();

    const none = new FakeEmailSender();
    none.failNext(0, smtp550);
    await expect(none.send(message(1))).resolves.toBeUndefined();
  });

  it('throws what it was given, whatever that is', async () => {
    const sender = new FakeEmailSender();
    sender.failNext(1, 'a plain string');
    await expect(sender.send(message(1))).rejects.toBe('a plain string');
  });

  it('replaces an earlier count instead of adding to it', async () => {
    const sender = new FakeEmailSender();
    sender.failNext(5, smtp550);
    const other = new Error('other');
    sender.failNext(1, other);
    await expect(sender.send(message(1))).rejects.toBe(other);
    await expect(sender.send(message(2))).resolves.toBeUndefined();
  });

  it.each([-1, 1.5, Number.NaN, Infinity])('refuses a count of %j', (count) => {
    expect(() => new FakeEmailSender().failNext(count, smtp550)).toThrow(RangeError);
  });
});

describe('FakeEmailSender: failAlways', () => {
  it('fails every send, and records none', async () => {
    const sender = new FakeEmailSender();
    sender.failAlways(smtp550);
    for (let i = 1; i <= 4; i += 1) {
      await expect(sender.send(message(i))).rejects.toBe(smtp550);
    }
    expect(sender.sent).toEqual([]);
    expect(sender.calls).toBe(4);
  });

  it('lets a pending failNext count run first, with its own error', async () => {
    const sender = new FakeEmailSender();
    const first = new Error('first');
    sender.failAlways(smtp550);
    sender.failNext(1, first);
    await expect(sender.send(message(1))).rejects.toBe(first);
    await expect(sender.send(message(2))).rejects.toBe(smtp550);
  });
});

describe('FakeEmailSender: calls', () => {
  it('counts a failed call as a call', async () => {
    const sender = new FakeEmailSender();
    sender.failNext(2, smtp550);
    await sender.send(message(1)).catch(() => undefined);
    expect(sender.calls).toBe(1);
    await sender.send(message(2)).catch(() => undefined);
    await sender.send(message(3));
    expect(sender.calls).toBe(3);
    expect(sender.sent).toHaveLength(1);
  });

  it('counts a call as soon as it is made, before it finishes', async () => {
    const sender = new FakeEmailSender();
    const hold = sender.hangUntilReleased();
    const pending = sender.send(message(1));
    expect(sender.calls).toBe(1);
    hold.release();
    await soon(pending, 'the released call');
  });
});

describe('FakeEmailSender: hangUntilReleased', () => {
  it('leaves the call pending until released, then completes it and records the message', async () => {
    const sender = new FakeEmailSender();
    const hold = sender.hangUntilReleased();
    let settled = false;
    const call = sender.send(message(1)).finally(() => {
      settled = true;
    });

    await soon(hold.entered, 'entered');
    await settleQueue();
    expect(settled).toBe(false);
    expect(sender.sent).toEqual([]);

    hold.release();
    await soon(call, 'the released call');
    expect(settled).toBe(true);
    expect(sender.sent).toEqual([message(1)]);
  });

  it('resolves `entered` only once a call has reached the hang', async () => {
    const sender = new FakeEmailSender();
    const hold = sender.hangUntilReleased();
    let entered = false;
    void hold.entered.then(() => {
      entered = true;
    });

    await settleQueue();
    expect(entered).toBe(false);

    const call = sender.send(message(1));
    await soon(hold.entered, 'entered');
    expect(entered).toBe(true);
    hold.release();
    await soon(call, 'the released call');
  });

  it('holds every call made before the release, and none after it', async () => {
    const sender = new FakeEmailSender();
    const hold = sender.hangUntilReleased();
    const settled: number[] = [];
    const first = sender.send(message(1)).then(() => settled.push(1));
    const second = sender.send(message(2)).then(() => settled.push(2));
    await soon(hold.entered, 'entered');
    await settleQueue();
    expect(settled).toEqual([]);

    hold.release();
    await soon(Promise.all([first, second]), 'the released calls');
    expect(settled).toHaveLength(2);

    // after the release a new call goes straight through
    await sender.send(message(3));
    expect(sender.sent).toHaveLength(3);
  });

  it('lets a released call fail if a failure was set meanwhile', async () => {
    const sender = new FakeEmailSender();
    const hold = sender.hangUntilReleased();
    const call = sender.send(message(1));
    await soon(hold.entered, 'entered');
    sender.failNext(1, smtp550);
    hold.release();
    await expect(soon(call, 'the released call')).rejects.toBe(smtp550);
    expect(sender.sent).toEqual([]);
  });

  it('is safe to release twice', async () => {
    const sender = new FakeEmailSender();
    const hold = sender.hangUntilReleased();
    const call = sender.send(message(1));
    hold.release();
    hold.release();
    await soon(call, 'the released call');
    expect(sender.sent).toHaveLength(1);
  });

  it('allows a new hang once the last one was released', async () => {
    const sender = new FakeEmailSender();
    sender.hangUntilReleased().release();
    const second = sender.hangUntilReleased();
    const call = sender.send(message(1));
    await soon(second.entered, 'entered');
    expect(sender.sent).toEqual([]);
    second.release();
    await soon(call, 'the released call');
    expect(sender.sent).toEqual([message(1)]);
  });

  it('refuses a second hang while one is still set', () => {
    const sender = new FakeEmailSender();
    sender.hangUntilReleased();
    expect(() => sender.hangUntilReleased()).toThrow(/already/);
  });
});

describe('FakeEmailSender: reset', () => {
  it('clears the record, the count, the failures and the hang', async () => {
    const sender = new FakeEmailSender();
    await sender.send(message(1));
    sender.failNext(3, smtp550);
    sender.failAlways(smtp550);
    const hold = sender.hangUntilReleased();
    const stuck = sender.send(message(2));
    await soon(hold.entered, 'entered');

    sender.reset();
    await soon(stuck, 'the call held at reset'); // reset lets a call that was held go, so nothing is left dangling

    expect(sender.sent).toEqual([]);
    expect(sender.calls).toBe(0);

    // no failure and no hang is left: the next call succeeds at once
    await sender.send(message(3));
    expect(sender.sent).toEqual([message(3)]);
    expect(sender.calls).toBe(1);
  });

  it('allows a new hang after a reset', () => {
    const sender = new FakeEmailSender();
    sender.hangUntilReleased();
    sender.reset();
    expect(() => sender.hangUntilReleased()).not.toThrow();
  });
});
