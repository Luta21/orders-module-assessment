// The error catalogue: one typed map of stable codes to HTTP status and a fixed title
// (design section 9). Problem details never echo request values, so a title is a constant.

export const ERROR_CODES = [
  'validation_error',
  'idempotency_key_required',
  'invalid_signature',
  'customer_not_found',
  'order_not_found',
  'unknown_payment_reference',
  'not_found',
  'insufficient_stock',
  'price_changed',
  'payment_not_allowed',
  'refund_not_allowed',
  'attempt_closed',
  'decision_already_made',
  'customer_email_unknown',
  'product_not_purchasable',
  'coupon_invalid',
  'idempotency_key_reuse',
  'internal_error',
  'service_unavailable',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const ERROR_CATALOGUE: Record<ErrorCode, { status: number; title: string }> = {
  validation_error: { status: 400, title: 'Request validation failed' },
  idempotency_key_required: { status: 400, title: 'Idempotency key required' },
  invalid_signature: { status: 401, title: 'Invalid signature' },
  customer_not_found: { status: 404, title: 'Customer not found' },
  order_not_found: { status: 404, title: 'Order not found' },
  unknown_payment_reference: { status: 404, title: 'Unknown payment reference' },
  not_found: { status: 404, title: 'Not found' },
  insufficient_stock: { status: 409, title: 'Insufficient stock' },
  price_changed: { status: 409, title: 'Price changed' },
  payment_not_allowed: { status: 409, title: 'Payment not allowed' },
  refund_not_allowed: { status: 409, title: 'Refund not allowed' },
  attempt_closed: { status: 409, title: 'Payment attempt closed' },
  decision_already_made: { status: 409, title: 'Decision already made' },
  customer_email_unknown: { status: 422, title: 'Customer email unknown' },
  product_not_purchasable: { status: 422, title: 'Product not purchasable' },
  coupon_invalid: { status: 422, title: 'Coupon invalid' },
  idempotency_key_reuse: { status: 422, title: 'Idempotency key reused with a different request' },
  internal_error: { status: 500, title: 'Internal error' },
  service_unavailable: { status: 503, title: 'Service unavailable' },
};
