import { readFileSync } from 'node:fs';
import { ATTEMPT_STATUSES, PAYMENT_STATUSES } from '@orders/shared';
import type { AttemptStatus, Currency, PaymentStatus } from '@orders/shared';
import { describe, expect, it } from 'vitest';
import {
  ORDER_STATUS_BY_PAYMENT,
  TRANSITIONS,
  TRANSITION_EVENTS,
  availableActions,
  decidePaymentEvent,
  nextPaymentStatus,
} from './transitions.ts';
import type { PaymentDecision, TransitionEvent } from './transitions.ts';

// U5 (design section 13): the payment-state transition table, the payment-event decision of design
// section 7 ("Payment outcome procedure") and the available actions. Pure functions, no database.

describe('U5: the transition table', () => {
  const EXPECTED: Record<TransitionEvent, Partial<Record<PaymentStatus, PaymentStatus>>> = {
    payment_applied: { pending: 'paid' },
    expire: { pending: 'expired' },
    refund_requested: { paid: 'refund_pending' },
    refund_succeeded: { refund_pending: 'refunded' },
    refund_declined: { refund_pending: 'paid' },
    refund_unresolved: { refund_pending: 'refund_pending' },
  };

  it('has the six events of the design', () => {
    expect([...TRANSITION_EVENTS].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(
    PAYMENT_STATUSES.flatMap((from) => TRANSITION_EVENTS.map((event) => [from, event] as const)),
  )('%s on %s', (from, event) => {
    expect(nextPaymentStatus(from, event)).toBe(EXPECTED[event][from] ?? null);
  });

  it('lists exactly the six transitions, each once', () => {
    expect(TRANSITIONS).toHaveLength(6);
    const keys = TRANSITIONS.map((t) => `${t.from}/${t.event}`);
    expect(new Set(keys).size).toBe(6);
    for (const t of TRANSITIONS) expect(EXPECTED[t.event][t.from]).toBe(t.to);
  });

  it('never reverts an unresolved refund to paid (call C18)', () => {
    expect(nextPaymentStatus('refund_pending', 'refund_unresolved')).toBe('refund_pending');
    expect(nextPaymentStatus('refund_pending', 'refund_unresolved')).not.toBe('paid');
  });

  it('gives expired and refunded no outgoing event', () => {
    for (const from of ['expired', 'refunded'] as const) {
      expect(TRANSITIONS.filter((t) => t.from === from)).toEqual([]);
      for (const event of TRANSITION_EVENTS) expect(nextPaymentStatus(from, event)).toBeNull();
    }
  });

  it('maps each payment status to its order status, the five pairs of the orders CHECK', () => {
    expect(ORDER_STATUS_BY_PAYMENT).toEqual({
      pending: 'pending',
      paid: 'confirmed',
      expired: 'cancelled',
      refund_pending: 'confirmed',
      refunded: 'refunded',
    });
  });

  it('matches the pairs the orders table CHECK allows (read from the migration)', () => {
    const sql = readFileSync(
      new URL('../../db/migrations/0002_orders.ts', import.meta.url),
      'utf8',
    );
    const block =
      /orders_status_pair_chk check \(\(payment_status, order_status\) in \(([^;]*?)\)\)/s.exec(
        sql,
      );
    expect(block).not.toBeNull();
    const pairs = [...(block?.[1] ?? '').matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map(
      (m) => [m[1], m[2]] as const,
    );
    expect(pairs).toHaveLength(5);
    expect(Object.entries(ORDER_STATUS_BY_PAYMENT).sort()).toEqual([...pairs].sort());
  });

  it('every transition keeps the status pair of the orders CHECK (both ends have an order status)', () => {
    for (const t of TRANSITIONS) {
      expect(ORDER_STATUS_BY_PAYMENT[t.from]).toBeDefined();
      expect(ORDER_STATUS_BY_PAYMENT[t.to]).toBeDefined();
    }
  });
});

describe('U5: decidePaymentEvent', () => {
  type Row = {
    order: PaymentStatus;
    inTime: boolean;
    attempt: AttemptStatus;
    amountEqual?: boolean;
    currencyEqual?: boolean;
    event?: 'payment.succeeded' | 'payment.failed';
  };

  const AMOUNT = 12345;
  const other = (c: Currency): Currency => (c === 'GBP' ? 'EUR' : 'GBP');

  function decide(row: Row): PaymentDecision {
    const currency: Currency = 'GBP';
    return decidePaymentEvent({
      order: { paymentStatus: row.order, inTime: row.inTime },
      attempt: { status: row.attempt, amountMinor: AMOUNT, currency },
      event: {
        type: row.event ?? 'payment.succeeded',
        amountMinor: row.amountEqual === false ? AMOUNT + 1 : AMOUNT,
        currency: row.currencyEqual === false ? other(currency) : currency,
      },
    });
  }

  const notApplied = (reason: string): PaymentDecision =>
    ({ kind: 'not_applied', reason }) as PaymentDecision;

  // order status / inTime / attempt status / amount equal / event: decision (the rows of the plan, task 4.4)
  const ROWS: [string, Row, PaymentDecision][] = [
    [
      'applies a payment in time on an open attempt',
      { order: 'pending', inTime: true, attempt: 'initiated' },
      { kind: 'apply' },
    ],
    [
      'amount differs on a pending order',
      { order: 'pending', inTime: true, attempt: 'initiated', amountEqual: false },
      notApplied('amount_mismatch'),
    ],
    [
      'payment after expires_at on a pending order',
      { order: 'pending', inTime: false, attempt: 'initiated' },
      notApplied('expired'),
    ],
    [
      'payment on an expired order whose attempt was cancelled',
      { order: 'expired', inTime: false, attempt: 'cancelled' },
      notApplied('expired'),
    ],
    [
      'amount mismatch is reported before expiry',
      { order: 'expired', inTime: false, attempt: 'initiated', amountEqual: false },
      notApplied('amount_mismatch'),
    ],
    [
      'order already paid',
      { order: 'paid', inTime: true, attempt: 'initiated' },
      notApplied('duplicate'),
    ],
    [
      'order in refund_pending',
      { order: 'refund_pending', inTime: true, attempt: 'initiated' },
      notApplied('duplicate'),
    ],
    [
      'order refunded',
      { order: 'refunded', inTime: true, attempt: 'initiated' },
      notApplied('duplicate'),
    ],
    [
      'order is judged before the attempt (paid, attempt failed)',
      { order: 'paid', inTime: true, attempt: 'failed' },
      notApplied('duplicate'),
    ],
    [
      'attempt already failed on a pending order',
      { order: 'pending', inTime: true, attempt: 'failed' },
      notApplied('attempt_failed'),
    ],
    [
      'amount mismatch beats a failed attempt',
      { order: 'pending', inTime: true, attempt: 'failed', amountEqual: false },
      notApplied('amount_mismatch'),
    ],
    [
      'a currency difference with an equal amount',
      { order: 'pending', inTime: true, attempt: 'initiated', currencyEqual: false },
      notApplied('amount_mismatch'),
    ],
    [
      'a cancelled attempt on a pending order in time',
      { order: 'pending', inTime: true, attempt: 'cancelled' },
      notApplied('expired'),
    ],
  ];

  it.each(ROWS)('%s', (_name, row, expected) => {
    expect(decide(row)).toEqual(expected);
  });

  it('ignores a success for an attempt that already succeeded, whatever the order (replay)', () => {
    for (const order of PAYMENT_STATUSES) {
      for (const inTime of [true, false]) {
        for (const attempt of ['succeeded', 'succeeded_unapplied'] as const) {
          for (const amountEqual of [true, false]) {
            expect(decide({ order, inTime, attempt, amountEqual })).toEqual({
              kind: 'ignored',
              reason: 'replay',
            });
          }
        }
      }
    }
  });

  it('fails the attempt on a decline for an initiated attempt, whatever else is true', () => {
    for (const order of PAYMENT_STATUSES) {
      for (const inTime of [true, false]) {
        expect(decide({ order, inTime, attempt: 'initiated', event: 'payment.failed' })).toEqual({
          kind: 'fail_attempt',
        });
        expect(
          decide({
            order,
            inTime,
            attempt: 'initiated',
            event: 'payment.failed',
            amountEqual: false,
          }),
        ).toEqual({ kind: 'fail_attempt' });
      }
    }
  });

  it.each(['failed', 'succeeded', 'cancelled', 'succeeded_unapplied'] as const)(
    'ignores a decline for a %s attempt',
    (attempt) => {
      for (const order of PAYMENT_STATUSES) {
        expect(decide({ order, inTime: true, attempt, event: 'payment.failed' })).toEqual({
          kind: 'ignored',
          reason: 'decline_on_settled_attempt',
        });
      }
    },
  );

  it('decides every combination without throwing, by the order of reasons in the design', () => {
    let count = 0;
    for (const order of PAYMENT_STATUSES) {
      for (const inTime of [true, false]) {
        for (const attempt of ATTEMPT_STATUSES) {
          for (const amountEqual of [true, false]) {
            for (const currencyEqual of [true, false]) {
              for (const event of ['payment.succeeded', 'payment.failed'] as const) {
                const row = { order, inTime, attempt, amountEqual, currencyEqual, event };
                const got = decide(row);
                const label = JSON.stringify(row);
                count += 1;

                if (event === 'payment.failed') {
                  expect(got, label).toEqual(
                    attempt === 'initiated'
                      ? { kind: 'fail_attempt' }
                      : { kind: 'ignored', reason: 'decline_on_settled_attempt' },
                  );
                } else if (attempt === 'succeeded' || attempt === 'succeeded_unapplied') {
                  expect(got, label).toEqual({ kind: 'ignored', reason: 'replay' });
                } else {
                  const same = amountEqual && currencyEqual;
                  const expired =
                    order === 'expired' ||
                    (order === 'pending' && !inTime) ||
                    attempt === 'cancelled';
                  const duplicate =
                    order === 'paid' || order === 'refund_pending' || order === 'refunded';
                  if (same && attempt === 'initiated' && order === 'pending' && inTime) {
                    expect(got, label).toEqual({ kind: 'apply' });
                  } else if (!same) {
                    expect(got, label).toEqual(notApplied('amount_mismatch'));
                  } else if (expired) {
                    expect(got, label).toEqual(notApplied('expired'));
                  } else if (duplicate) {
                    expect(got, label).toEqual(notApplied('duplicate'));
                  } else {
                    expect(got, label).toEqual(notApplied('attempt_failed'));
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(count).toBe(5 * 2 * 5 * 2 * 2 * 2);
  });

  it('applies only when every condition holds (a single unmet condition never applies)', () => {
    const base: Row = { order: 'pending', inTime: true, attempt: 'initiated' };
    expect(decide(base).kind).toBe('apply');
    expect(decide({ ...base, order: 'paid' }).kind).toBe('not_applied');
    expect(decide({ ...base, inTime: false }).kind).toBe('not_applied');
    expect(decide({ ...base, attempt: 'failed' }).kind).toBe('not_applied');
    expect(decide({ ...base, attempt: 'cancelled' }).kind).toBe('not_applied');
    expect(decide({ ...base, amountEqual: false }).kind).toBe('not_applied');
    expect(decide({ ...base, currencyEqual: false }).kind).toBe('not_applied');
  });
});

describe('U5: availableActions', () => {
  const now = '2026-12-09T10:00:00.000Z';
  const at = (offsetSeconds: number): string =>
    new Date(Date.parse(now) + offsetSeconds * 1000).toISOString();

  it('offers pay while a pending order has not reached expiresAt', () => {
    expect(availableActions({ paymentStatus: 'pending', expiresAt: at(1) }, now)).toEqual(['pay']);
    expect(availableActions({ paymentStatus: 'pending', expiresAt: at(600) }, now)).toEqual([
      'pay',
    ]);
  });

  it('offers nothing at exactly expiresAt, or after it', () => {
    expect(availableActions({ paymentStatus: 'pending', expiresAt: now }, now)).toEqual([]);
    expect(availableActions({ paymentStatus: 'pending', expiresAt: at(-1) }, now)).toEqual([]);
  });

  it('offers refund for a paid order, whatever expiresAt says', () => {
    expect(availableActions({ paymentStatus: 'paid', expiresAt: at(-3600) }, now)).toEqual([
      'refund',
    ]);
    expect(availableActions({ paymentStatus: 'paid', expiresAt: at(3600) }, now)).toEqual([
      'refund',
    ]);
  });

  it.each(['expired', 'refund_pending', 'refunded'] as const)('offers nothing for %s', (status) => {
    expect(availableActions({ paymentStatus: status, expiresAt: at(600) }, now)).toEqual([]);
    expect(availableActions({ paymentStatus: status, expiresAt: at(-600) }, now)).toEqual([]);
  });

  it('offers nothing for a timestamp it cannot read (never pay on bad data)', () => {
    expect(availableActions({ paymentStatus: 'pending', expiresAt: 'not a date' }, now)).toEqual(
      [],
    );
    expect(availableActions({ paymentStatus: 'pending', expiresAt: at(60) }, 'not a date')).toEqual(
      [],
    );
  });
});
