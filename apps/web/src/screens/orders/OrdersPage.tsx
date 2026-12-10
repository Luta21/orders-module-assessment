import { ORDER_STATUSES, PAYMENT_STATUSES } from '@orders/shared';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Empty, ErrorBanner, Loading, useAnnounce } from '../../components/index.ts';
import { useCustomer } from '../../customer/CustomerContext.tsx';
import '../../styles/orders.css';
import { ORDER_LABELS, PAYMENT_LABELS } from './labels.ts';
import { OrdersTable } from './OrdersTable.tsx';
import { useOrdersList } from './useOrdersList.ts';

/**
 * The Orders screen (design section 11): every order, newest first, with the payment and order
 * status filters and, once a customer is identified, a "my orders" toggle that is on. "Load more"
 * pages with the server's cursor; a change of filter starts again at the first page.
 */
export default function OrdersPage() {
  const { customer } = useCustomer();
  const announce = useAnnounce();
  const [mine, setMine] = useState(true);
  const [paymentStatus, setPaymentStatus] = useState('');
  const [orderStatus, setOrderStatus] = useState('');

  const onlyMine = customer !== null && mine;
  const list = useOrdersList({
    customerId: onlyMine ? customer.id : null,
    paymentStatus,
    orderStatus,
  });

  useEffect(() => {
    document.title = 'Orders · Orders';
  }, []);

  // Tell a screen reader what the list became: the count after a (re)load, the number added by
  // "Load more". Not on every render, and the first empty state is announced by its text.
  const announced = useRef({ pages: 0, shown: 0 });
  useEffect(() => {
    const pages = list.data?.pages.length ?? 0;
    const shown = list.orders.length;
    const before = announced.current;
    if (pages === 0) {
      announced.current = { pages: 0, shown: 0 };
      return;
    }
    if (pages === before.pages && shown === before.shown) return;
    announced.current = { pages, shown };
    if (before.pages > 0 && pages > before.pages) {
      const added = shown - before.shown;
      announce(`${String(added)} more ${added === 1 ? 'order' : 'orders'} loaded`);
    } else if (before.pages === 0) {
      announce(`${String(shown)} ${shown === 1 ? 'order' : 'orders'} shown`);
    }
  }, [list.data, list.orders.length, announce]);

  const filtered = paymentStatus !== '' || orderStatus !== '';
  const loadMoreFailed = list.isFetchNextPageError;

  return (
    <section aria-labelledby="orders-title" className="orders-screen">
      <h1 id="orders-title">Orders</h1>

      <fieldset className="orders-filters">
        <legend>Filter orders</legend>
        {customer ? (
          <div className="orders-toggle">
            <input
              id="orders-mine"
              type="checkbox"
              checked={mine}
              onChange={(event) => {
                setMine(event.target.checked);
              }}
            />
            <label htmlFor="orders-mine">Show only my orders</label>
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="orders-payment">Payment status</label>
          <select
            id="orders-payment"
            value={paymentStatus}
            onChange={(event) => {
              setPaymentStatus(event.target.value);
            }}
          >
            <option value="">All</option>
            {PAYMENT_STATUSES.map((status) => (
              <option key={status} value={status}>
                {PAYMENT_LABELS[status].label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="orders-status">Order status</label>
          <select
            id="orders-status"
            value={orderStatus}
            onChange={(event) => {
              setOrderStatus(event.target.value);
            }}
          >
            <option value="">All</option>
            {ORDER_STATUSES.map((status) => (
              <option key={status} value={status}>
                {ORDER_LABELS[status].label}
              </option>
            ))}
          </select>
        </div>
      </fieldset>

      <div aria-busy={list.isPending || list.isRefetching}>
        {list.isPending ? <Loading>Loading orders…</Loading> : null}

        {list.isError && list.orders.length === 0 ? (
          <div className="orders-failed">
            <ErrorBanner error={list.error} />
            <button
              type="button"
              className="button"
              onClick={() => {
                void list.refetch();
              }}
            >
              Try again
            </button>
          </div>
        ) : null}

        {list.isSuccess && list.orders.length === 0 ? (
          <Empty>
            {filtered ? (
              'No orders match these filters.'
            ) : onlyMine ? (
              <>
                You have no orders yet. <Link to="/">Go to the shop</Link>
              </>
            ) : (
              'There are no orders yet.'
            )}
          </Empty>
        ) : null}

        {list.orders.length > 0 ? (
          <>
            <p className="orders-summary">
              {list.orders.length} {list.orders.length === 1 ? 'order' : 'orders'} shown
              {list.hasNextPage ? ', more available' : ''}
            </p>
            <OrdersTable orders={list.orders} showCustomer={!onlyMine} />
          </>
        ) : null}

        {list.isError && list.orders.length > 0 ? <ErrorBanner error={list.error} /> : null}

        {list.hasNextPage || loadMoreFailed ? (
          <p className="orders-more">
            <button
              type="button"
              className="button button-secondary"
              disabled={list.isFetchingNextPage}
              onClick={() => {
                void list.fetchNextPage();
              }}
            >
              {list.isFetchingNextPage ? 'Loading…' : loadMoreFailed ? 'Try again' : 'Load more'}
            </button>
          </p>
        ) : null}
      </div>
    </section>
  );
}
