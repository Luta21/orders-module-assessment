import { ApiError, type ApiErrorCode } from '../api/client.ts';

// What a customer reads for each failure (design section 11, "Error-to-behaviour map"). The
// sentences are fixed: a problem never carries text of the request, and neither does this banner.
// Screens that handle a code themselves (price_changed, insufficient_stock, coupon_invalid, ...)
// show their own message and use this banner for everything else.
const SENTENCES: Record<ApiErrorCode, string> = {
  network: 'We could not reach the server. Check your connection and try again.',
  unknown: 'Something unexpected happened. Please try again.',
  internal_error: 'Something went wrong on our side. Please try again.',
  service_unavailable: 'The service is busy right now. Please try again in a moment.',
  validation_error: 'Some of the details are not valid. Please check them and try again.',
  idempotency_key_required: 'The request could not be sent. Please try again.',
  invalid_signature: 'The request could not be verified.',
  customer_not_found: 'We could not find that customer.',
  order_not_found: 'We could not find that order.',
  unknown_payment_reference: 'We could not find that payment.',
  not_found: 'We could not find what you asked for.',
  insufficient_stock: 'There is not enough stock for that quantity.',
  price_changed: 'The price changed since you last looked. Please review the new total.',
  payment_not_allowed: 'This order can no longer be paid.',
  refund_not_allowed: 'This order cannot be refunded.',
  attempt_closed: 'That payment attempt is closed. Start a new one.',
  decision_already_made: 'That payment already has a decision.',
  customer_email_unknown: 'That email address is not registered.',
  product_not_purchasable: 'A product in your basket cannot be bought.',
  coupon_invalid: 'That coupon cannot be used.',
  idempotency_key_reuse: 'That request was already used for a different basket. Please try again.',
};

/** The sentence for an error: fixed text for an `ApiError`, a generic one for anything else. */
export function errorSentence(error: unknown): string {
  if (error instanceof ApiError) {
    return (SENTENCES as Record<string, string | undefined>)[error.code] ?? SENTENCES.unknown;
  }
  return SENTENCES.unknown;
}

export function ErrorBanner({ error }: { error: unknown }) {
  const requestId = error instanceof ApiError ? error.requestId : null;
  return (
    <div role="alert" className="banner banner-danger">
      <p>{errorSentence(error)}</p>
      {requestId ? (
        <p className="banner-meta">
          Request ID: <code>{requestId}</code>
        </p>
      ) : null}
    </div>
  );
}
