import { describe, expect, it } from 'vitest';
import { EVENT_TYPES } from './enums.ts';
import { ERROR_CODES } from './errors.ts';
import { EVENT_LABELS } from './events.ts';
import {
  AttemptDto,
  CreateOrderRequest,
  CustomerDto,
  CustomerLookupRequest,
  NotificationDto,
  OrderDetailDto,
  OrderEventDto,
  OrderListItemDto,
  OrderListQuery,
  OrderListResponse,
  PaymentWebhookEvent,
  ProblemJson,
  ProductDto,
  QuoteRequest,
  QuoteResponse,
  RefundDto,
  SimulatorDecisionRequest,
  SimulatorDecisionResponse,
  StartAttemptResponse,
} from './schemas.ts';

// The DTO schemas of design section 9 and the contract map: one fixture per schema parses, and the
// boundaries the design names are tested one by one (request limits, money, webhook, problem+json).

const ID_A = '3f9b1c2e-6d4a-4b1e-9c7a-1a2b3c4d5e6f';
const ID_B = '8a1d5e7c-2b3f-4c6d-8e9a-0b1c2d3e4f50';
const ID_C = 'c2d4f6a8-1357-4bdf-a246-8ace02468bdf';
const T0 = '2026-12-09T10:00:00.000Z';
const T1 = '2026-12-09T10:10:00.000Z';

const quoteLine = {
  productId: 'prod_sofa',
  name: 'Sofa',
  category: 'furniture',
  quantity: 2,
  unitNetMinor: 50000,
  lineNetMinor: 100000,
  lineDiscountMinor: 15000,
  lineNetAfterDiscountMinor: 85000,
} as const;

const totals = {
  subtotalNetMinor: 100000,
  discountMinor: 15000,
  netTotalMinor: 85000,
  vatRateBps: 2000,
  vatMinor: 17000,
  totalMinor: 102000,
} as const;

const quote = {
  ...totals,
  currency: 'GBP',
  deliveryCountry: 'GB',
  lines: [quoteLine],
  coupon: { applied: true, code: 'FURN15', discountBps: 1500, category: 'furniture' },
  warnings: [{ code: 'backorder', productId: 'prod_sofa', requested: 2, available: 1 }],
} as const;

const attempt = {
  id: ID_A,
  status: 'initiated',
  amountMinor: 102000,
  currency: 'GBP',
  providerReference: 'sim_8f3a',
  failureReason: null,
  createdAt: T0,
  completedAt: null,
} as const;

const refund = {
  id: ID_B,
  kind: 'order',
  status: 'requested',
  amountMinor: 102000,
  currency: 'GBP',
  failureReason: null,
  attemptId: ID_A,
  unresolvedAt: null,
  createdAt: T0,
  completedAt: null,
} as const;

const notification = {
  id: ID_C,
  kind: 'order_confirmation',
  status: 'queued',
  toEmail: 'alice@example.com',
  attempts: 0,
  lastError: null,
  sentAt: null,
  createdAt: T0,
} as const;

const event = {
  id: '17',
  type: 'order_created',
  actor: 'customer',
  data: { lineCount: 1 },
  createdAt: T0,
} as const;

const orderDetail = {
  ...totals,
  id: ID_A,
  orderNumber: 100001,
  orderRef: 'ORD-100001',
  customerId: 'cus_alice',
  customerName: 'Alice Example',
  customerEmail: 'alice@example.com',
  deliveryCountry: 'GB',
  currency: 'GBP',
  paymentStatus: 'pending',
  orderStatus: 'pending',
  coupon: { code: 'FURN15', discountBps: 1500, category: 'furniture' },
  lines: [{ ...quoteLine, id: ID_B }],
  createdAt: T0,
  expiresAt: T1,
  paidAt: null,
  expiredAt: null,
  refundedAt: null,
  serverNow: T0,
  availableActions: ['pay'],
  attempts: [attempt],
  refunds: [refund],
  notifications: [notification],
  events: [event],
  flags: { hasUnresolvedRefund: false, hasUnappliedPayment: false, hasIgnoredPaymentEvent: false },
} as const;

