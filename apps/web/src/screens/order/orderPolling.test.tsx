import type { OrderDetailDto } from '@orders/shared';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockApi, renderApp } from '../../test/render.tsx';
import {
  ORDER_ID,
  T0,
  attempt,
  makeOrder,
  notification,
  paidOrder,
  refund,
} from './orderFixtures.ts';
import { decidePoll, pollMode } from './polling.ts';

// W4 (design sections 8 and 13): how often the Order screen looks at the order again, on fake
// timers. 2 s while an attempt is open, a refund is in progress or the email is queued; 15 s while
// pending with nothing in flight; none once settled; a Refresh button after about two minutes of
// fast polling; a look at `expiresAt` itself, repeated every 2 s until the server says something
// other than pending (and given up after 90 s); and no `pay` once the countdown reaches zero.
// `times` below are the milliseconds since the start of the test at which the server was asked.

const route = `/orders/${ORDER_ID}`;
const orderUrl = `GET /api/orders/${ORDER_ID}`;
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// Time moves in short steps, each in its own `act`: React renders and runs effects when an `act`
// ends, so one long step would let a whole minute of answers pile up unrendered and the next look
// would never be scheduled. The timers still fire at their exact times inside a step.
const STEP_MS = 100;
async function advance(ms: number) {
  for (let left = ms; left > 0 || ms === 0; left -= STEP_MS) {
    const step = Math.min(STEP_MS, left);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(step);
    });
    if (ms === 0) break;
  }
}

/** A fake server whose order the test changes, and which answers with its own clock (plus a skew). */
function serve(initial: OrderDetailDto, skewMs = 0) {
  const state = { order: initial };
  const times: number[] = [];
  mockApi({
    [orderUrl]: () => {
      times.push(Date.now() - T0);
      return { body: { ...state.order, serverNow: new Date(Date.now() + skewMs).toISOString() } };
    },
  });
  return { state, times };
}

async function openAt(initial: OrderDetailDto, skewMs = 0) {
  const server = serve(initial, skewMs);
  renderApp(route);
  await advance(0);
  expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
  return server;
}

const openAttempt = () =>
  makeOrder({ availableActions: ['pay'], attempts: [attempt({ status: 'initiated' })] });
const expiredOrder = () =>
  makeOrder({ paymentStatus: 'expired', orderStatus: 'cancelled', availableActions: [] });

describe('how often the order is read', () => {
  it('reads every 2 s while an attempt is open', async () => {
    const { times } = await openAt(openAttempt());
    expect(times).toEqual([0]);
    await advance(1999);
    expect(times).toEqual([0]);
    await advance(1);
    expect(times).toEqual([0, 2000]);
    await advance(4000);
    expect(times).toEqual([0, 2000, 4000, 6000]);
  });

  it('reads every 2 s while a refund is in progress', async () => {
    const { times } = await openAt(
      paidOrder({
        paymentStatus: 'refund_pending',
        availableActions: [],
        refunds: [refund({ status: 'requested' })],
      }),
    );
    await advance(6000);
    expect(times).toEqual([0, 2000, 4000, 6000]);
  });

  it('reads every 2 s while the confirmation email is queued', async () => {
    const { times } = await openAt(
      paidOrder({ notifications: [notification({ status: 'queued' })] }),
    );
    await advance(4000);
    expect(times).toEqual([0, 2000, 4000]);
  });

  it('reads every 15 s while pending with nothing in flight', async () => {
    const { times } = await openAt(makeOrder());
    await advance(14_999);
    expect(times).toEqual([0]);
    await advance(1);
    expect(times).toEqual([0, 15_000]);
    await advance(30_000);
    expect(times).toEqual([0, 15_000, 30_000, 45_000]);
  });

  it('reads every 15 s while a refund is flagged as unresolved, since only an operator ends it', async () => {
    const { times } = await openAt(
      paidOrder({
        paymentStatus: 'refund_pending',
        availableActions: [],
        refunds: [refund({ status: 'requested', unresolvedAt: iso(30_000) })],
        flags: {
          hasUnresolvedRefund: true,
          hasUnappliedPayment: false,
          hasIgnoredPaymentEvent: false,
        },
      }),
    );
    await advance(15_000);
    expect(times).toEqual([0, 15_000]);
  });

  it('slows down when the work is done by itself, and stops once everything is settled', async () => {
    const { state, times } = await openAt(openAttempt());
    await advance(2000);
    expect(times).toEqual([0, 2000]);

    // The payment goes through: the email is queued, which is still a reason to look every 2 s.
    state.order = paidOrder({ notifications: [notification({ status: 'queued' })] });
    await advance(2000);
    expect(times).toEqual([0, 2000, 4000]);
    await advance(2000);
    expect(times).toEqual([0, 2000, 4000, 6000]);

    // The email is sent: paid and sent is settled, so the next answer is the last.
    state.order = paidOrder();
    await advance(2000);
    expect(times).toEqual([0, 2000, 4000, 6000, 8000]);
    await advance(10 * 60_000);
    expect(times).toEqual([0, 2000, 4000, 6000, 8000]);
  });

  it('does not poll at all for a paid order whose email is sent', async () => {
    const { times } = await openAt(paidOrder());
    await advance(10 * 60_000);
    expect(times).toEqual([0]);
  });

  it('does not poll at all for an expired order', async () => {
    const { times } = await openAt(expiredOrder());
    await advance(10 * 60_000);
    expect(times).toEqual([0]);
  });
});

