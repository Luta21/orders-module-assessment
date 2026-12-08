import { sql, type Kysely } from 'kysely';

// Payment attempts and refunds (design sections 6 and 7). The partial unique indexes are the
// guarantees the flows lean on: one open attempt per order, an order paid once, one live order
// refund per order, one unapplied-payment refund per attempt.

const statements = [
  `create table payment_attempts (
    id uuid primary key default gen_random_uuid(),
    order_id uuid not null,
    provider text not null,
    provider_reference text not null,
    status text not null,
    amount_minor integer not null,
    currency text not null,
    failure_reason text,
    created_at timestamptz not null default now(),
    completed_at timestamptz,
    constraint payment_attempts_order_id_fk
      foreign key (order_id) references orders (id) on delete restrict,
    constraint payment_attempts_provider_reference_uq unique (provider_reference),
    -- cancelled: closed by expiry. succeeded_unapplied: money the provider reported that was
    -- not applied to the order (late, duplicate, or a different amount).
    constraint payment_attempts_status_chk
      check (status in ('initiated', 'succeeded', 'failed', 'succeeded_unapplied', 'cancelled')),
    constraint payment_attempts_amount_minor_chk check (amount_minor > 0),
    constraint payment_attempts_currency_chk check (currency in ('GBP', 'EUR'))
  )`,
  `create index payment_attempts_order_id_idx on payment_attempts (order_id)`,
  `create unique index payment_attempts_one_initiated_uq
    on payment_attempts (order_id) where status = 'initiated'`,
  `create unique index payment_attempts_one_succeeded_uq
    on payment_attempts (order_id) where status = 'succeeded'`,

  // attempt_id is the payment being reversed, for both kinds: an order refund names the order's
  // one succeeded attempt. unresolved_at is a flag, not a status: it marks a refund nobody has
  // a definite answer for, and a late answer from the provider can still apply and clear it.
  `create table refunds (
    id uuid primary key default gen_random_uuid(),
    order_id uuid not null,
    kind text not null,
    attempt_id uuid not null,
    amount_minor integer not null,
    currency text not null,
    status text not null,
    provider_reference text,
    failure_reason text,
    unresolved_at timestamptz,
    created_at timestamptz not null default now(),
    completed_at timestamptz,
    constraint refunds_order_id_fk
      foreign key (order_id) references orders (id) on delete restrict,
    constraint refunds_attempt_id_fk
      foreign key (attempt_id) references payment_attempts (id) on delete restrict,
    constraint refunds_kind_chk check (kind in ('order', 'unapplied_payment')),
    constraint refunds_status_chk check (status in ('requested', 'succeeded', 'failed')),
    constraint refunds_amount_minor_chk check (amount_minor > 0),
    constraint refunds_currency_chk check (currency in ('GBP', 'EUR')),
    constraint refunds_unresolved_chk check (
      unresolved_at is null
      or status = 'requested'
      or (kind = 'unapplied_payment' and status = 'failed')
    )
  )`,
  `create index refunds_order_id_idx on refunds (order_id)`,
  `create unique index refunds_one_order_refund_uq on refunds (order_id)
    where kind = 'order' and status in ('requested', 'succeeded')`,
  `create unique index refunds_one_unapplied_attempt_uq on refunds (attempt_id)
    where kind = 'unapplied_payment'`,
];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of statements) await sql.raw(statement).execute(db);
}