const listItem = {
  id: ID_A,
  orderNumber: 100001,
  orderRef: 'ORD-100001',
  customerId: 'cus_alice',
  customerName: 'Alice Example',
  currency: 'GBP',
  paymentStatus: 'pending',
  orderStatus: 'pending',
  totalMinor: 102000,
  lineCount: 1,
  unitCount: 2,
  createdAt: T0,
  expiresAt: T1,
  availableActions: ['pay'],
} as const;

const webhook = {
  id: `evt_${ID_A}`,
  type: 'payment.succeeded',
  createdAt: T0,
  data: { providerReference: 'sim_8f3a', amountMinor: 102000, currency: 'GBP' },
} as const;

const quoteRequest = {
  email: 'alice@example.com',
  lines: [{ productId: 'prod_sofa', quantity: 2 }],
} as const;

const fails = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  expect(schema.safeParse(value).success).toBe(false);
const passes = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  expect(schema.safeParse(value).success).toBe(true);

describe('one fixture per schema parses', () => {
  it.each([
    [
      'CustomerDto',
      CustomerDto,
      { id: 'cus_alice', name: 'Alice', deliveryCountry: 'GB', orderCurrency: 'GBP' },
    ],
    ['CustomerLookupRequest', CustomerLookupRequest, { email: 'alice@example.com' }],
    [
      'ProductDto',
      ProductDto,
      {
        id: 'prod_sofa',
        name: 'Sofa',
        shortDescription: 'Three seats',
        category: 'furniture',
        unitNetMinor: 50000,
        currency: 'GBP',
        availability: 'in_stock',
        maxQuantity: 5,
      },
    ],
    ['QuoteRequest', QuoteRequest, { ...quoteRequest, couponCode: 'SAVE10' }],
    ['CreateOrderRequest', CreateOrderRequest, { ...quoteRequest, expectedTotalMinor: 102000 }],
    ['QuoteResponse', QuoteResponse, quote],
    ['OrderDetailDto', OrderDetailDto, orderDetail],
    ['OrderListItemDto', OrderListItemDto, listItem],
    [
      'OrderListResponse',
      OrderListResponse,
      { items: [listItem], nextCursor: '100001', serverNow: T0 },
    ],
    [
      'OrderListQuery',
      OrderListQuery,
      { customerId: 'cus_alice', paymentStatus: 'paid', limit: '20' },
    ],
    ['AttemptDto', AttemptDto, attempt],
    ['StartAttemptResponse', StartAttemptResponse, { attempt, serverNow: T0 }],
    ['RefundDto', RefundDto, refund],
    ['NotificationDto', NotificationDto, notification],
    ['OrderEventDto', OrderEventDto, event],
    ['PaymentWebhookEvent', PaymentWebhookEvent, webhook],
    ['SimulatorDecisionRequest', SimulatorDecisionRequest, { decision: 'approve' }],
    [
      'SimulatorDecisionResponse',
      SimulatorDecisionResponse,
      { providerReference: 'sim_8f3a', decision: 'decline', decidedAt: T0 },
    ],
    [
      'ProblemJson',
      ProblemJson,
      {
        type: 'about:blank',
        title: 'Not found',
        status: 404,
        code: 'not_found',
        requestId: 'req-1',
      },
    ],
  ])('%s', (_name, schema, fixture) => {
    const result = schema.safeParse(fixture);
    expect(result.error?.issues).toBeUndefined();
    expect(result.success).toBe(true);
  });

  it('parses an order whose lifecycle fields are all set', () => {
    passes(OrderDetailDto, {
      ...orderDetail,
      paymentStatus: 'refunded',
      orderStatus: 'refunded',
      paidAt: T0,
      refundedAt: T1,
      availableActions: [],
      attempts: [{ ...attempt, status: 'succeeded', completedAt: T0 }],
      refunds: [{ ...refund, status: 'succeeded', completedAt: T1 }],
      notifications: [{ ...notification, status: 'sent', sentAt: T0 }],
    });
  });
});