describe('the cap on fast polling', () => {
  it('stops after about two minutes, shows Refresh, and starts again when it is pressed', async () => {
    const { times } = await openAt(openAttempt());
    await advance(120_000);
    expect(times.at(-1)).toBe(120_000);
    expect(times).toHaveLength(61);

    expect(screen.getByText(/Updates are paused/)).toBeTruthy();
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    await advance(5 * 60_000);
    expect(times).toHaveLength(61);

    fireEvent.click(refresh);
    await advance(0);
    expect(times).toHaveLength(62);
    expect(screen.queryByText(/Updates are paused/)).toBeNull();
    await advance(4000);
    expect(times.slice(61)).toEqual([420_000, 422_000, 424_000]);
  });

  it('does not cap the slow poll of an order that is only waiting to be paid', async () => {
    const { times } = await openAt(makeOrder());
    await advance(5 * 60_000);
    expect(times).toHaveLength(21);
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
  });
});

describe('the deadline', () => {
  const closeToExpiry = () => makeOrder({ expiresAt: iso(20_000), availableActions: ['pay'] });

  it('looks at the order at expiresAt, then every 2 s until the server says it expired', async () => {
    const { state, times } = await openAt(closeToExpiry());
    await advance(15_000);
    // The 15 s look found 5 s left, so the next one is at the deadline itself, not 15 s later.
    expect(times).toEqual([0, 15_000]);
    await advance(5000);
    expect(times).toEqual([0, 15_000, 20_000]);

    // Still pending after the deadline: it is looked at every 2 s.
    await advance(4000);
    expect(times).toEqual([0, 15_000, 20_000, 22_000, 24_000]);
    // "Expired" is not claimed by the browser: the badge still says what the server said.
    expect(screen.queryByText('Expired')).toBeNull();

    // The server now says it expired: the next look (26 s) reads that and is the last.
    state.order = expiredOrder();
    await advance(4000);
    expect(times).toEqual([0, 15_000, 20_000, 22_000, 24_000, 26_000]);
    expect(screen.getByText('Expired')).toBeTruthy();

    await advance(5 * 60_000);
    expect(times).toHaveLength(6);
  });

  it('gives up 90 s after the deadline with "still processing", and Refresh asks again', async () => {
    const { times } = await openAt(closeToExpiry());
    await advance(110_000);
    expect(times.at(-1)).toBe(110_000);
    const total = times.length;
    expect(screen.getByText(/still processing/i)).toBeTruthy();

    await advance(5 * 60_000);
    expect(times).toHaveLength(total);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await advance(0);
    expect(times).toHaveLength(total + 1);
    await advance(2000);
    expect(times).toHaveLength(total + 2);
    expect(screen.queryByText(/still processing/i)).toBeNull();
  });

  it('stops offering to pay when the countdown reaches zero, without claiming the order expired', async () => {
    // The server still lists `pay` (as a stale answer would): the browser must not offer it.
    await openAt(makeOrder({ expiresAt: iso(5000), availableActions: ['pay'] }));
    expect(screen.getByRole('button', { name: 'Pay now' })).toBeTruthy();
    await advance(4000);
    expect(screen.getByRole('button', { name: 'Pay now' })).toBeTruthy();
    await advance(1000);
    expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
    expect(screen.getByText(/The time to pay has run out/)).toBeTruthy();
    expect(screen.queryByText('Expired')).toBeNull();
    expect(screen.getByText('Awaiting payment')).toBeTruthy();
  });

  it('does not offer the simulated bank once the countdown has reached zero', async () => {
    await openAt(
      makeOrder({ expiresAt: iso(3000), availableActions: ['pay'], attempts: [attempt()] }),
    );
    expect(screen.getByRole('button', { name: 'Approve payment' })).toBeTruthy();
    await advance(3000);
    expect(screen.queryByRole('button', { name: 'Approve payment' })).toBeNull();
  });
});

