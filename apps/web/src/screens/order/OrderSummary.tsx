import type { OrderDetailDto } from '@orders/shared';
import { Badge, Money } from '../../components/index.ts';
import { formatBps, formatTime } from './format.ts';
import { ORDER_STATUS, PAYMENT_STATUS } from './labels.ts';

// The top of the page: who and when, the two statuses, the lines and the totals. Every amount is
// what the server sent, shown with `Money`; the only arithmetic is none (the VAT rate is a label).

export function OrderHeader({ order }: { order: OrderDetailDto }) {
  const payment = PAYMENT_STATUS[order.paymentStatus];
  const status = ORDER_STATUS[order.orderStatus];
  return (
    <header className="order-header">
      <h1>Order {order.orderRef}</h1>
      <div className="order-statuses">
        <p>
          <span className="order-label">Order status</span>{' '}
          <Badge tone={status.tone}>{status.label}</Badge>
        </p>
        <p>
          <span className="order-label">Payment status</span>{' '}
          <Badge tone={payment.tone}>{payment.label}</Badge>
        </p>
      </div>
      <p className="order-meta">
        Placed by {order.customerName} on{' '}
        <time dateTime={order.createdAt}>{formatTime(order.createdAt)}</time>
      </p>
    </header>
  );
}

export function OrderLines({ order }: { order: OrderDetailDto }) {
  return (
    <section aria-labelledby="order-lines-title" className="card">
      <h2 id="order-lines-title">Items</h2>
      <table className="table-cards order-lines">
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col">Quantity</th>
            <th scope="col">Unit price</th>
            <th scope="col">Line total</th>
          </tr>
        </thead>
        <tbody>
          {order.lines.map((line) => (
            <tr key={line.id}>
              <td data-label="Product">{line.name}</td>
              <td data-label="Quantity">{line.quantity}</td>
              <td data-label="Unit price">
                <Money minor={line.unitNetMinor} currency={order.currency} />
              </td>
              <td data-label="Line total">
                <span>
                  <Money minor={line.lineNetAfterDiscountMinor} currency={order.currency} />
                  {line.lineDiscountMinor > 0 ? (
                    <small className="order-line-discount">
                      {' '}
                      after a discount of{' '}
                      <Money minor={line.lineDiscountMinor} currency={order.currency} />
                    </small>
                  ) : null}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="order-hint">Prices exclude VAT; VAT is added below.</p>
    </section>
  );
}

export function OrderTotals({ order }: { order: OrderDetailDto }) {
  const { currency } = order;
  return (
    <section aria-labelledby="order-totals-title" className="card">
      <h2 id="order-totals-title">Totals</h2>
      <dl className="order-totals">
        <div>
          <dt>Subtotal</dt>
          <dd>
            <Money minor={order.subtotalNetMinor} currency={currency} />
          </dd>
        </div>
        {order.discountMinor > 0 ? (
          <div>
            <dt>
              Discount
              {order.coupon ? (
                <>
                  {' '}
                  (coupon {order.coupon.code}, {formatBps(order.coupon.discountBps)}% off
                  {order.coupon.category ? ` ${order.coupon.category}` : ''})
                </>
              ) : null}
            </dt>
            <dd>
              <span aria-hidden="true">−</span>
              <span className="visually-hidden">minus </span>
              <Money minor={order.discountMinor} currency={currency} />
            </dd>
          </div>
        ) : null}
        <div>
          <dt>Net total</dt>
          <dd>
            <Money minor={order.netTotalMinor} currency={currency} />
          </dd>
        </div>
        <div>
          <dt>VAT ({formatBps(order.vatRateBps)}%)</dt>
          <dd>
            <Money minor={order.vatMinor} currency={currency} />
          </dd>
        </div>
        <div className="order-total">
          <dt>Total</dt>
          <dd>
            <Money minor={order.totalMinor} currency={currency} />
          </dd>
        </div>
      </dl>
    </section>
  );
}