describe('QuoteRequest and CreateOrderRequest', () => {
  it("trims and lower-cases the email: '  Alice@Example.com ' becomes 'alice@example.com'", () => {
    const parsed = QuoteRequest.parse({ ...quoteRequest, email: '  Alice@Example.com ' });
    expect(parsed.email).toBe('alice@example.com');
  });

  it.each([0, 100, 1.5, -1])('rejects quantity %s', (quantity) => {
    fails(QuoteRequest, { ...quoteRequest, lines: [{ productId: 'prod_sofa', quantity }] });
  });

  it('accepts the quantity limits 1 and 99', () => {
    passes(QuoteRequest, { ...quoteRequest, lines: [{ productId: 'prod_sofa', quantity: 1 }] });
    passes(QuoteRequest, { ...quoteRequest, lines: [{ productId: 'prod_sofa', quantity: 99 }] });
  });

  it('rejects an empty lines array and 51 lines, and accepts 1 and 50', () => {
    const lines = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ productId: `prod_${i}`, quantity: 1 }));
    fails(QuoteRequest, { ...quoteRequest, lines: [] });
    fails(QuoteRequest, { ...quoteRequest, lines: lines(51) });
    passes(QuoteRequest, { ...quoteRequest, lines: lines(1) });
    passes(QuoteRequest, { ...quoteRequest, lines: lines(50) });
  });

  it('accepts string product ids such as the seeded prod_sofa, and rejects an empty or non-string id', () => {
    passes(QuoteRequest, { ...quoteRequest, lines: [{ productId: 'prod_sofa', quantity: 1 }] });
    fails(QuoteRequest, { ...quoteRequest, lines: [{ productId: '', quantity: 1 }] });
    fails(QuoteRequest, { ...quoteRequest, lines: [{ productId: 7, quantity: 1 }] });
  });

  it('limits the coupon code to 64 characters; a blank code is allowed (it means no coupon)', () => {
    passes(QuoteRequest, { ...quoteRequest, couponCode: 'x'.repeat(64) });
    fails(QuoteRequest, { ...quoteRequest, couponCode: 'x'.repeat(65) });
    passes(QuoteRequest, { ...quoteRequest, couponCode: '' });
    passes(QuoteRequest, { ...quoteRequest, couponCode: '   ' });
    passes(QuoteRequest, quoteRequest);
  });

  it('limits the email to 254 characters and requires a valid address', () => {
    const email = (length: number) => `${'a'.repeat(length - '@example.com'.length)}@example.com`;
    passes(QuoteRequest, { ...quoteRequest, email: email(254) });
    fails(QuoteRequest, { ...quoteRequest, email: email(255) });
    fails(QuoteRequest, { ...quoteRequest, email: 'not-an-email' });
    fails(QuoteRequest, { ...quoteRequest, email: '' });
  });

  it('rejects unknown members, so a typo in a field name is an error and not silently ignored', () => {
    fails(QuoteRequest, { ...quoteRequest, couponcode: 'SAVE10' });
    fails(CreateOrderRequest, { ...quoteRequest, total: 5 });
  });

  it('CreateOrderRequest rejects expectedTotalMinor of 0, 1.5 and -1, and accepts it absent or positive', () => {
    fails(CreateOrderRequest, { ...quoteRequest, expectedTotalMinor: 0 });
    fails(CreateOrderRequest, { ...quoteRequest, expectedTotalMinor: 1.5 });
    fails(CreateOrderRequest, { ...quoteRequest, expectedTotalMinor: -1 });
    fails(CreateOrderRequest, { ...quoteRequest, expectedTotalMinor: 2147483648 });
    passes(CreateOrderRequest, { ...quoteRequest, expectedTotalMinor: 1 });
    passes(CreateOrderRequest, quoteRequest);
  });

  it('CustomerLookupRequest normalises the email the same way', () => {
    expect(CustomerLookupRequest.parse({ email: ' ALICE@Example.COM ' }).email).toBe(
      'alice@example.com',
    );
    fails(CustomerLookupRequest, { email: 'x'.repeat(300) });
  });
});

