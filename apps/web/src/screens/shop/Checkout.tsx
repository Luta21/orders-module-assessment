import { formatMoney, OrderDetailDto, ProductDto, type CouponRejection } from '@orders/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { z } from 'zod';
import { ApiError, apiGet, apiPost } from '../../api/client.ts';
import { Empty, ErrorBanner, Loading, Money, useAnnounce } from '../../components/index.ts';
import { useCustomer, type StoredCustomer } from '../../customer/CustomerContext.tsx';
import { queryKeys } from '../../query.ts';
import { cartFingerprint, quantityOf, quoteRequestFor, reconcileCart } from './cart.ts';
import { CartPanel, type CartLineView, type CouponFeedback } from './CartPanel.tsx';
import { acquireKey, keepsKeyAfter, releaseKey } from './idempotency.ts';
import { ProductList } from './ProductList.tsx';
import { useCart } from './useCart.ts';
import { useQuote } from './useQuote.ts';

// The Shop once a customer is identified: catalogue, cart, the server's quote and "Place order"
// (design sections 8, 9 and 11). Nothing here computes a price: every amount shown is the server's.

const ProductArray = z.array(ProductDto);
// The Shop needs only the new order's id from the 201 answer; the Order screen reads the rest.
const CreatedOrder = OrderDetailDto.pick({ id: true });

const COUPON_REASONS: Record<CouponRejection, string> = {
  unknown: 'This coupon code is not recognised.',
  expired: 'This coupon has expired.',
  no_eligible_lines: 'This coupon does not apply to anything in your cart.',
  no_effect: 'This coupon would not change the price of your cart.',
  zero_total: 'This coupon would make the whole order free, so it cannot be used.',
};

function isUnknownCustomer(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === 'customer_not_found' || error.code === 'customer_email_unknown')
  );
}

type Shortage = { requested: number; available: number };

