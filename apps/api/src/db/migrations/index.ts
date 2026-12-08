import type { Migration } from 'kysely/migration';
import * as customersCatalog from './0001_customers_catalog.ts';
import * as orders from './0002_orders.ts';
import * as paymentsRefunds from './0003_payments_refunds.ts';
import * as notificationsEvents from './0004_notifications_events.ts';
import * as idempotencyWebhooksSimulator from './0005_idempotency_webhooks_simulator.ts';

// An explicit list, not a folder scan: a file that is not named here never runs, and the order
// is the order of the keys (Kysely sorts them). A key is a migration's permanent name in the
// `kysely_migration` table, so it never changes once applied. Migrations are forward-only.
export const migrations: Record<string, Migration> = {
  '0001_customers_catalog': customersCatalog,
  '0002_orders': orders,
  '0003_payments_refunds': paymentsRefunds,
  '0004_notifications_events': notificationsEvents,
  '0005_idempotency_webhooks_simulator': idempotencyWebhooksSimulator,
};