describe('money fields are non-negative safe integers', () => {
  // Every key ending in `Minor`, anywhere in the fixture, so a new money field is covered at once.
  function minorPaths(value: unknown, path: (string | number)[] = []): (string | number)[][] {
    if (Array.isArray(value)) return value.flatMap((v, i) => minorPaths(v, [...path, i]));
    if (typeof value !== 'object' || value === null) return [];
    return Object.entries(value).flatMap(([k, v]) =>
      k.endsWith('Minor') && typeof v === 'number' ? [[...path, k]] : minorPaths(v, [...path, k]),
    );
  }
  function withValue<T>(root: T, path: (string | number)[], value: unknown): T {
    const copy = structuredClone(root) as Record<string | number, unknown>;
    let cursor = copy;
    for (const key of path.slice(0, -1)) cursor = cursor[key] as Record<string | number, unknown>;
    cursor[path[path.length - 1] as string | number] = value;
    return copy as T;
  }

  const roots = [
    ['OrderDetailDto', OrderDetailDto, orderDetail],
    ['OrderListItemDto', OrderListItemDto, listItem],
    ['QuoteResponse', QuoteResponse, quote],
    ['AttemptDto', AttemptDto, attempt],
    ['RefundDto', RefundDto, refund],
  ] as const;

  it.each(roots)(
    'every money field of %s rejects floats, negatives and values past int4',
    (_n, schema, fixture) => {
      const paths = minorPaths(fixture);
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths) {
        for (const bad of [12.5, -1, 2147483648, Number.NaN, '100']) {
          expect(
            schema.safeParse(withValue(fixture, path, bad)).success,
            `${path.join('.')} = ${String(bad)}`,
          ).toBe(false);
        }
        expect(schema.safeParse(withValue(fixture, path, 0)).success, `${path.join('.')} = 0`).toBe(
          true,
        );
      }
    },
  );

  it('rejects totalMinor of 12.5 and -1 on an order list item', () => {
    fails(OrderListItemDto, { ...listItem, totalMinor: 12.5 });
    fails(OrderListItemDto, { ...listItem, totalMinor: -1 });
  });
});

