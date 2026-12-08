import { describe, expect, it } from 'vitest';
import * as enums from './enums.ts';

const lists = Object.entries(enums).filter(([, value]) => Array.isArray(value)) as [
  string,
  readonly string[],
][];

describe('enums', () => {
  it('exports every list of the contract map', () => {
    expect(lists.map(([name]) => name).sort()).toEqual(
      [
        'ATTEMPT_STATUSES',
        'AVAILABILITY',
        'AVAILABLE_ACTIONS',
        'CATEGORIES',
        'COUNTRIES',
        'COUPON_REJECTIONS',
        'CURRENCIES',
        'EVENT_ACTORS',
        'EVENT_TYPES',
        'IGNORED_REASONS',
        'NOT_APPLIED_REASONS',
        'NOTIFICATION_STATUSES',
        'ORDER_STATUSES',
        'PAYMENT_STATUSES',
        'REFUND_KINDS',
        'REFUND_STATUSES',
        'UNRESOLVED_REASONS',
      ].sort(),
    );
  });

  it('has no duplicate entries in any list', () => {
    for (const [name, values] of lists) {
      expect(new Set(values).size, `${name} has duplicates`).toBe(values.length);
    }
  });

  it('keeps every list non-empty and made of non-empty strings', () => {
    for (const [name, values] of lists) {
      expect(values.length, `${name} is empty`).toBeGreaterThan(0);
      for (const value of values) {
        expect(typeof value === 'string' && value.length > 0, `${name}: ${value}`).toBe(true);
      }
    }
  });

  it('has 15 unique event types including refund_redriven', () => {
    expect(enums.EVENT_TYPES).toHaveLength(15);
    expect(new Set(enums.EVENT_TYPES).size).toBe(15);
    expect(enums.EVENT_TYPES).toContain('refund_redriven');
  });

  it('orders the not-applied reasons by precedence', () => {
    expect(enums.NOT_APPLIED_REASONS).toEqual([
      'amount_mismatch',
      'expired',
      'duplicate',
      'attempt_failed',
    ]);
  });

  it('names the unapplied attempt status succeeded_unapplied, not succeeded_late', () => {
    expect(enums.ATTEMPT_STATUSES).toContain('succeeded_unapplied');
    expect(enums.ATTEMPT_STATUSES).not.toContain('succeeded_late');
  });

  it('matches the contract map for the small lists', () => {
    expect(enums.CURRENCIES).toEqual(['GBP', 'EUR']);
    expect(enums.COUNTRIES).toEqual(['GB', 'IE']);
    expect(enums.CATEGORIES).toEqual(['furniture', 'electronics']);
    expect(enums.PAYMENT_STATUSES).toEqual([
      'pending',
      'paid',
      'expired',
      'refund_pending',
      'refunded',
    ]);
    expect(enums.ORDER_STATUSES).toEqual(['pending', 'confirmed', 'cancelled', 'refunded']);
    expect(enums.ATTEMPT_STATUSES).toEqual([
      'initiated',
      'succeeded',
      'failed',
      'succeeded_unapplied',
      'cancelled',
    ]);
    expect(enums.REFUND_STATUSES).toEqual(['requested', 'succeeded', 'failed']);
    expect(enums.REFUND_KINDS).toEqual(['order', 'unapplied_payment']);
    expect(enums.NOTIFICATION_STATUSES).toEqual(['queued', 'sent', 'dead']);
    expect(enums.EVENT_ACTORS).toEqual(['customer', 'provider', 'system']);
    expect(enums.COUPON_REJECTIONS).toEqual([
      'unknown',
      'expired',
      'no_eligible_lines',
      'no_effect',
      'zero_total',
    ]);
    expect(enums.IGNORED_REASONS).toEqual(['replay', 'decline_on_settled_attempt']);
    expect(enums.UNRESOLVED_REASONS).toEqual(['retries_exhausted', 'declined']);
    expect(enums.AVAILABLE_ACTIONS).toEqual(['pay', 'refund']);
    expect(enums.AVAILABILITY).toEqual(['in_stock', 'backorder', 'sold_out']);
  });

  it('lists the event types of the contract map in order', () => {
    expect(enums.EVENT_TYPES).toEqual([
      'order_created',
      'payment_attempt_started',
      'payment_failed',
      'payment_succeeded',
      'payment_not_applied',
      'payment_event_ignored',
      'order_expired',
      'refund_requested',
      'refund_succeeded',
      'refund_declined',
      'refund_unresolved',
      'refund_redriven',
      'email_sent',
      'email_dead',
      'email_redriven',
    ]);
  });

  it('has 8 distinct queue names', () => {
    const names = Object.values(enums.QUEUES);
    expect(names).toHaveLength(8);
    expect(new Set(names).size).toBe(8);
  });

  it('names the queues as the contract map does', () => {
    expect(enums.QUEUES).toEqual({
      expire: 'order.expire',
      sweep: 'orders.sweep-expired',
      email: 'email.order-confirmation',
      emailDlq: 'email.order-confirmation.dlq',
      refund: 'refund.process',
      refundDlq: 'refund.process.dlq',
      webhookDelivery: 'provider.webhook-delivery',
      cleanup: 'maintenance.cleanup',
    });
  });
});
