import { sql, type Kysely } from 'kysely';

// Orders and their lines (design section 6). Money is integer minor units, kept inside int4 by
// the caps (unit price 500000, quantity 99, 20 lines: at most 1,217,700,000 with 23% VAT). Price,
// name, VAT rate and coupon are snapshots, so nothing here joins back to a catalogue price.

const statements = [
  `create table orders (
    id uuid primary key default gen_random_uuid(),
    order_number integer generated always as identity (start with 100001),
    customer_id text not null,
    customer_email text not null,
    delivery_country text not null,
    currency text not null,
    order_status text not null,
    payment_status text not null,
    subtotal_net_minor integer not null,
    discount_minor integer not null default 0,
    net_total_minor integer not null,
    vat_rate_bps integer not null,
    vat_minor integer not null,
    total_minor integer not null,
    coupon_code text,
    coupon_discount_bps integer,
    coupon_category text,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    paid_at timestamptz,
    expired_at timestamptz,
    refunded_at timestamptz,
    constraint orders_customer_id_fk
      foreign key (customer_id) references customers (id) on delete restrict,
    constraint orders_order_number_uq unique (order_number),
    constraint orders_delivery_country_chk check (delivery_country in ('GB', 'IE')),
    constraint orders_currency_chk check (currency in ('GBP', 'EUR')),
    -- The only five states an order can be in (design section 7, statuses and transitions).
    constraint orders_status_pair_chk check ((payment_status, order_status) in (
      ('pending', 'pending'),
      ('paid', 'confirmed'),
      ('expired', 'cancelled'),
      ('refund_pending', 'confirmed'),
      ('refunded', 'refunded')
    )),
    constraint orders_net_total_chk check (net_total_minor = subtotal_net_minor - discount_minor),
    constraint orders_total_chk check (total_minor = net_total_minor + vat_minor),
    -- A zero-value order would fail deep in the payment flow, so it cannot exist (call C23).
    constraint orders_total_positive_chk check (total_minor > 0),
    constraint orders_amounts_chk check (
      subtotal_net_minor > 0
      and discount_minor >= 0
      and discount_minor <= subtotal_net_minor
      and vat_minor >= 0
      and vat_rate_bps >= 0
    )
  )`,
  // "My orders", newest first: keyset pagination on order_number within one customer.
  `create index orders_customer_order_number_idx on orders (customer_id, order_number desc)`,
  // The sweeper reads overdue unpaid orders only, so the index holds just those.
  `create index orders_pending_expires_at_idx on orders (expires_at)
    where payment_status = 'pending'`,

  `create table order_lines (
    id uuid primary key default gen_random_uuid(),
    order_id uuid not null,
    product_id text not null,
    product_name text not null,
    category text,
    quantity integer not null,
    unit_net_minor integer not null,
    line_net_minor integer not null,
    line_discount_minor integer not null default 0,
    constraint order_lines_order_id_fk
      foreign key (order_id) references orders (id) on delete restrict,
    -- RESTRICT: a refund must still be able to put the units back on the product.
    constraint order_lines_product_id_fk
      foreign key (product_id) references products (id) on delete restrict,
    constraint order_lines_order_product_uq unique (order_id, product_id),
    constraint order_lines_quantity_chk check (quantity between 1 and 99),
    constraint order_lines_amounts_chk check (
      unit_net_minor between 1 and 500000
      and line_net_minor = unit_net_minor * quantity
      and line_discount_minor between 0 and line_net_minor
    )
  )`,
];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of statements) await sql.raw(statement).execute(db);
}