describe('response DTOs', () => {
  it('an order list item carries no email, and one injected by a bug is stripped on parse', () => {
    expect(Object.keys(OrderListItemDto.shape).some((k) => /email/i.test(k))).toBe(false);
    const parsed = OrderListItemDto.parse({ ...listItem, customerEmail: 'alice@example.com' });
    expect(JSON.stringify(parsed)).not.toContain('alice@example.com');
  });

  it('RefundDto carries unresolvedAt as a timestamp or null, and an attemptId that is always set', () => {
    passes(RefundDto, { ...refund, unresolvedAt: T1 });
    fails(RefundDto, { ...refund, unresolvedAt: true });
    fails(RefundDto, { ...refund, unresolvedAt: 'yesterday' });
    fails(RefundDto, { ...refund, attemptId: null });
    fails(RefundDto, { ...refund, attemptId: undefined });
    expect('unresolved' in RefundDto.shape).toBe(false);
  });

  it('uses the attempt status succeeded_unapplied and rejects the old name', () => {
    passes(AttemptDto, { ...attempt, status: 'succeeded_unapplied' });
    fails(AttemptDto, { ...attempt, status: 'succeeded_late' });
  });

  it('timestamps must be ISO-8601 UTC strings', () => {
    fails(OrderListItemDto, { ...listItem, createdAt: 'yesterday' });
    fails(OrderListItemDto, { ...listItem, expiresAt: 1765274400000 });
    fails(OrderListItemDto, { ...listItem, expiresAt: '2026-12-09 10:10:00' });
  });

  it('rejects statuses and actions outside the closed lists', () => {
    fails(OrderListItemDto, { ...listItem, paymentStatus: 'paid_late' });
    fails(OrderListItemDto, { ...listItem, availableActions: ['cancel'] });
    fails(OrderListItemDto, { ...listItem, currency: 'USD' });
  });

  it('a quote carries either an applied coupon, a rejected one with its reason, or null', () => {
    passes(QuoteResponse, { ...quote, coupon: null });
    passes(QuoteResponse, {
      ...quote,
      coupon: { applied: false, code: 'OLD20', reason: 'expired' },
    });
    fails(QuoteResponse, { ...quote, coupon: { applied: false, code: 'OLD20', reason: 'nope' } });
    fails(QuoteResponse, { ...quote, coupon: { applied: false, code: 'OLD20' } });
  });

  it('OrderListQuery coerces the limit, bounds it to 1..100 with a default of 20, and checks the cursor', () => {
    expect(OrderListQuery.parse({}).limit).toBe(20);
    expect(OrderListQuery.parse({ limit: '100' }).limit).toBe(100);
    fails(OrderListQuery, { limit: '0' });
    fails(OrderListQuery, { limit: '101' });
    fails(OrderListQuery, { limit: '1.5' });
    passes(OrderListQuery, { cursor: '100001' });
    fails(OrderListQuery, { cursor: 'abc' });
    fails(OrderListQuery, { cursor: '-5' });
    fails(OrderListQuery, { paymentStatus: 'nope' });
  });

  // `order_number` is an int4 and the first one issued is 100001, but the bound is the type's, not the
  // seed's: a cursor past 2147483647 would pass the digits-only check and then fail the database's
  // integer cast as a 500. Zero is no order number either.
  it('OrderListQuery bounds the cursor to the order number range, 1 to 2147483647', () => {
    passes(OrderListQuery, { cursor: '1' });
    passes(OrderListQuery, { cursor: '2147483647' });
    passes(OrderListQuery, { cursor: '0000000001' }); // ten digits, the value 1
    fails(OrderListQuery, { cursor: '0' });
    fails(OrderListQuery, { cursor: '0000000000' });
    fails(OrderListQuery, { cursor: '2147483648' });
    fails(OrderListQuery, { cursor: '9999999999' });
    fails(OrderListQuery, { cursor: '12345678901' }); // eleven digits
    fails(OrderListQuery, { cursor: '' });
    fails(OrderListQuery, { cursor: '1.5' });
    fails(OrderListQuery, { cursor: ' 7' });
  });

  it('OrderListQuery never echoes a rejected cursor in its error messages', () => {
    for (const cursor of ['9999999999', '2147483648', 'zz-probe-zz']) {
      const result = OrderListQuery.safeParse({ cursor });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).not.toContain(cursor);
    }
  });

  it('OrderListQuery keeps the cursor and the filters it was given', () => {
    expect(
      OrderListQuery.parse({
        customerId: 'cus_t1',
        paymentStatus: 'refund_pending',
        orderStatus: 'confirmed',
        cursor: '100005',
        limit: '3',
      }),
    ).toEqual({
      customerId: 'cus_t1',
      paymentStatus: 'refund_pending',
      orderStatus: 'confirmed',
      cursor: '100005',
      limit: 3,
    });
    fails(OrderListQuery, { unknown: '1' });
    fails(OrderListQuery, { orderStatus: 'nope' });
    fails(OrderListQuery, { customerId: '' });
  });
});

