import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installShutdown } from './lifecycle.ts';

// A signal the test process does not otherwise use. `process.emit` calls the listeners
// without delivering a real signal to the vitest worker.
const SIGNAL = 'SIGUSR2';

function setup(overrides: Partial<Parameters<typeof installShutdown>[0]> = {}) {
  const order: string[] = [];
  const exit = vi.fn();
  const log = { info: vi.fn(), error: vi.fn() };
  const onDrain = vi.fn(() => {
    order.push('drain');
  });
  const close = vi.fn(async () => {
    order.push('close');
  });
  installShutdown({
    drainDelayMs: 3000,
    graceMs: 25_000,
    onDrain,
    close,
    log,
    exit,
    signals: [SIGNAL],
    ...overrides,
  });
  return { exit, log, onDrain, close, order };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  process.removeAllListeners(SIGNAL);
  vi.useRealTimers();
});

describe('installShutdown', () => {
  it('starts draining as soon as the signal arrives, before anything is closed', () => {
    const { onDrain, close, exit } = setup();
    process.emit(SIGNAL);
    expect(onDrain).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('closes only after the drain delay', async () => {
    const { close } = setup();
    process.emit(SIGNAL);
    await vi.advanceTimersByTimeAsync(2999);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('exits 0 after a close that resolved, in the order drain then close', async () => {
    const { exit, order } = setup();
    process.emit(SIGNAL);
    await vi.advanceTimersByTimeAsync(3000);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(order).toEqual(['drain', 'close']);
  });

  it('exits 1 and logs when close rejects', async () => {
    const failure = new Error('close failed');
    const { exit, log } = setup({
      close: async () => {
        throw failure;
      },
    });
    process.emit(SIGNAL);
    await vi.advanceTimersByTimeAsync(3000);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure }),
      expect.any(String),
    );
  });

  it('exits 1 when starting to drain throws, without closing', async () => {
    const { exit, close } = setup({
      onDrain: () => {
        throw new Error('drain failed');
      },
    });
    process.emit(SIGNAL);
    await vi.advanceTimersByTimeAsync(3000);
    expect(exit).toHaveBeenCalledWith(1);
    expect(close).not.toHaveBeenCalled();
  });

  it('exits 1 straight away on a second signal', async () => {
    const { exit, close, onDrain } = setup({ close: () => new Promise<void>(() => {}) });
    process.emit(SIGNAL);
    await vi.advanceTimersByTimeAsync(3000);
    expect(exit).not.toHaveBeenCalled();
    process.emit(SIGNAL);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(onDrain).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalledTimes(2);
  });

  it('exits 1 when close outlasts the grace period, and a late close does not exit again', async () => {
    let finishClose: () => void = () => {};
    const { exit } = setup({
      close: () =>
        new Promise<void>((resolve) => {
          finishClose = resolve;
        }),
    });
    process.emit(SIGNAL);
    await vi.advanceTimersByTimeAsync(24_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    finishClose();
    await vi.advanceTimersByTimeAsync(0);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('does not leave the grace timer running after a clean exit', async () => {
    const { exit } = setup();
    process.emit(SIGNAL);
    await vi.advanceTimersByTimeAsync(3000);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('listens for SIGTERM and SIGINT by default', () => {
    const before = { term: process.listeners('SIGTERM'), int: process.listeners('SIGINT') };
    installShutdown({
      drainDelayMs: 1,
      graceMs: 2,
      onDrain: () => {},
      close: async () => {},
      log: { info: () => {}, error: () => {} },
      exit: () => {},
    });
    const added = [
      ...process.listeners('SIGTERM').filter((l) => !before.term.includes(l)),
      ...process.listeners('SIGINT').filter((l) => !before.int.includes(l)),
    ];
    expect(process.listeners('SIGTERM')).toHaveLength(before.term.length + 1);
    expect(process.listeners('SIGINT')).toHaveLength(before.int.length + 1);
    process.removeListener('SIGTERM', added[0] as () => void);
    process.removeListener('SIGINT', added[1] as () => void);
  });
});
