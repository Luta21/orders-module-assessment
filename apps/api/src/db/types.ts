import type {
  AttemptStatus,
  Category,
  Country,
  Currency,
  EventActor,
  EventType,
  NotificationStatus,
  OrderStatus,
  PaymentStatus,
  RefundKind,
  RefundStatus,
} from '@orders/shared';
import type { ColumnType, Generated, GeneratedAlways, Selectable } from 'kysely';

// One hand-written interface per table of design section 6, in the database's own snake_case (no
// CamelCasePlugin: a column name in a query is the column name in the table). Closed lists come
// from `shared`, so the database types and the API types cannot drift apart. The migrations in
// `./migrations` are the source of truth for constraints; these types are only the shape.

// timestamptz comes back from `pg` as a Date; a write may pass a Date or the text of a timestamp.
type Timestamp = ColumnType<Date, Date | string, Date | string>;

// A timestamptz with a database default (`created_at`): the same, and an insert may leave it out.
// Not `Generated<Timestamp>`: Kysely's `Generated<S>` is `ColumnType<S, S | undefined, S>`, so a
// ColumnType inside it makes the type a read gives back the ColumnType object, not a Date.
type TimestampDefault = ColumnType<Date, Date | string | undefined, Date | string>;

// jsonb is written as text (JSON.stringify) and read back parsed.
type Json<T> = ColumnType<T, string, string>;

export interface CustomersTable {
  id: string;
  name: string;
  email: string;
  delivery_country: Country;
  order_currency: Currency;
  completed_orders_count: Generated<number>;
  abandoned_orders_count: Generated<number>;
}

export interface DiscountCouponsTable {
  id: Generated<string>;
  customer_id: string;
  code: string;
  expired: Generated<boolean>;
  discount_bps: number;
  category: Category | null;
}

export interface ProductsTable {
  id: string;
  name: string;
  short_description: Generated<string>;
  in_stock: number;
  allow_selling_when_out_of_stock: Generated<boolean>;
  category: Category | null;
  price_gbp_minor: number | null;
  price_eur_minor: number | null;
}

export interface OrdersTable {
  id: Generated<string>;
  // Identity "always": the database numbers orders, starting at 100001; never inserted.
  order_number: GeneratedAlways<number>;
  customer_id: string;
  customer_email: string;
  delivery_country: Country;
  currency: Currency;
  order_status: OrderStatus;
  payment_status: PaymentStatus;
  subtotal_net_minor: number;
  discount_minor: Generated<number>;
  net_total_minor: number;
  vat_rate_bps: number;
  vat_minor: number;
  total_minor: number;
  coupon_code: string | null;
  coupon_discount_bps: number | null;
  coupon_category: Category | null;
  created_at: TimestampDefault;
  expires_at: Timestamp;
  paid_at: Timestamp | null;
  expired_at: Timestamp | null;
  refunded_at: Timestamp | null;
}

export interface OrderLinesTable {
  id: Generated<string>;
  order_id: string;
  product_id: string;
  product_name: string;
  category: Category | null;
  quantity: number;
  unit_net_minor: number;
  line_net_minor: number;
  line_discount_minor: Generated<number>;
}

export interface PaymentAttemptsTable {
  id: Generated<string>;
  order_id: string;
  provider: string;
  provider_reference: string;
  status: AttemptStatus;
  amount_minor: number;
  currency: Currency;
  failure_reason: string | null;
  created_at: TimestampDefault;
  completed_at: Timestamp | null;
}

export interface RefundsTable {
  id: Generated<string>;
  order_id: string;
  kind: RefundKind;
  // The payment being reversed, for both kinds.
  attempt_id: string;
  amount_minor: number;
  currency: Currency;
  status: RefundStatus;
  provider_reference: string | null;
  failure_reason: string | null;
  // A flag, not a status: set while nobody has a definite answer from the provider.
  unresolved_at: Timestamp | null;
  created_at: TimestampDefault;
  completed_at: Timestamp | null;
}

// What the notification handler records about a failed send (design section 8): the error
// class, the SMTP code, and at most 200 characters of the reply with addresses replaced.
export type NotificationError = { class: string; smtpCode: number | null; text: string };

export interface EmailNotificationsTable {
  id: Generated<string>;
  order_id: string;
  kind: string;
  to_email: string;
  status: NotificationStatus;
  attempts: Generated<number>;
  last_error: ColumnType<NotificationError | null, string | null, string | null>;
  message_id: string | null;
  sent_at: Timestamp | null;
  created_at: TimestampDefault;
}

export interface OrderEventsTable {
  // bigint comes back from `pg` as a string.
  id: GeneratedAlways<string>;
  order_id: string;
  type: EventType;
  actor: EventActor;
  data: Json<Record<string, unknown>>;
  created_at: TimestampDefault;
}

export interface IdempotencyKeysTable {
  scope: string;
  key: string;
  request_hash: string;
  order_id: string | null;
  created_at: TimestampDefault;
}

export interface WebhookEventsTable {
  provider: string;
  event_id: string;
  received_at: TimestampDefault;
}

export interface SimulatorDecisionsTable {
  provider_reference: string;
  decision: string;
  event_id: string;
  decided_at: TimestampDefault;
}

export interface Database {
  customers: CustomersTable;
  discount_coupons: DiscountCouponsTable;
  products: ProductsTable;
  orders: OrdersTable;
  order_lines: OrderLinesTable;
  payment_attempts: PaymentAttemptsTable;
  refunds: RefundsTable;
  email_notifications: EmailNotificationsTable;
  order_events: OrderEventsTable;
  idempotency_keys: IdempotencyKeysTable;
  webhook_events: WebhookEventsTable;
  simulator_decisions: SimulatorDecisionsTable;
}

export type CustomerRow = Selectable<CustomersTable>;
export type ProductRow = Selectable<ProductsTable>;
export type OrderRow = Selectable<OrdersTable>;
export type OrderLineRow = Selectable<OrderLinesTable>;
export type AttemptRow = Selectable<PaymentAttemptsTable>;
export type RefundRow = Selectable<RefundsTable>;
export type NotificationRow = Selectable<EmailNotificationsTable>;