describe('PaymentWebhookEvent', () => {
  it('rejects an id without the evt_ prefix, or whose suffix is not a uuid', () => {
    fails(PaymentWebhookEvent, { ...webhook, id: ID_A });
    fails(PaymentWebhookEvent, { ...webhook, id: 'evt_123' });
    fails(PaymentWebhookEvent, { ...webhook, id: 'EVT_' + ID_A });
    fails(PaymentWebhookEvent, { ...webhook, id: `evt_${ID_A}x` });
    passes(PaymentWebhookEvent, { ...webhook, id: `evt_${ID_B}` });
  });

  it('rejects an unknown type and accepts the two the simulator sends', () => {
    fails(PaymentWebhookEvent, { ...webhook, type: 'payment.refunded' });
    fails(PaymentWebhookEvent, { ...webhook, type: 'payment_succeeded' });
    passes(PaymentWebhookEvent, { ...webhook, type: 'payment.succeeded' });
    passes(PaymentWebhookEvent, {
      ...webhook,
      type: 'payment.failed',
      data: { ...webhook.data, failureReason: 'insufficient_funds' },
    });
  });

  it('has no provider field (the route belongs to one provider) and no unknown members', () => {
    fails(PaymentWebhookEvent, { ...webhook, provider: 'simulator' });
    fails(PaymentWebhookEvent, { ...webhook, data: { ...webhook.data, extra: 1 } });
    expect('provider' in PaymentWebhookEvent.shape).toBe(false);
  });

  it('requires a positive integer amount inside int4 and a known currency', () => {
    for (const amountMinor of [0, -5, 12.5, 2147483648]) {
      fails(PaymentWebhookEvent, { ...webhook, data: { ...webhook.data, amountMinor } });
    }
    passes(PaymentWebhookEvent, { ...webhook, data: { ...webhook.data, amountMinor: 1 } });
    passes(PaymentWebhookEvent, {
      ...webhook,
      data: { ...webhook.data, amountMinor: 2147483647 },
    });
    fails(PaymentWebhookEvent, { ...webhook, data: { ...webhook.data, currency: 'USD' } });
  });

  it('allows failureReason only on payment.failed, at most 200 characters', () => {
    fails(PaymentWebhookEvent, { ...webhook, data: { ...webhook.data, failureReason: 'x' } });
    const failed = { ...webhook, type: 'payment.failed' } as const;
    passes(PaymentWebhookEvent, {
      ...failed,
      data: { ...failed.data, failureReason: 'x'.repeat(200) },
    });
    fails(PaymentWebhookEvent, {
      ...failed,
      data: { ...failed.data, failureReason: 'x'.repeat(201) },
    });
  });

  it('requires a reference and an ISO createdAt', () => {
    fails(PaymentWebhookEvent, { ...webhook, data: { ...webhook.data, providerReference: '' } });
    fails(PaymentWebhookEvent, { ...webhook, createdAt: 'now' });
  });
});

describe('SimulatorDecisionRequest', () => {
  it('accepts approve and decline only', () => {
    passes(SimulatorDecisionRequest, { decision: 'approve' });
    passes(SimulatorDecisionRequest, { decision: 'decline' });
    fails(SimulatorDecisionRequest, { decision: 'timeout' });
    fails(SimulatorDecisionRequest, {});
    fails(SimulatorDecisionRequest, { decision: 'approve', extra: 1 });
  });
});

