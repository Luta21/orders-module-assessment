import type { OrderListItemDto } from '@orders/shared';
import { Link } from 'react-router';
import { Badge, Money } from '../../components/index.ts';
import { formatWhen, itemsText, ORDER_LABELS, PAYMENT_LABELS } from './labels.ts';

/**
 * The list as a table that collapses to stacked cards under 640 px (`.table-cards`, base.css): each
 * cell carries its column name in `data-label`. The customer column is shown only when the list is
 * not limited to one customer. The list has no email address, so none is shown.
 */
export function OrdersTable({
  orders,
  showCustomer,
}: {
  orders: OrderListItemDto[];
  showCustomer: boolean;
}) {
  return (
    <table className="table-cards orders-table">
      <caption className="visually-hidden">Orders, newest first</caption>
      <thead>
        <tr>
          <th scope="col">Order</th>
          {showCustomer ? <th scope="col">Customer</th> : null}
          <th scope="col">Placed</th>
          <th scope="col">Payment</th>
          <th scope="col">Status</th>
          <th scope="col">Items</th>
          <th scope="col">Total</th>
        </tr>
      </thead>
      <tbody>
        {orders.map((order) => {
          const payment = PAYMENT_LABELS[order.paymentStatus];
          const status = ORDER_LABELS[order.orderStatus];
          return (
            <tr key={order.id}>
              <td data-label="Order">
                <Link to={`/orders/${order.id}`}>{order.orderRef}</Link>
              </td>
              {showCustomer ? <td data-label="Customer">{order.customerName}</td> : null}
              <td data-label="Placed">
                <time dateTime={order.createdAt}>{formatWhen(order.createdAt)}</time>
              </td>
              <td data-label="Payment">
                <Badge tone={payment.tone}>{payment.label}</Badge>
              </td>
              <td data-label="Status">
                <Badge tone={status.tone}>{status.label}</Badge>
              </td>
              <td data-label="Items">{itemsText(order.unitCount)}</td>
              <td data-label="Total">
                <Money minor={order.totalMinor} currency={order.currency} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