export function Checkout({ customer }: { customer: StoredCustomer }) {
  const { clear } = useCustomer();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const announce = useAnnounce();
  const { cart, setCart, setQuantity, setCoupon, reset } = useCart();

  const [reconciled, setReconciled] = useState(false);
  const [cartAdjusted, setCartAdjusted] = useState(false);
  const [shortages, setShortages] = useState<Record<string, Shortage>>({});
  const [priceChanged, setPriceChanged] = useState(false);
  const [couponRefused, setCouponRefused] = useState<CouponRejection | null>(null);
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [retryNotice, setRetryNotice] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // Two clicks can arrive before React re-renders, so the guard against a second request is a ref.
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const catalogue = useQuery({
    queryKey: queryKeys.catalogue(customer.id),
    queryFn: ({ signal }) =>
      apiGet(`/api/products?customerId=${encodeURIComponent(customer.id)}`, ProductArray, signal),
  });
  const products = useMemo(() => catalogue.data ?? [], [catalogue.data]);
  const productsById = useMemo(
    () => new Map(products.map((product) => [product.id, product])),
    [products],
  );

  // A cart that was stored earlier is checked once against the catalogue before it is priced.
  useEffect(() => {
    if (reconciled || catalogue.data === undefined) return;
    const result = reconcileCart(cart, catalogue.data);
    if (result.changed) {
      setCart(result.cart);
      setCartAdjusted(true);
    }
    setReconciled(true);
  }, [reconciled, catalogue.data, cart, setCart]);

  const request = useMemo(
    () => (reconciled && cart.lines.length > 0 ? quoteRequestFor(customer.email, cart) : null),
    [reconciled, cart, customer.email],
  );
  const { state: quote, refresh, adopt } = useQuote(request);

  const forgetCustomer = useCallback(() => {
    queryClient.clear();
    clear();
  }, [queryClient, clear]);

  // `customer_not_found` and `customer_email_unknown` mean the stored identification is no good.
  const unknownCustomer =
    isUnknownCustomer(catalogue.error) ||
    (quote.status === 'error' && isUnknownCustomer(quote.error));
  useEffect(() => {
    if (unknownCustomer) forgetCustomer();
  }, [unknownCustomer, forgetCustomer]);

  // Any change to the cart makes the last answers about it obsolete.
  const fingerprint = cartFingerprint(cart);
  useEffect(() => {
    setPriceChanged(false);
    setCouponRefused(null);
    setSubmitError(null);
    setRetryNotice(false);
  }, [fingerprint]);

  const readyQuote = quote.status === 'ready' ? quote.quote : null;
  useEffect(() => {
    if (readyQuote !== null) {
      announce(`Cart updated. Total ${formatMoney(readyQuote.totalMinor, readyQuote.currency)}.`);
    }
  }, [readyQuote, announce]);

  const changeQuantity = useCallback(
    (productId: string, quantity: number) => {
      setShortages((current) => {
        if (!(productId in current)) return current;
        return Object.fromEntries(Object.entries(current).filter(([id]) => id !== productId));
      });
      setQuantity(productId, quantity);
    },
    [setQuantity],
  );

  async function placeOrder() {
    if (submittingRef.current || readyQuote === null) return;
    submittingRef.current = true;
    setSubmitting(true);
    setPriceChanged(false);
    setSubmitError(null);
    setRetryNotice(false);
    const key = acquireKey(fingerprint);
    try {
      const order = await apiPost(
        '/api/orders',
        { ...quoteRequestFor(customer.email, cart), expectedTotalMinor: readyQuote.totalMinor },
        CreatedOrder,
        { idempotencyKey: key },
      );
      releaseKey();
      if (!mountedRef.current) return;
      reset();
      void navigate(`/orders/${order.id}`);
    } catch (error) {
      // Only a 4xx is a definite refusal; after a network error, a timeout or a 5xx the key stays,
      // so pressing the button again replays the same order instead of creating a second one.
      if (!keepsKeyAfter(error)) releaseKey();
      if (mountedRef.current) handleOrderError(error);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  function handleOrderError(error: unknown) {
    if (error instanceof ApiError) {
      const problem = error.problem;
      switch (problem?.code) {
        case 'price_changed':
          adopt(problem.quote);
          setPriceChanged(true);
          return;
        case 'insufficient_stock': {
          const { productId, requested, available } = problem;
          setShortages((current) => ({ ...current, [productId]: { requested, available } }));
          void queryClient.invalidateQueries({ queryKey: queryKeys.catalogue(customer.id) });
          refresh();
          return;
        }
        case 'coupon_invalid':
          setCouponRefused(problem.reason);
          refresh();
          return;
        default:
          break;
      }
      if (isUnknownCustomer(error)) {
        forgetCustomer();
        return;
      }
      if (error.code === 'idempotency_key_reuse') {
        setRetryNotice(true);
        return;
      }
    }
    setSubmitError(error);
  }

  // ---- what the cart panel shows ------------------------------------------------------------

  const quoteLines = new Map((readyQuote?.lines ?? []).map((line) => [line.productId, line]));
  const lines: CartLineView[] = cart.lines.map((line) => ({
    productId: line.productId,
    name: productsById.get(line.productId)?.name ?? 'Unavailable product',
    quantity: line.quantity,
    lineNetMinor: quoteLines.get(line.productId)?.lineNetMinor ?? null,
    shortage: shortages[line.productId] ?? null,
  }));

  let couponFeedback: CouponFeedback | null = null;
  if (couponRefused !== null) {
    couponFeedback = { tone: 'error', text: COUPON_REASONS[couponRefused] };
  } else if (readyQuote?.coupon) {
    const coupon = readyQuote.coupon;
    couponFeedback = coupon.applied
      ? {
          tone: 'ok',
          text: `Coupon ${coupon.code} applied${coupon.category === null ? '' : ` to ${coupon.category} only`}.`,
        }
      : { tone: 'error', text: COUPON_REASONS[coupon.reason] };
  }

  const outOfStock = readyQuote?.warnings.some((warning) => warning.code === 'insufficient_stock');
  const canPlace =
    quote.status === 'ready' && !submitting && couponFeedback?.tone !== 'error' && !outOfStock;
  let placeHint: string | null = null;
  if (cart.lines.length === 0) placeHint = 'Add a product to place an order.';
  else if (quote.status === 'pending') placeHint = 'Waiting for the price of your cart.';
  else if (quote.status === 'error') placeHint = 'Your cart cannot be placed until it is priced.';
  else if (couponFeedback?.tone === 'error')
    placeHint = 'Fix or clear the coupon code to place the order.';
  else if (outOfStock) placeHint = 'Lower the quantity of the products that are short of stock.';

  const notices = (
    <>
      {priceChanged && readyQuote !== null ? (
        <div role="alert" className="banner banner-warning">
          <p>
            The price changed since you last looked. The new total is{' '}
            <Money minor={readyQuote.totalMinor} currency={readyQuote.currency} />. Check the totals
            above, then confirm to place the order.
          </p>
        </div>
      ) : null}
      {retryNotice ? (
        <div role="alert" className="banner banner-warning">
          <p>
            That request could not be completed. Please press the button to place the order again.
          </p>
        </div>
      ) : null}
      {submitError === null ? null : (
        <>
          <ErrorBanner error={submitError} />
          {keepsKeyAfter(submitError) ? (
            <p className="field-hint">
              Your order may or may not have been placed. Placing it again is safe: it will not be
              created twice.
            </p>
          ) : null}
        </>
      )}
    </>
  );

  let catalogueView;
  if (catalogue.isPending) catalogueView = <Loading>Loading products…</Loading>;
  else if (catalogue.isError) {
    catalogueView = unknownCustomer ? null : (
      <>
        <ErrorBanner error={catalogue.error} />
        <button
          type="button"
          className="button button-secondary"
          onClick={() => {
            void catalogue.refetch();
          }}
        >
          Try again
        </button>
      </>
    );
  } else if (products.length === 0) {
    catalogueView = <Empty>No products are available in {customer.currency} right now.</Empty>;
  } else {
    catalogueView = (
      <ProductList
        products={products}
        quantityOf={(productId) => quantityOf(cart, productId)}
        onQuantity={changeQuantity}
      />
    );
  }

  return (
    <div className="shop-layout">
      <section aria-labelledby="catalogue-heading" className="shop-catalogue">
        <h2 id="catalogue-heading">Products</h2>
        <p className="shop-note">Prices are in {customer.currency} and exclude VAT.</p>
        {cartAdjusted ? (
          <p className="banner banner-info">
            Your saved cart was updated because some products are no longer available in that
            quantity.
          </p>
        ) : null}
        {catalogueView}
      </section>
      <CartPanel
        currency={customer.currency}
        lines={lines}
        coupon={cart.coupon}
        couponFeedback={couponFeedback}
        onCoupon={(text) => {
          setCouponRefused(null);
          setCoupon(text);
        }}
        onRemove={(productId) => {
          changeQuantity(productId, 0);
        }}
        quote={quote}
        onRetryQuote={refresh}
        notices={notices}
        placeLabel={
          submitting
            ? 'Placing order…'
            : priceChanged
              ? 'Confirm new total and place order'
              : 'Place order'
        }
        placeHint={placeHint}
        canPlace={canPlace}
        onPlace={() => {
          void placeOrder();
        }}
      />
    </div>
  );
}