describe('ProblemJson', () => {
  const base = { type: 'about:blank', requestId: 'req-1' };
  const problem = (code: string, status: number, extra: Record<string, unknown> = {}) => ({
    ...base,
    title: 'A title',
    status,
    code,
    ...extra,
  });

  it('accepts a price_changed problem only when it carries a quote', () => {
    passes(ProblemJson, problem('price_changed', 409, { quote }));
    fails(ProblemJson, problem('price_changed', 409));
    fails(ProblemJson, problem('price_changed', 409, { quote: { totalMinor: 5 } }));
  });

  it('needs the reason on coupon_invalid, from the closed list', () => {
    passes(ProblemJson, problem('coupon_invalid', 422, { reason: 'zero_total' }));
    fails(ProblemJson, problem('coupon_invalid', 422));
    fails(ProblemJson, problem('coupon_invalid', 422, { reason: 'bad_code' }));
  });

  it('names the first short product on insufficient_stock (productId, requested, available)', () => {
    passes(
      ProblemJson,
      problem('insufficient_stock', 409, { productId: 'prod_sofa', requested: 3, available: 1 }),
    );
    fails(ProblemJson, problem('insufficient_stock', 409));
    fails(
      ProblemJson,
      problem('insufficient_stock', 409, { productId: 'prod_sofa', requested: 3 }),
    );
  });

  it('needs the product and a reason on product_not_purchasable', () => {
    passes(
      ProblemJson,
      problem('product_not_purchasable', 422, { productId: 'prod_x', reason: 'unknown_product' }),
    );
    passes(
      ProblemJson,
      problem('product_not_purchasable', 422, {
        productId: 'prod_x',
        reason: 'no_price_in_currency',
      }),
    );
    fails(ProblemJson, problem('product_not_purchasable', 422, { productId: 'prod_x' }));
    fails(
      ProblemJson,
      problem('product_not_purchasable', 422, { productId: 'prod_x', reason: 'because' }),
    );
  });

  it('needs the payment status on payment_not_allowed and refund_not_allowed', () => {
    for (const code of ['payment_not_allowed', 'refund_not_allowed']) {
      passes(ProblemJson, problem(code, 409, { paymentStatus: 'expired' }));
      fails(ProblemJson, problem(code, 409));
      fails(ProblemJson, problem(code, 409, { paymentStatus: 'lost' }));
    }
  });

  it('lists validation errors when there are some, and also allows a validation_error without them', () => {
    passes(
      ProblemJson,
      problem('validation_error', 400, {
        errors: [{ path: 'lines.0.quantity', message: 'Too small' }],
      }),
    );
    passes(ProblemJson, problem('validation_error', 400));
    fails(ProblemJson, problem('validation_error', 400, { errors: [{ path: 'x' }] }));
  });

  it('accepts every other catalogue code with no extra members, and a detail on a 4xx only when sent', () => {
    for (const code of ERROR_CODES) {
      const needs = [
        'validation_error',
        'coupon_invalid',
        'price_changed',
        'insufficient_stock',
        'product_not_purchasable',
        'payment_not_allowed',
        'refund_not_allowed',
      ];
      if (needs.includes(code)) continue;
      passes(ProblemJson, problem(code, 400));
      passes(ProblemJson, { ...problem(code, 400), detail: 'More text' });
    }
  });

  it('rejects a code that is not in the catalogue', () => {
    fails(ProblemJson, problem('teapot', 418));
    fails(ProblemJson, { ...problem('not_found', 404), code: undefined });
  });

  it('every catalogue code is accepted when it carries what the design says it carries', () => {
    const extras: Record<string, Record<string, unknown>> = {
      coupon_invalid: { reason: 'unknown' },
      price_changed: { quote },
      insufficient_stock: { productId: 'p', requested: 2, available: 1 },
      product_not_purchasable: { productId: 'p', reason: 'unknown_product' },
      payment_not_allowed: { paymentStatus: 'paid' },
      refund_not_allowed: { paymentStatus: 'pending' },
    };
    for (const code of ERROR_CODES) {
      passes(ProblemJson, problem(code, 400, extras[code] ?? {}));
    }
  });
});

describe('EVENT_LABELS', () => {
  it('has a label for each of the 15 event types and for nothing else', () => {
    expect(EVENT_TYPES).toHaveLength(15);
    expect(Object.keys(EVENT_LABELS).sort()).toEqual([...EVENT_TYPES].sort());
  });

  it('gives every event a distinct, non-empty label', () => {
    const labels = Object.values(EVENT_LABELS);
    for (const label of labels) expect(label.trim().length).toBeGreaterThan(0);
    expect(new Set(labels).size).toBe(labels.length);
  });
});
