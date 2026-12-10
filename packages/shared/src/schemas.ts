import { z } from 'zod';
import {
  ATTEMPT_STATUSES,
  AVAILABILITY,
  AVAILABLE_ACTIONS,
  CATEGORIES,
  COUNTRIES,
  COUPON_REJECTIONS,
  CURRENCIES,
  EVENT_ACTORS,
  EVENT_TYPES,
  NOTIFICATION_STATUSES,
  ORDER_STATUSES,
  PAYMENT_STATUSES,
  REFUND_KINDS,
  REFUND_STATUSES,
} from './enums.ts';
import { ERROR_CODES } from './errors.ts';
import type { ErrorCode } from './errors.ts';

// One Zod schema, and the type inferred from it, for every API shape (design sections 7 to 9). The
// API validates requests and serialises responses through these, and the web client parses with
// the same objects, so a shape is written once.
//
// Requests are strict: an unknown member is a 400, so a misspelt field is not silently ignored.
// Responses strip unknown members on parse, so a serialiser that goes through its schema cannot
// leak a column the schema does not name (an email on the orders list, for example).
// Money is integer minor units: a non-negative safe integer that fits the database's int4.

// Closed lists that only the API shapes use. The lists shared with the database are in enums.ts.
export const NOTIFICATION_KINDS = ['order_confirmation'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const SIMULATOR_DECISIONS = ['approve', 'decline'] as const;
export type SimulatorDecision = (typeof SIMULATOR_DECISIONS)[number];

// `backorder`: part of a line would be backordered. `insufficient_stock`: a shortage on a product
// that cannot be backordered, reported on a quote instead of failing it (design section 9).
export const QUOTE_WARNING_CODES = ['backorder', 'insufficient_stock'] as const;
export type QuoteWarningCode = (typeof QUOTE_WARNING_CODES)[number];

export const PRODUCT_NOT_PURCHASABLE_REASONS = ['no_price_in_currency', 'unknown_product'] as const;
export type ProductNotPurchasableReason = (typeof PRODUCT_NOT_PURCHASABLE_REASONS)[number];

const INT4_MAX = 2_147_483_647;

/** A non-negative safe integer that fits int4. Never a float, never a string. */
const MinorUnits = z.int().min(0).max(INT4_MAX);
/** ISO-8601 UTC, such as 2026-12-09T10:00:00.000Z. */
const IsoTimestamp = z.iso.datetime();
const Uuid = z.uuid();
/** Ids of customers and products are text in the seed data (`cus_alice`, `prod_sofa`). */
const TextId = z.string().min(1).max(64);
const Currency = z.enum(CURRENCIES);
const Country = z.enum(COUNTRIES);
const Category = z.enum(CATEGORIES);
const PaymentStatus = z.enum(PAYMENT_STATUSES);
const OrderStatus = z.enum(ORDER_STATUSES);
const AvailableActions = z.array(z.enum(AVAILABLE_ACTIONS));
/** Trimmed and lower-cased once, here, then checked as an address of at most 254 characters. */
const Email = z.string().trim().toLowerCase().pipe(z.email().max(254));

// ---- customers and catalogue -------------------------------------------------------------------

export const CustomerLookupRequest = z.strictObject({ email: Email });
export type CustomerLookupRequest = z.infer<typeof CustomerLookupRequest>;

export const CustomerDto = z.object({
  id: TextId,
  name: z.string(),
  deliveryCountry: Country,
  orderCurrency: Currency,
});
export type CustomerDto = z.infer<typeof CustomerDto>;

export const ProductDto = z.object({
  id: TextId,
  name: z.string(),
  shortDescription: z.string(),
  category: Category.nullable(),
  /** The price excluding VAT, in the customer's currency. */
  unitNetMinor: MinorUnits,
  currency: Currency,
  availability: z.enum(AVAILABILITY),
  /** 0 when sold out, 99 when it can be backordered, otherwise the smaller of 99 and the stock. */
  maxQuantity: z.int().min(0).max(99),
});
export type ProductDto = z.infer<typeof ProductDto>;

// ---- quote and order creation ------------------------------------------------------------------

const CartLineRequest = z.strictObject({
  productId: TextId,
  /** Per request line; the merged quantity per product is checked again by the service. */
  quantity: z.int().min(1).max(99),
});

export const QuoteRequest = z.strictObject({
  email: Email,
  lines: z.array(CartLineRequest).min(1).max(50),
  /** At most 64 characters; blank means no coupon. The service trims and upper-cases it. */
  couponCode: z.string().max(64).optional(),
});
export type QuoteRequest = z.infer<typeof QuoteRequest>;

export const CreateOrderRequest = QuoteRequest.extend({
  /** The total the customer last saw; a different computed total is 409 `price_changed`. */
  expectedTotalMinor: z.int().positive().max(INT4_MAX).optional(),
});
export type CreateOrderRequest = z.infer<typeof CreateOrderRequest>;

const Totals = z.object({
  subtotalNetMinor: MinorUnits,
  discountMinor: MinorUnits,
  netTotalMinor: MinorUnits,
  vatRateBps: z.int().min(0).max(10_000),
  vatMinor: MinorUnits,
  totalMinor: MinorUnits,
});

const QuoteLineDto = z.object({
  productId: TextId,
  name: z.string(),
  category: Category.nullable(),
  quantity: z.int().min(1),
  unitNetMinor: MinorUnits,
  lineNetMinor: MinorUnits,
  lineDiscountMinor: MinorUnits,
  lineNetAfterDiscountMinor: MinorUnits,
});

const CouponQuote = z.discriminatedUnion('applied', [
  z.object({
    applied: z.literal(true),
    code: z.string(),
    discountBps: z.int().min(1).max(9999),
    category: Category.nullable(),
  }),
  z.object({
    applied: z.literal(false),
    code: z.string(),
    reason: z.enum(COUPON_REJECTIONS),
  }),
]);

const QuoteWarning = z.object({
  code: z.enum(QUOTE_WARNING_CODES),
  productId: TextId,
  requested: z.int().min(1),
  /** Units that could be supplied now; never negative. */
  available: z.int().min(0),
});

export const QuoteResponse = Totals.extend({
  currency: Currency,
  deliveryCountry: Country,
  lines: z.array(QuoteLineDto),
  /** Null when no code was sent. A code that cannot be applied comes back with its reason. */
  coupon: CouponQuote.nullable(),
  warnings: z.array(QuoteWarning),
});
export type QuoteResponse = z.infer<typeof QuoteResponse>;

// ---- orders ------------------------------------------------------------------------------------

export const AttemptDto = z.object({
  id: Uuid,
  status: z.enum(ATTEMPT_STATUSES),
  amountMinor: MinorUnits,
  currency: Currency,
  /** The UI needs it to call the simulator's decision route. */
  providerReference: z.string().min(1),
  failureReason: z.string().nullable(),
  createdAt: IsoTimestamp,
  completedAt: IsoTimestamp.nullable(),
});
export type AttemptDto = z.infer<typeof AttemptDto>;

export const RefundDto = z.object({
  id: Uuid,
  kind: z.enum(REFUND_KINDS),
  status: z.enum(REFUND_STATUSES),
  amountMinor: MinorUnits,
  currency: Currency,
  failureReason: z.string().nullable(),
  /** The payment attempt being refunded; always set. */
  attemptId: Uuid,
  /** When nobody had a definite answer from the provider; null while the refund is not flagged. */
  unresolvedAt: IsoTimestamp.nullable(),
  createdAt: IsoTimestamp,
  completedAt: IsoTimestamp.nullable(),
});
export type RefundDto = z.infer<typeof RefundDto>;

export const NotificationDto = z.object({
  id: Uuid,
  kind: z.enum(NOTIFICATION_KINDS),
  status: z.enum(NOTIFICATION_STATUSES),
  toEmail: z.string(),
  attempts: z.int().min(0),
  /** A short description of the last failed send, or null. Never carries an address (design section 6). */
  lastError: z.string().nullable(),
  sentAt: IsoTimestamp.nullable(),
  createdAt: IsoTimestamp,
});
export type NotificationDto = z.infer<typeof NotificationDto>;

export const OrderEventDto = z.object({
  /** A bigint column: the database driver returns it as a string. */
  id: z.string().regex(/^\d+$/),
  type: z.enum(EVENT_TYPES),
  actor: z.enum(EVENT_ACTORS),
  data: z.record(z.string(), z.unknown()),
  createdAt: IsoTimestamp,
});
export type OrderEventDto = z.infer<typeof OrderEventDto>;

const OrderLineDto = QuoteLineDto.extend({ id: Uuid });

const OrderFlags = z.object({
  /** A refund has no definite answer from the provider (`unresolvedAt` is set on one). */
  hasUnresolvedRefund: z.boolean(),
  /** An attempt is `succeeded_unapplied`: money arrived and the order was left untouched. */
  hasUnappliedPayment: z.boolean(),
  /** A payment event was ignored (a replay or a decline on a settled attempt): review it. */
  hasIgnoredPaymentEvent: z.boolean(),
});

export const OrderDetailDto = Totals.extend({
  id: Uuid,
  orderNumber: z.int().min(1),
  /** `ORD-` and the order number (call C16). */
  orderRef: z.string().regex(/^ORD-\d+$/),
  customerId: TextId,
  customerName: z.string(),
  /** The email snapshotted on the order. */
  customerEmail: z.string(),
  deliveryCountry: Country,
  currency: Currency,
  paymentStatus: PaymentStatus,
  orderStatus: OrderStatus,
  coupon: z
    .object({
      code: z.string(),
      discountBps: z.int().min(1).max(9999),
      category: Category.nullable(),
    })
    .nullable(),
  lines: z.array(OrderLineDto),
  createdAt: IsoTimestamp,
  expiresAt: IsoTimestamp,
  paidAt: IsoTimestamp.nullable(),
  expiredAt: IsoTimestamp.nullable(),
  refundedAt: IsoTimestamp.nullable(),
  /** The database clock at read time; the countdown is `expiresAt` minus this. */
  serverNow: IsoTimestamp,
  availableActions: AvailableActions,
  attempts: z.array(AttemptDto),
  /** A list: the order's refund and any refunds of unapplied payments. */
  refunds: z.array(RefundDto),
  notifications: z.array(NotificationDto),
  /** Oldest first. */
  events: z.array(OrderEventDto),
  flags: OrderFlags,
});
export type OrderDetailDto = z.infer<typeof OrderDetailDto>;

/** A list row: the customer's name, never an email. */
export const OrderListItemDto = z.object({
  id: Uuid,
  orderNumber: z.int().min(1),
  orderRef: z.string().regex(/^ORD-\d+$/),
  customerId: TextId,
  customerName: z.string(),
  currency: Currency,
  paymentStatus: PaymentStatus,
  orderStatus: OrderStatus,
  totalMinor: MinorUnits,
  lineCount: z.int().min(0),
  unitCount: z.int().min(0),
  createdAt: IsoTimestamp,
  expiresAt: IsoTimestamp,
  availableActions: AvailableActions,
});
export type OrderListItemDto = z.infer<typeof OrderListItemDto>;

export const OrderListResponse = z.object({
  items: z.array(OrderListItemDto),
  /** The last order number seen, as a decimal string, or null on the last page. */
  nextCursor: z.string().nullable(),
  serverNow: IsoTimestamp,
});
export type OrderListResponse = z.infer<typeof OrderListResponse>;

/** The query string of `GET /orders`. */
export const OrderListQuery = z.strictObject({
  customerId: TextId.optional(),
  paymentStatus: PaymentStatus.optional(),
  orderStatus: OrderStatus.optional(),
  // Digits only, then the range of `order_number` (an int4, from 1): ten digits can spell a number the
  // database cannot cast, and that must be a 400 here, never a 500 there. The message is fixed so the
  // rejected value is never repeated.
  cursor: z
    .string()
    .regex(/^\d{1,10}$/)
    .refine((digits) => Number(digits) >= 1 && Number(digits) <= 2_147_483_647, {
      message: 'Must be an order number from 1 to 2147483647',
    })
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type OrderListQuery = z.infer<typeof OrderListQuery>;

// ---- payment attempt, simulator and webhook ----------------------------------------------------

export const StartAttemptResponse = z.object({ attempt: AttemptDto, serverNow: IsoTimestamp });
export type StartAttemptResponse = z.infer<typeof StartAttemptResponse>;

export const SimulatorDecisionRequest = z.strictObject({ decision: z.enum(SIMULATOR_DECISIONS) });
export type SimulatorDecisionRequest = z.infer<typeof SimulatorDecisionRequest>;

export const SimulatorDecisionResponse = z.object({
  providerReference: z.string().min(1),
  decision: z.enum(SIMULATOR_DECISIONS),
  decidedAt: IsoTimestamp,
});
export type SimulatorDecisionResponse = z.infer<typeof SimulatorDecisionResponse>;

/**
 * The body the simulator's worker POSTs to the webhook route (design section 8). The route belongs to
 * one provider, so there is no provider member. Strict, because the only sender is our own simulator.
 * The amount is positive and inside int4: it becomes the amount of a refund if the payment cannot
 * be applied, and a refund is never for nothing.
 */
export const PaymentWebhookEvent = z
  .strictObject({
    id: z.string().regex(/^evt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    type: z.enum(['payment.succeeded', 'payment.failed']),
    /** The provider's clock; informational only. */
    createdAt: IsoTimestamp,
    data: z.strictObject({
      providerReference: z.string().min(1).max(128),
      amountMinor: MinorUnits.min(1),
      currency: Currency,
      failureReason: z.string().max(200).optional(),
    }),
  })
  .refine((event) => event.type === 'payment.failed' || event.data.failureReason === undefined, {
    message: 'failureReason is only allowed on payment.failed',
    path: ['data', 'failureReason'],
  });
export type PaymentWebhookEvent = z.infer<typeof PaymentWebhookEvent>;

// ---- problem+json ------------------------------------------------------------------------------

// RFC 9457 members the API always sends (`detail` only on a 4xx), plus the extras of the codes
// that carry data. Every other catalogue code carries none.
const problemMembers = {
  type: z.string(),
  title: z.string(),
  status: z.int().min(400).max(599),
  requestId: z.string(),
  detail: z.string().optional(),
  instance: z.string().optional(),
};

const CODES_WITH_EXTRAS = [
  'validation_error',
  'coupon_invalid',
  'price_changed',
  'insufficient_stock',
  'product_not_purchasable',
  'payment_not_allowed',
  'refund_not_allowed',
] as const;
type PlainCode = Exclude<ErrorCode, (typeof CODES_WITH_EXTRAS)[number]>;
const plainCodes = ERROR_CODES.filter(
  (code): code is PlainCode => !(CODES_WITH_EXTRAS as readonly string[]).includes(code),
);

export const ProblemJson = z.discriminatedUnion('code', [
  z.object({
    ...problemMembers,
    code: z.literal('validation_error'),
    /** Present for a failed schema check; absent for malformed JSON and the like. */
    errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
  z.object({
    ...problemMembers,
    code: z.literal('coupon_invalid'),
    reason: z.enum(COUPON_REJECTIONS),
  }),
  z.object({ ...problemMembers, code: z.literal('price_changed'), quote: QuoteResponse }),
  z.object({
    ...problemMembers,
    code: z.literal('insufficient_stock'),
    /** The first short product, in product id order. */
    productId: TextId,
    requested: z.int().min(1),
    available: z.int().min(0),
  }),
  z.object({
    ...problemMembers,
    code: z.literal('product_not_purchasable'),
    productId: TextId,
    reason: z.enum(PRODUCT_NOT_PURCHASABLE_REASONS),
  }),
  z.object({
    ...problemMembers,
    code: z.literal(['payment_not_allowed', 'refund_not_allowed']),
    paymentStatus: PaymentStatus,
  }),
  z.object({
    ...problemMembers,
    code: z.enum(plainCodes as [PlainCode, ...PlainCode[]]),
  }),
]);
export type ProblemJson = z.infer<typeof ProblemJson>;
