import { sql, type Kysely } from 'kysely';

// Idempotency keys, webhook de-duplication and the payment simulator's decisions (design
// sections 6, 8 and 9). The created_at and received_at indexes serve the daily cleanup job.

const statements = [
  // order_id is set in the creating transaction, so a committed row always has it; a replay
  // reads the order back through it (no response body is stored).
  `create table idempotency_keys (
    scope text not null,
    key text not null,
    request_hash text not null,
    order_id uuid,
    created_at timestamptz not null default now(),
    primary key (scope, key),
    constraint idempotency_keys_order_id_fk
      foreign key (order_id) references orders (id) on delete restrict
  )`,
  `create index idempotency_keys_created_at_idx on idempotency_keys (created_at)`,

  `create table webhook_events (
    provider text not null,
    event_id text not null,
    received_at timestamptz not null default now(),
    primary key (provider, event_id)
  )`,
  `create index webhook_events_received_at_idx on webhook_events (received_at)`,

  // Simulator namespace only: one decision per reference, and the event id every delivery of
  // that decision carries. Deleted together with the simulator in production.
  `create table simulator_decisions (
    provider_reference text primary key,
    decision text not null,
    event_id text not null,
    decided_at timestamptz not null default now()
  )`,
];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of statements) await sql.raw(statement).execute(db);
}
