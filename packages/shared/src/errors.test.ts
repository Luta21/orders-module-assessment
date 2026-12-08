import { describe, expect, it } from 'vitest';
import { ERROR_CATALOGUE, ERROR_CODES } from './errors.ts';

// The literal status map of the design (section 9). It is repeated here on purpose:
// a change to a status must be a deliberate change to this table too.
const EXPECTED_STATUS: Record<string, number> = {
  validation_error: 400,
  idempotency_key_required: 400,
  invalid_signature: 401,
  customer_not_found: 404,
  order_not_found: 404,
  unknown_payment_reference: 404,
  not_found: 404,
  insufficient_stock: 409,
  price_changed: 409,
  payment_not_allowed: 409,
  refund_not_allowed: 409,
  attempt_closed: 409,
  decision_already_made: 409,
  customer_email_unknown: 422,
  product_not_purchasable: 422,
  coupon_invalid: 422,
  idempotency_key_reuse: 422,
  internal_error: 500,
  service_unavailable: 503,
};

describe('error catalogue', () => {
  it('has 19 unique codes', () => {
    expect(ERROR_CODES).toHaveLength(19);
    expect(new Set(ERROR_CODES).size).toBe(19);
  });

  it('covers exactly the codes of the design', () => {
    expect([...ERROR_CODES].sort()).toEqual(Object.keys(EXPECTED_STATUS).sort());
    expect(Object.keys(ERROR_CATALOGUE).sort()).toEqual(Object.keys(EXPECTED_STATUS).sort());
  });

  it('gives each code its literal status', () => {
    for (const code of ERROR_CODES) {
      expect(ERROR_CATALOGUE[code].status, code).toBe(EXPECTED_STATUS[code]);
    }
  });

  it('gives each code a non-empty title', () => {
    for (const code of ERROR_CODES) {
      const { title } = ERROR_CATALOGUE[code];
      expect(typeof title, code).toBe('string');
      expect(title.trim().length, code).toBeGreaterThan(0);
    }
  });

  it('writes titles in sentence case without a trailing full stop', () => {
    for (const code of ERROR_CODES) {
      const { title } = ERROR_CATALOGUE[code];
      expect(title, code).toMatch(/^[A-Z]/);
      expect(title, code).not.toMatch(/\.$/);
    }
  });
});
