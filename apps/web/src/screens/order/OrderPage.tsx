import { useEffect, useRef } from 'react';
import { Link, useParams } from 'react-router';
import { ApiError } from '../../api/client.ts';
import { ErrorBanner, Loading, useAnnounce } from '../../components/index.ts';
import '../../styles/order.css';
import { EmailPanel, Timeline } from './InfoPanels.tsx';
import { describeChanges, orderNotices, snapshotOf, type Snapshot } from './messages.ts';
import { OrderHeader, OrderLines, OrderTotals } from './OrderSummary.tsx';
import { PaymentSection } from './PaymentSection.tsx';
import { RefundSection } from './RefundSection.tsx';
import { useOrderPolling } from './useOrderPolling.ts';

/**
 * The Order screen (design section 11): the order's statuses, items and totals as the server sent
 * them, the payment and refund actions that the latest answer offers, the attempts, the
 * confirmation email, the refunds and the timeline. The page keeps itself fresh with the schedule of
 * `polling.ts` and announces a status change through the one live region of the layout.
 */
export default function OrderPage() {
  const { id = '' } = useParams<{ id: string }>();
  const { order, error, isLoading, isFetching, stopped, refresh, remainingMs } =
    useOrderPolling(id);
  const announce = useAnnounce();

  // Announce what changed between two answers (not the first one, and never the countdown).
  const lastSnapshot = useRef<Snapshot | null>(null);
  useEffect(() => {
    if (!order) return;
    const next = snapshotOf(order);
    const previous = lastSnapshot.current;
    lastSnapshot.current = next;
    if (previous === null) return;
    const sentences = describeChanges(previous, next);
    if (sentences.length > 0) announce(sentences.join(' '));
  }, [order, announce]);

  useEffect(() => {
    document.title = order ? `Order ${order.orderRef} · Orders` : 'Order · Orders';
  }, [order]);

  if (isLoading) return <Loading>Loading the order…</Loading>;

  if (!order) {
    // An unknown id is 404 and a malformed one 400: both are "no such order" to the customer.
    if (error instanceof ApiError && (error.status === 404 || error.status === 400)) {
      return (
        <section aria-labelledby="order-missing-title">
          <h1 id="order-missing-title">Order not found</h1>
          <p>We could not find this order. Check the address, or look it up in your orders.</p>
          <p>
            <Link to="/orders">Go to your orders</Link>
          </p>
        </section>
      );
    }
    return (
      <section aria-labelledby="order-failed-title">
        <h1 id="order-failed-title">Order</h1>
        <ErrorBanner error={error} />
        <p>
          <button type="button" className="button" onClick={refresh}>
            Try again
          </button>
        </p>
      </section>
    );
  }

  const notices = orderNotices(order);

  return (
    <div className="order-page">
      <OrderHeader order={order} />

      {error ? (
        <div className="order-refresh-failed">
          <ErrorBanner error={error} />
          <p className="order-hint">The information below is the last we received.</p>
        </div>
      ) : null}

      {notices.map((notice) => (
        <p key={notice.id} className={`banner banner-${notice.tone}`}>
          {notice.text}
        </p>
      ))}

      {stopped ? (
        <p className="banner banner-info order-stopped">
          {stopped === 'gave_up'
            ? 'This order is still processing. Refresh to see its latest state.'
            : 'Updates are paused. Refresh to see the latest state.'}{' '}
          <button
            type="button"
            className="button button-secondary"
            disabled={isFetching}
            onClick={refresh}
          >
            Refresh
          </button>
        </p>
      ) : null}

      <div className="order-columns">
        <div className="order-main">
          <OrderLines order={order} />
          <OrderTotals order={order} />
        </div>
        <div className="order-side">
          <PaymentSection order={order} remainingMs={remainingMs ?? 0} onChanged={refresh} />
          <RefundSection order={order} onChanged={refresh} />
          <EmailPanel order={order} />
        </div>
      </div>
      <Timeline order={order} />
    </div>
  );
}
