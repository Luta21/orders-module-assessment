import type { Currency, QuoteResponse } from '@orders/shared';
import type { ReactNode } from 'react';
import { Empty, ErrorBanner, Loading, Money } from '../../components/index.ts';
import type { QuoteState } from './useQuote.ts';

export type CartLineView = {
  productId: string;
  name: string;
  quantity: number;
  /** The server's net amount for the line; null until the quote for this cart is in. */
  lineNetMinor: number | null;
  /** Set when the server refused the order for lack of stock on this product. */
  shortage: { requested: number; available: number } | null;
};

export type CouponFeedback = { tone: 'ok' | 'error'; text: string };

type CartPanelProps = {
  currency: Currency;
  lines: readonly CartLineView[];
  coupon: string;
  couponFeedback: CouponFeedback | null;
  onCoupon: (text: string) => void;
  onRemove: (productId: string) => void;
  quote: QuoteState;
  onRetryQuote: () => void;
  /** Messages about the order request (the price change, a failure), shown above the button. */
  notices: ReactNode;
  placeLabel: string;
  placeHint: string | null;
  canPlace: boolean;
  onPlace: () => void;
};

/** `2000` is `20%`: a display of the VAT rate, not a calculation with it. */
function formatRate(bps: number): string {
  return `${String(bps / 100)}%`;
}

function Warnings({ quote }: { quote: QuoteResponse }) {
  if (quote.warnings.length === 0) return null;
  const names = new Map(quote.lines.map((line) => [line.productId, line.name]));
  return (
    <ul className="cart-warnings">
      {quote.warnings.map((warning) => {
        const name = names.get(warning.productId) ?? 'A product';
        return (
          <li key={`${warning.code}:${warning.productId}`}>
            {warning.code === 'insufficient_stock'
              ? `${name}: only ${String(warning.available)} available, you asked for ${String(warning.requested)}.`
              : `${name}: ${String(warning.requested)} requested, ${String(warning.available)} in stock now. The rest will be backordered.`}
          </li>
        );
      })}
    </ul>
  );
}

/** Every figure here is the server's: nothing is added, subtracted or multiplied in the browser. */
function Totals({ quote }: { quote: QuoteResponse }) {
  return (
    <>
      <dl className="totals">
        <div>
          <dt>Subtotal</dt>
          <dd>
            <Money minor={quote.subtotalNetMinor} currency={quote.currency} />
          </dd>
        </div>
        {quote.discountMinor > 0 ? (
          <div>
            <dt>Discount</dt>
            <dd>
              <span aria-hidden="true">−</span>
              <Money minor={quote.discountMinor} currency={quote.currency} />
            </dd>
          </div>
        ) : null}
        <div>
          <dt>VAT ({formatRate(quote.vatRateBps)})</dt>
          <dd>
            <Money minor={quote.vatMinor} currency={quote.currency} />
          </dd>
        </div>
        <div className="totals-total">
          <dt>Total</dt>
          <dd>
            <Money minor={quote.totalMinor} currency={quote.currency} />
          </dd>
        </div>
      </dl>
      <Warnings quote={quote} />
    </>
  );
}

export function CartPanel(props: CartPanelProps) {
  const { currency, lines, quote } = props;
  return (
    <section aria-labelledby="cart-heading" className="card cart">
      <h2 id="cart-heading">Your cart</h2>

      {lines.length === 0 ? (
        <Empty>Your cart is empty. Add a product to see its price.</Empty>
      ) : (
        <ul className="cart-lines">
          {lines.map((line) => (
            <li key={line.productId} className="cart-line">
              <div className="cart-line-main">
                <span className="cart-line-name">{line.name}</span>
                <span className="cart-line-quantity">× {line.quantity}</span>
                {line.lineNetMinor === null ? null : (
                  <Money minor={line.lineNetMinor} currency={currency} />
                )}
                <button
                  type="button"
                  className="button button-quiet"
                  aria-label={`Remove ${line.name} from the cart`}
                  onClick={() => {
                    props.onRemove(line.productId);
                  }}
                >
                  Remove
                </button>
              </div>
              {line.shortage === null ? null : (
                <p className="field-error cart-line-shortage">
                  Not enough stock: only {line.shortage.available} available, you asked for{' '}
                  {line.shortage.requested}. Lower the quantity to continue.
                </p>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="field coupon">
        <label htmlFor="coupon-code">Coupon code</label>
        <input
          id="coupon-code"
          type="text"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={64}
          value={props.coupon}
          aria-invalid={props.couponFeedback?.tone === 'error' ? true : undefined}
          aria-describedby={props.couponFeedback ? 'coupon-feedback' : undefined}
          onChange={(event) => {
            props.onCoupon(event.target.value);
          }}
        />
        {props.couponFeedback ? (
          <p
            id="coupon-feedback"
            className={props.couponFeedback.tone === 'error' ? 'field-error' : 'field-hint'}
          >
            {props.couponFeedback.text}
          </p>
        ) : null}
      </div>

      <div className="cart-summary" aria-busy={quote.status === 'pending'}>
        {quote.status === 'pending' ? <Loading>Calculating your total…</Loading> : null}
        {quote.status === 'error' ? (
          <>
            <ErrorBanner error={quote.error} />
            <button type="button" className="button button-secondary" onClick={props.onRetryQuote}>
              Try again
            </button>
          </>
        ) : null}
        {quote.status === 'ready' ? <Totals quote={quote.quote} /> : null}
      </div>

      <div className="cart-actions">
        {props.notices}
        <button
          type="button"
          className="button place-order"
          disabled={!props.canPlace}
          aria-describedby={props.placeHint ? 'place-order-hint' : undefined}
          onClick={props.onPlace}
        >
          {props.placeLabel}
        </button>
        {props.placeHint ? (
          <p id="place-order-hint" className="field-hint">
            {props.placeHint}
          </p>
        ) : null}
      </div>
    </section>
  );
}
