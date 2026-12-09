import {
  QUEUES,
  type CreateOrderRequest,
  type OrderDetailDto,
  type QuoteRequest,
  type QuoteResponse,
} from '@orders/shared';
import { sql, type Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import type { Config } from '../../config/index.ts';
import { attachOrder, claimKey, hashRequest } from '../../db/idempotency.ts';
import type { Database } from '../../db/types.ts';
import { AppError } from '../../http/errors.ts';
import { enqueue } from '../../jobs/enqueue.ts';
import { reserveStock } from '../catalog/stock.ts';
import { prepareCart, toQuoteResponse } from './cart.ts';
import { loadOrderDetail } from './detail.ts';

export type OrdersServiceDeps = { db: Kysely<Database> };

// Prices a cart without side effects: no reservation, no row, no job. Answers for any valid cart, with
// a stock shortage and a coupon that cannot be applied reported as part of the answer.
export async function quoteOrder(
  deps: OrdersServiceDeps,
  body: QuoteRequest,
): Promise<QuoteResponse> {
  return toQuoteResponse(await prepareCart(deps.db, body));
}

export type CreateOrderDeps = { db: Kysely<Database>; boss: PgBoss; config: Config };

// Creates an order (design section 8, "Create order"). Everything below is one transaction at READ
// COMMITTED: if any step throws, the reservation, the order, its lines, its event, its expiry job and
// the idempotency key all roll back together, so the same key can be sent again.
//
// The checks run in the precedence of design section 7, and the first failure is the answer: the
// body, the customer, the products (all inside `prepareCart`), then the idempotency key, the coupon,
// the total the customer reviewed, and last the stock. The key comes before the coupon, the price and
// the stock so that a replay of an order that was created answers with that order even if the coupon
// has since expired, a price has moved or the stock has run out.
export async function createOrder(
  deps: CreateOrderDeps,
  input: { idempotencyKey: string; body: CreateOrderRequest },
): Promise<{ status: 201; order: OrderDetailDto }> {
  const { db, boss, config } = deps;
  const { idempotencyKey, body } = input;

  return db.transaction().execute(async (trx) => {
    const prepared = await prepareCart(trx, body);
    const { customer, pricing, coupon } = prepared;

    // `expectedTotalMinor` is a guard, not part of what the request means, so it is not hashed.
    const scope = `order.create:${customer.id}`;
    const claim = await claimKey(
      trx,
      scope,
      idempotencyKey,
      hashRequest({
        customerId: customer.id,
        lines: prepared.lines.map((line) => [line.productId, line.quantity]),
        coupon: prepared.couponCode,
      }),
    );
    if (claim.kind === 'mismatch') throw new AppError('idempotency_key_reuse');
    if (claim.kind === 'replay') {
      const existing = await loadOrderDetail(trx, claim.orderId);
      if (!existing) throw new Error('an idempotency key names an order that does not exist');
      return { status: 201, order: existing };
    }

    if (!coupon.applied && coupon.reason !== null) {
      throw new AppError('coupon_invalid', undefined, { reason: coupon.reason });
    }

    if (body.expectedTotalMinor !== undefined && body.expectedTotalMinor !== pricing.totalMinor) {
      throw new AppError('price_changed', undefined, { quote: toQuoteResponse(prepared) });
    }

    const reserved = await reserveStock(trx, prepared.lines);
    if (!reserved.ok) {
      throw new AppError('insufficient_stock', undefined, {
        productId: reserved.short.productId,
        requested: reserved.short.requested,
        available: reserved.short.available,
      });
    }

    const order = await trx
      .insertInto('orders')
      .values({
        customer_id: customer.id,
        // The address as stored, not as typed: the confirmation goes where the customer registered.
        customer_email: customer.email,
        delivery_country: customer.delivery_country,
        currency: customer.order_currency,
        order_status: 'pending',
        payment_status: 'pending',
        subtotal_net_minor: pricing.subtotalNetMinor,
        discount_minor: pricing.discountMinor,
        net_total_minor: pricing.netTotalMinor,
        vat_rate_bps: pricing.vatRateBps,
        vat_minor: pricing.vatMinor,
        total_minor: pricing.totalMinor,
        coupon_code: coupon.applied ? coupon.code : null,
        coupon_discount_bps: coupon.applied ? coupon.discountBps : null,
        coupon_category: coupon.applied ? coupon.category : null,
        expires_at: sql<string>`now() + make_interval(secs => ${config.orderExpirySeconds})`,
      })
      .returning(['id', sql<string>`expires_at::text`.as('expires_at_text')])
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('order_lines')
      .values(
        pricing.lines.map((line) => ({
          order_id: order.id,
          product_id: line.productId,
          product_name: line.name,
          category: line.category,
          quantity: line.quantity,
          unit_net_minor: line.unitNetMinor,
          line_net_minor: line.lineNetMinor,
          line_discount_minor: line.lineDiscountMinor,
        })),
      )
      .execute();

    // Ids and amounts only: the trail is shown to staff and must never hold an address.
    await trx
      .insertInto('order_events')
      .values({
        order_id: order.id,
        type: 'order_created',
        actor: 'customer',
        data: JSON.stringify({
          customerId: customer.id,
          totalMinor: pricing.totalMinor,
          currency: customer.order_currency,
        }),
      })
      .execute();

    // Written in this transaction, so the job exists if and only if the order does. It is due when
    // the order expires: the database's own text of `expires_at`, with its microseconds.
    await enqueue(
      boss,
      trx,
      QUEUES.expire,
      { orderId: order.id },
      { startAfter: order.expires_at_text },
    );

    await attachOrder(trx, scope, idempotencyKey, order.id);

    const created = await loadOrderDetail(trx, order.id);
    if (!created) throw new Error('the order just inserted cannot be read');
    return { status: 201, order: created };
  });
}
