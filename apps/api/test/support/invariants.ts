import { sql, type Kysely } from 'kysely';
import type { Database } from '../../src/db/types.ts';

// The invariant checker of design section 13. After an integration test that creates orders, these
// identities must hold across rows, whatever the test did:
//
//   [stock]          each product's stock equals its starting stock minus the units held by orders in
//                    `pending`, `paid` and `refund_pending`
//   [counters]       each customer's `completed_orders_count` equals its starting value plus the orders
//                    that were paid (`paid_at` set); `abandoned_orders_count` plus the `expired` ones
//   [paid-family]    an order in `paid`, `refund_pending` or `refunded` has exactly one `succeeded`
//                    attempt and exactly one notification
//   [refund-pending] a `refund_pending` order has exactly one `requested` refund of kind `order`
//   [open-attempt]   no `initiated` attempt sits on an order that is not `pending`
//
// A failure throws one Error that lists every violated identity, each line starting with its tag.
//
// "Starting" means the state before any order existed. `captureBaseline` takes it from whatever the
// database holds now, by taking each order's effect back out, so it gives the same baseline before
// or after a factory order is made (a factory sets a status directly and does not bump a counter the
// way the real payment would; the identity then fails against a baseline taken before it, which is
// the point of having it). Products and customers created after the baseline are not checked.

export type Baseline = {
  stock: Map<string, number>;
  counters: Map<string, { completed: number; abandoned: number }>;
};

type StockRow = { id: string; in_stock: number; held: number };
type CustomerRow = {
  id: string;
  completed: number;
  abandoned: number;
  paid: number;
  expired: number;
};

async function stockRows(db: Kysely<Database>): Promise<StockRow[]> {
  const { rows } = await sql<StockRow>`
    select p.id, p.in_stock, coalesce(h.held, 0)::int as held
    from products p
    left join (
      select ol.product_id, sum(ol.quantity)::int as held
      from order_lines ol
      join orders o on o.id = ol.order_id
      where o.payment_status in ('pending', 'paid', 'refund_pending')
      group by ol.product_id
    ) h on h.product_id = p.id
    order by p.id`.execute(db);
  return rows;
}

async function customerRows(db: Kysely<Database>): Promise<CustomerRow[]> {
  const { rows } = await sql<CustomerRow>`
    select c.id,
           c.completed_orders_count as completed,
           c.abandoned_orders_count as abandoned,
           count(o.id) filter (where o.paid_at is not null)::int as paid,
           count(o.id) filter (where o.payment_status = 'expired')::int as expired
    from customers c
    left join orders o on o.customer_id = c.id
    group by c.id
    order by c.id`.execute(db);
  return rows;
}

export async function captureBaseline(db: Kysely<Database>): Promise<Baseline> {
  const stock = new Map<string, number>();
  for (const row of await stockRows(db)) stock.set(row.id, row.in_stock + row.held);
  const counters = new Map<string, { completed: number; abandoned: number }>();
  for (const row of await customerRows(db)) {
    counters.set(row.id, {
      completed: row.completed - row.paid,
      abandoned: row.abandoned - row.expired,
    });
  }
  return { stock, counters };
}

export async function assertInvariants(db: Kysely<Database>, baseline: Baseline): Promise<void> {
  const violations: string[] = [];

  for (const row of await stockRows(db)) {
    const start = baseline.stock.get(row.id);
    if (start === undefined) continue;
    const expected = start - row.held;
    if (row.in_stock !== expected) {
      violations.push(
        `[stock] product ${row.id} has ${row.in_stock} in stock, expected ${expected} ` +
          `(starting ${start} minus ${row.held} held by pending, paid and refund_pending orders)`,
      );
    }
  }

  for (const row of await customerRows(db)) {
    const start = baseline.counters.get(row.id);
    if (start === undefined) continue;
    if (row.completed !== start.completed + row.paid) {
      violations.push(
        `[counters] customer ${row.id}: completed_orders_count is ${row.completed}, expected ` +
          `${start.completed + row.paid} (starting ${start.completed} plus ${row.paid} paid orders)`,
      );
    }
    if (row.abandoned !== start.abandoned + row.expired) {
      violations.push(
        `[counters] customer ${row.id}: abandoned_orders_count is ${row.abandoned}, expected ` +
          `${start.abandoned + row.expired} (starting ${start.abandoned} plus ${row.expired} expired orders)`,
      );
    }
  }

  const paidFamily = await sql<{
    order_number: number;
    payment_status: string;
    succeeded: number;
    notifications: number;
  }>`
    select o.order_number, o.payment_status,
           (select count(*)::int from payment_attempts a
             where a.order_id = o.id and a.status = 'succeeded') as succeeded,
           (select count(*)::int from email_notifications n where n.order_id = o.id) as notifications
    from orders o
    where o.payment_status in ('paid', 'refund_pending', 'refunded')
    order by o.order_number`.execute(db);
  for (const row of paidFamily.rows) {
    const who = `order ORD-${row.order_number} (${row.payment_status})`;
    if (row.succeeded !== 1) {
      violations.push(`[paid-family] ${who} has ${row.succeeded} succeeded attempts, expected 1`);
    }
    if (row.notifications !== 1) {
      violations.push(`[paid-family] ${who} has ${row.notifications} notifications, expected 1`);
    }
  }

  const refundPending = await sql<{ order_number: number; requested: number }>`
    select o.order_number,
           (select count(*)::int from refunds r
             where r.order_id = o.id and r.kind = 'order' and r.status = 'requested') as requested
    from orders o
    where o.payment_status = 'refund_pending'
    order by o.order_number`.execute(db);
  for (const row of refundPending.rows) {
    if (row.requested !== 1) {
      violations.push(
        `[refund-pending] order ORD-${row.order_number} (refund_pending) has ${row.requested} ` +
          `requested order refunds, expected 1`,
      );
    }
  }

  const open = await sql<{ order_number: number; payment_status: string; attempt_id: string }>`
    select o.order_number, o.payment_status, a.id as attempt_id
    from payment_attempts a
    join orders o on o.id = a.order_id
    where a.status = 'initiated' and o.payment_status <> 'pending'
    order by o.order_number, a.id`.execute(db);
  for (const row of open.rows) {
    violations.push(
      `[open-attempt] order ORD-${row.order_number} (${row.payment_status}) has an initiated ` +
        `attempt ${row.attempt_id}`,
    );
  }

  if (violations.length > 0) {
    throw new Error(
      `${violations.length} invariant violation(s):\n${violations.map((v) => `  ${v}`).join('\n')}`,
    );
  }
}
