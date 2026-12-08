import { sql, type Kysely } from 'kysely';

// Customers, their coupons and the product catalogue (design section 6). The tables mirror the
// brief's seeded structures, normalised. Constraints are named `<table>_<rule>_chk|uq|fk` so a
// test, and a log line, can say which rule a bad row broke. Migrations are forward-only.

const statements = [
  `create table customers (
    id text primary key,
    name text not null,
    email text not null,
    delivery_country text not null,
    order_currency text not null,
    completed_orders_count integer not null default 0,
    abandoned_orders_count integer not null default 0,
    constraint customers_delivery_country_chk check (delivery_country in ('GB', 'IE')),
    constraint customers_order_currency_chk check (order_currency in ('GBP', 'EUR')),
    constraint customers_completed_orders_count_chk check (completed_orders_count >= 0),
    constraint customers_abandoned_orders_count_chk check (abandoned_orders_count >= 0)
  )`,
  // The lookup lower-cases the email, so the same address in another case is the same customer.
  `create unique index customers_email_uq on customers (lower(email))`,

  // The percentage is stored as integer basis points (1 to 9999): a numeric column would round
  // more than two decimals silently, and 0% and 100% are not discounts the module can apply.
  `create table discount_coupons (
    id uuid primary key default gen_random_uuid(),
    customer_id text not null,
    code text not null,
    expired boolean not null default false,
    discount_bps integer not null,
    category text,
    constraint discount_coupons_customer_id_fk
      foreign key (customer_id) references customers (id) on delete restrict,
    constraint discount_coupons_category_chk
      check (category is null or category in ('furniture', 'electronics')),
    constraint discount_coupons_discount_bps_chk check (discount_bps between 1 and 9999)
  )`,
  `create unique index discount_coupons_customer_code_uq
    on discount_coupons (customer_id, upper(code))`,

  // A price is in minor units and at most 500000, so the largest legal cart stays inside int4
  // (call C22). A missing price means the product cannot be bought in that currency. Negative
  // stock is units on backorder, allowed only where selling out of stock is allowed.
  `create table products (
    id text primary key,
    name text not null,
    short_description text not null default '',
    in_stock integer not null,
    allow_selling_when_out_of_stock boolean not null default false,
    category text,
    price_gbp_minor integer,
    price_eur_minor integer,
    constraint products_price_gbp_minor_chk
      check (price_gbp_minor is null or price_gbp_minor between 1 and 500000),
    constraint products_price_eur_minor_chk
      check (price_eur_minor is null or price_eur_minor between 1 and 500000),
    constraint products_in_stock_chk check (in_stock >= 0 or allow_selling_when_out_of_stock)
  )`,
];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of statements) await sql.raw(statement).execute(db);
}
