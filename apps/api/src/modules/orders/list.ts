import type { OrderListQuery, OrderListResponse } from '@orders/shared';
import { sql } from 'kysely';
import type { Db } from '../../db/tx.ts';
import { AppError } from '../../http/errors.ts';
import { availableActions } from './transitions.ts';

// The orders list (design section 9, `GET /orders`): one keyset read on `order_number`, newest first,
// with the customer's name, the line and unit counts and the database clock in the same statement as
// the rows they describe. It writes nothing. An order's address is never selected, so no row of the
// list can carry one.

// The database's clock, read once per statement: an uncorrelated scalar sub-select is an InitPlan, so
// every row of the page sees the same instant (a bare `clock_timestamp()` in the select list is
// evaluated per row). `clock_timestamp()` and not `now()`: inside a transaction that waited, `now()` is
// the time the transaction started. The `availableActions` of every item and the `serverNow` the client
// counts down from are this one reading.
const databaseClock = sql<Date>`(select clock_timestamp())`;

export async function listOrders(db: Db, query: OrderListQuery): Promise<OrderListResponse> {
  if (query.customerId !== undefined) {
    const customer = await db
      .selectFrom('customers')
      .select('id')
      .where('id', '=', query.customerId)
      .executeTakeFirst();
    if (!customer) throw new AppError('customer_not_found');
  }

  // The counts are cast in SQL: `count` and `sum` are bigint, which the driver returns as a string.
  let page = db
    .selectFrom('orders')
    .innerJoin('customers', 'customers.id', 'orders.customer_id')
    .select([
      'orders.id',
      'orders.order_number',
      'orders.customer_id',
      'customers.name as customer_name',
      'orders.currency',
      'orders.payment_status',
      'orders.order_status',
      'orders.total_minor',
      'orders.created_at',
      'orders.expires_at',
      sql<number>`(select count(*)::int from order_lines where order_lines.order_id = orders.id)`.as(
        'line_count',
      ),
      sql<number>`(select coalesce(sum(order_lines.quantity), 0)::int from order_lines
        where order_lines.order_id = orders.id)`.as('unit_count'),
      databaseClock.as('server_now'),
    ]);
  if (query.cursor !== undefined) {
    page = page.where('orders.order_number', '<', Number(query.cursor));
  }
  if (query.customerId !== undefined) {
    page = page.where('orders.customer_id', '=', query.customerId);
  }
  if (query.paymentStatus !== undefined) {
    page = page.where('orders.payment_status', '=', query.paymentStatus);
  }
  if (query.orderStatus !== undefined) {
    page = page.where('orders.order_status', '=', query.orderStatus);
  }

  // One row more than the page, to know whether another page exists: a page that is exactly full with
  // nothing after it has no cursor.
  const rows = await page
    .orderBy('orders.order_number', 'desc')
    .limit(query.limit + 1)
    .execute();
  const shown = rows.slice(0, query.limit);
  const last = shown.at(-1);
  const nextCursor = rows.length > query.limit && last ? String(last.order_number) : null;

  // A page with no rows has no clock to read from, so it asks for one (the same expression).
  const serverNow = rows[0]
    ? rows[0].server_now
    : (await sql<{ server_now: Date }>`select ${databaseClock} as server_now`.execute(db)).rows[0]
        ?.server_now;
  if (!serverNow) throw new Error('the database did not answer its clock');
  const serverNowIso = serverNow.toISOString();

  return {
    items: shown.map((row) => {
      const expiresAt = row.expires_at.toISOString();
      return {
        id: row.id,
        orderNumber: row.order_number,
        orderRef: `ORD-${String(row.order_number)}`,
        customerId: row.customer_id,
        customerName: row.customer_name,
        currency: row.currency,
        paymentStatus: row.payment_status,
        orderStatus: row.order_status,
        totalMinor: row.total_minor,
        lineCount: row.line_count,
        unitCount: row.unit_count,
        createdAt: row.created_at.toISOString(),
        expiresAt,
        availableActions: availableActions(
          { paymentStatus: row.payment_status, expiresAt },
          serverNowIso,
        ),
      };
    }),
    nextCursor,
    serverNow: serverNowIso,
  };
}
