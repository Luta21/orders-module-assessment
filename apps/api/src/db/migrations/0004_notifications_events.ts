import { sql, type Kysely } from 'kysely';

// The email outbox rows and the append-only audit trail (design sections 6 and 8).

const statements = [
  // One notification per (order, kind): the row, not a queue key, is the deduplication. last_error
  // holds { class, smtpCode, text } with the text cut and any address replaced.
  `create table email_notifications (
    id uuid primary key default gen_random_uuid(),
    order_id uuid not null,
    kind text not null,
    to_email text not null,
    status text not null,
    attempts integer not null default 0,
    last_error jsonb,
    message_id text,
    sent_at timestamptz,
    created_at timestamptz not null default now(),
    constraint email_notifications_order_id_fk
      foreign key (order_id) references orders (id) on delete restrict,
    constraint email_notifications_order_kind_uq unique (order_id, kind),
    constraint email_notifications_status_chk check (status in ('queued', 'sent', 'dead')),
    constraint email_notifications_attempts_chk check (attempts >= 0)
  )`,

  // One row for every guarded write that returned a row, written in the same transaction. The
  // data column holds ids and amounts, never an email address.
  `create table order_events (
    id bigint generated always as identity primary key,
    order_id uuid not null,
    type text not null,
    actor text not null,
    data jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now(),
    constraint order_events_order_id_fk
      foreign key (order_id) references orders (id) on delete restrict
  )`,
  `create index order_events_order_id_id_idx on order_events (order_id, id)`,
];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of statements) await sql.raw(statement).execute(db);
}