describe('the countdown', () => {
  it('counts down against the server clock, not the browser clock', async () => {
    // The server's clock is 30 s ahead of this browser's: 570 s are left, not 600.
    await openAt(makeOrder(), 30_000);
    expect(screen.getByText('9:30')).toBeTruthy();
    await advance(1000);
    expect(screen.getByText('9:29')).toBeTruthy();
  });

  it('is never announced, but a change of status is', async () => {
    const { state } = await openAt(openAttempt());
    const region = screen.getByRole('status');
    await advance(10_000);
    // Seconds have gone by and the countdown has moved: the live region has said nothing.
    expect(region.textContent).toBe('');

    state.order = paidOrder({ notifications: [notification({ status: 'queued' })] });
    await advance(2000);
    expect(screen.getByRole('status').textContent).toBe(
      'Payment status: Paid. Confirmation email: Queued.',
    );

    state.order = paidOrder();
    await advance(2000);
    expect(screen.getByRole('status').textContent).toBe('Confirmation email: Sent.');
  });
});

describe('the polling rules as plain functions', () => {
  it.each([
    ['open attempt', openAttempt(), 'fast'],
    ['pending, nothing in flight', makeOrder(), 'slow'],
    [
      'paid, email queued',
      paidOrder({ notifications: [notification({ status: 'queued' })] }),
      'fast',
    ],
    ['paid, email sent', paidOrder(), 'settled'],
    [
      'paid, email dead',
      paidOrder({ notifications: [notification({ status: 'dead' })] }),
      'settled',
    ],
    ['expired', expiredOrder(), 'settled'],
    [
      'refund in progress',
      paidOrder({ paymentStatus: 'refund_pending', refunds: [refund({ status: 'requested' })] }),
      'fast',
    ],
    [
      'refunded',
      paidOrder({
        paymentStatus: 'refunded',
        orderStatus: 'refunded',
        refunds: [refund({ status: 'succeeded' })],
      }),
      'settled',
    ],
  ] as const)('%s is %s', (_name, order, mode) => {
    expect(pollMode(order)).toBe(mode);
  });

  it('waits the shorter of the interval and the time left', () => {
    const order = makeOrder({ expiresAt: iso(4000) });
    const base = { order, offsetMs: 0, fastSinceMs: null, refreshedAtMs: null };
    const at = (nowMs: number) => decidePoll({ ...base, nowMs, anchorMs: nowMs });
    expect(at(T0)).toEqual({ kind: 'wait', delayMs: 4000 });
    expect(at(T0 + 3000)).toEqual({ kind: 'wait', delayMs: 1000 });
    expect(at(T0 + 4000)).toEqual({ kind: 'wait', delayMs: 2000 });
  });

  it('counts the interval from the answer, not from when the decision was made', () => {
    const order = paidOrder({ notifications: [notification({ status: 'queued' })] });
    const input = { order, offsetMs: 0, fastSinceMs: T0, refreshedAtMs: null, anchorMs: T0 };
    expect(decidePoll({ ...input, nowMs: T0 })).toEqual({ kind: 'wait', delayMs: 2000 });
    expect(decidePoll({ ...input, nowMs: T0 + 7 })).toEqual({ kind: 'wait', delayMs: 1993 });
  });

  it('applies the server offset to the deadline', () => {
    const order = makeOrder({ expiresAt: iso(10_000) });
    const base = { order, fastSinceMs: null, refreshedAtMs: null, nowMs: T0, anchorMs: T0 };
    expect(decidePoll({ ...base, offsetMs: 0 })).toEqual({ kind: 'wait', delayMs: 10_000 });
    expect(decidePoll({ ...base, offsetMs: 6000 })).toEqual({ kind: 'wait', delayMs: 4000 });
  });
});
