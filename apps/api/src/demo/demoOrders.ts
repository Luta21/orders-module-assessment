import { setTimeout as sleep } from 'node:timers/promises';
import { OrderDetailDto, StartAttemptResponse } from '@orders/shared';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/types.ts';
import { expireOrder } from '../modules/orders/expire.ts';

// Demo orders (design section 12.1): one order in each state a person wants to look at, made the
// way a customer makes them, through the public API. Nothing here writes an order, a stock level, a
// counter or a job itself, so every figure comes out as the application computes it. Three steps
// need more than the API:
//   - the clock: `expires_at` is moved back by SQL (the tests do the same), then the real
//     `expireOrder` runs, so an unpaid order can be shown as expired without a ten-minute wait;
//   - a failing mailbox: Mailpit's chaos mode makes one confirmation email fail for good, and is
//     switched off again whatever happens;
//   - a worker: payments, emails and refunds are carried out by the worker process, so a run
//     without one stops with a message that says so.
// The Armchair, Desk, Monitor, Cable and Cushion are never ordered, so their stock cases stay as seeded.

export type DemoDeps = {
  /** `http://host:port` of the running API, without a trailing slash. */
  apiUrl: string;
  db: Kysely<Database>;
  /** `http://host:port` of Mailpit's HTTP API, without a trailing slash. */
  mailpitUrl: string;
  log: (line: string) => void;
  /** How long to wait for the worker to do something, in milliseconds. Default 60 000. */
  waitMs?: number;
};

export type DemoOrder = {
  what: string;
  customer: string;
  orderRef: string;
  id: string;
  paymentStatus: string;
  orderStatus: string;
  /** The state of the confirmation email: `sent`, `dead` or `none`. */
  emailStatus: string;
};

export class DemoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoError';
  }
}

type Line = { productId: string; quantity: number };
type Decision = 'approve' | 'decline';

const Problem = z.looseObject({ code: z.string().optional(), status: z.number().optional() });

export async function runDemoOrders(deps: DemoDeps): Promise<DemoOrder[]> {
  const waitMs = deps.waitMs ?? 60_000;
  const api = (path: string) => `${deps.apiUrl}/api${path}`;

  async function request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: unknown }> {
    let response: Response;
    try {
      response = await fetch(api(path), {
        method,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new DemoError(`cannot reach the API at ${deps.apiUrl}: is it running (npm run dev)?`);
    }
    const text = await response.text();
    return { status: response.status, json: text === '' ? null : (JSON.parse(text) as unknown) };
  }

  function refused(what: string, status: number, json: unknown): DemoError {
    const code = Problem.safeParse(json);
    return new DemoError(
      `${what} was refused: ${String(status)}${code.success && code.data.code ? ` ${code.data.code}` : ''}`,
    );
  }

  async function until<T>(what: string, read: () => Promise<T | null>): Promise<T> {
    const deadline = performance.now() + waitMs;
    for (;;) {
      const value = await read();
      if (value !== null) return value;
      if (performance.now() > deadline) {
        throw new DemoError(
          `gave up waiting for ${what} after ${String(waitMs / 1000)} s: is the worker running (npm run dev starts it)?`,
        );
      }
      await sleep(250);
    }
  }

  const load = async (id: string): Promise<OrderDetailDto> => {
    const { status, json } = await request('GET', `/orders/${id}`);
    if (status !== 200) throw refused('reading an order', status, json);
    return OrderDetailDto.parse(json);
  };

  const create = async (email: string, lines: Line[], couponCode?: string) => {
    const cart = { email, lines, ...(couponCode === undefined ? {} : { couponCode }) };
    const quote = await request('POST', '/orders/quote', cart);
    const total = z.looseObject({ totalMinor: z.number() }).safeParse(quote.json);
    if (quote.status !== 200 || !total.success) throw refused('a quote', quote.status, quote.json);
    const made = await request(
      'POST',
      '/orders',
      { ...cart, expectedTotalMinor: total.data.totalMinor },
      { 'idempotency-key': crypto.randomUUID() },
    );
    if (made.status !== 201) throw refused('creating an order', made.status, made.json);
    return OrderDetailDto.parse(made.json);
  };

  const startAttempt = async (orderId: string): Promise<string> => {
    const { status, json } = await request('POST', `/orders/${orderId}/payment-attempts`, {});
    if (status !== 200 && status !== 201) throw refused('a payment attempt', status, json);
    return StartAttemptResponse.parse(json).attempt.providerReference;
  };

  // The simulated bank's answer. Returns the HTTP status so the one caller that can lose a race
  // (the late payment) can look at it.
  const decide = async (reference: string, decision: Decision): Promise<number> =>
    (await request('POST', `/simulator/payments/${reference}/decision`, { decision })).status;

  const answer = async (reference: string, decision: Decision): Promise<void> => {
    const status = await decide(reference, decision);
    if (status === 404) {
      throw new DemoError('the payment simulator is switched off: set SIMULATOR_ENABLED=true');
    }
    if (status !== 202) throw new DemoError(`the simulated bank answered ${String(status)}`);
  };

  const pay = async (orderId: string) => {
    await answer(await startAttempt(orderId), 'approve');
    return until(`order ${orderId} to be paid and its email sent`, async () => {
      const order = await load(orderId);
      return order.paymentStatus === 'paid' && order.notifications[0]?.status === 'sent'
        ? order
        : null;
    });
  };

  const decline = async (orderId: string) => {
    await answer(await startAttempt(orderId), 'decline');
    return until(`the decline of order ${orderId}`, async () => {
      const order = await load(orderId);
      return order.attempts.some((a) => a.status === 'failed') ? order : null;
    });
  };

  const overdue = async (orderId: string) => {
    await sql`update orders set expires_at = clock_timestamp() - interval '1 second'
              where id = ${orderId} and payment_status = 'pending'`.execute(deps.db);
  };

  // --- Checks before anything is written -------------------------------------------------------
  // Right after `npm run dev` the API listens before it is ready (it starts its job producer in the
  // background, design section 10), so a 503 is waited out for a few seconds. A refused connection
  // is not: `request` throws for it at once.
  const readyBy = performance.now() + Math.min(waitMs, 20_000);
  for (;;) {
    if ((await request('GET', '/health/ready')).status === 200) break;
    if (performance.now() > readyBy) {
      throw new DemoError(`the API at ${deps.apiUrl} is not ready: start it with npm run dev`);
    }
    await sleep(500);
  }
  try {
    const inbox = await fetch(`${deps.mailpitUrl}/api/v1/messages?limit=1`);
    if (!inbox.ok) throw new Error('not ok');
  } catch {
    throw new DemoError(
      `cannot reach Mailpit at ${deps.mailpitUrl}: start it with docker compose up -d --wait (or set MAILPIT_URL)`,
    );
  }
  const existing = await deps.db.selectFrom('orders').select('id').limit(1).executeTakeFirst();
  if (existing !== undefined) {
    throw new DemoError(
      'orders already exist, and the demo orders are meant for an empty shop: start again with docker compose down -v, then the setup steps of the README',
    );
  }
  const known = await request('POST', '/customers/lookup', { email: 'alice@example.com' });
  if (known.status !== 200) {
    throw new DemoError('the customers are not seeded: run npm run db:seed first');
  }

  const out: DemoOrder[] = [];
  const keep = (what: string, customer: string, order: OrderDetailDto) => {
    out.push({
      what,
      customer,
      orderRef: order.orderRef,
      id: order.id,
      paymentStatus: order.paymentStatus,
      orderStatus: order.orderStatus,
      emailStatus: order.notifications[0]?.status ?? 'none',
    });
    deps.log(`  ${order.orderRef}  ${what}`);
  };

  deps.log('Creating demo orders through the API:');

  // 1. Paid, with a category coupon on a mixed cart: FURN15 takes 15% off the Sofa only.
  const alice = 'alice@example.com';
  keep(
    'paid, FURN15 on a mixed cart (GB, GBP)',
    'Alice',
    await pay(
      (
        await create(
          alice,
          [
            { productId: 'prod_sofa', quantity: 1 },
            { productId: 'prod_laptop', quantity: 1 },
          ],
          'FURN15',
        )
      ).id,
    ),
  );

  // 2. Paid in euros with Irish VAT (23%) and an electronics coupon.
  keep(
    'paid in euros with Irish VAT, ELEC5 (IE, EUR)',
    'Brian',
    await pay(
      (await create('brian@example.com', [{ productId: 'prod_headphones', quantity: 2 }], 'ELEC5'))
        .id,
    ),
  );

  // 3. Paid, then refunded: the stock goes back and the order ends `refunded`.
  {
    const paid = await pay(
      (await create('emma@example.com', [{ productId: 'prod_notebook', quantity: 3 }])).id,
    );
    const asked = await request('POST', `/orders/${paid.id}/refund`, undefined, {
      'idempotency-key': crypto.randomUUID(),
    });
    if (asked.status !== 202) throw refused('a refund', asked.status, asked.json);
    keep(
      'paid, then fully refunded',
      'Emma',
      await until(`the refund of order ${paid.id}`, async () => {
        const order = await load(paid.id);
        return order.paymentStatus === 'refunded' ? order : null;
      }),
    );
  }

  // 4. Left pending, no payment attempt: expires on its own ten minutes after it was made.
  keep(
    'pending, no payment started (IE, GBP); expires in 10 minutes',
    'Ciara',
    await create('ciara@example.com', [{ productId: 'prod_notebook', quantity: 2 }]),
  );

  // 5. Pending with an attempt that is waiting for the simulated bank's answer.
  {
    const order = await create('david@example.com', [
      { productId: 'prod_headphones', quantity: 1 },
    ]);
    await startAttempt(order.id);
    keep(
      'pending, waiting for the bank (GB, EUR); expires in 10 minutes',
      'David',
      await load(order.id),
    );
  }

  // 6. A declined payment: the attempt failed and the order can still be paid.
  keep(
    'payment declined, still payable',
    'Emma',
    await decline(
      (await create('emma@example.com', [{ productId: 'prod_notebook', quantity: 1 }])).id,
    ),
  );

  // 7. Declined, then paid on a second attempt. The address is typed in capitals with spaces
  //    around it, and the coupon in lower case: both are found all the same.
  {
    const order = await create(
      '  FRANK.WALSH@EXAMPLE.COM ',
      [
        { productId: 'prod_pencil', quantity: 4 },
        { productId: 'prod_notebook', quantity: 1 },
      ],
      'welcome5',
    );
    await decline(order.id);
    keep('declined, then paid on a second attempt (IE, EUR)', 'Frank', await pay(order.id));
  }

  // 8. Expired unpaid: the deadline is moved back, then the real expiry runs.
  {
    const order = await create('brian@example.com', [{ productId: 'prod_notebook', quantity: 1 }]);
    await overdue(order.id);
    if ((await expireOrder(deps.db, order.id)) !== 'expired') {
      throw new DemoError(`order ${order.orderRef} was not expired`);
    }
    keep(
      'expired unpaid; its stock is back, Brian is one abandoned order up',
      'Brian',
      await load(order.id),
    );
  }

  // 9. A payment that arrives after the deadline is never applied: it is refunded on its own
  //    (call C7). The approval has to reach the bank before the minute's sweeper expires the
  //    order, so a lost race is tried again with a new order.
  {
    let done: OrderDetailDto | null = null;
    for (let attempt = 1; attempt <= 3 && done === null; attempt += 1) {
      const order = await create('ciara@example.com', [
        { productId: 'prod_notebook', quantity: 1 },
      ]);
      const reference = await startAttempt(order.id);
      await overdue(order.id);
      if ((await decide(reference, 'approve')) !== 202) continue;
      await until(`the late payment of order ${order.id} to be refunded`, async () => {
        const current = await load(order.id);
        return current.refunds.some(
          (r) => r.kind === 'unapplied_payment' && r.status === 'succeeded',
        )
          ? current
          : null;
      });
      await expireOrder(deps.db, order.id);
      done = await load(order.id);
    }
    if (done === null) throw new DemoError('the late payment could not be set up: run it again');
    keep('expired; a late payment was not applied and was refunded', 'Ciara', done);
  }

  // 10. Paid, but the confirmation email failed for good. The payment and the order are untouched;
  //     the email is `dead` and `npm run email:redrive` sends it again.
  {
    const chaos = (body: unknown) =>
      fetch(`${deps.mailpitUrl}/api/v1/chaos`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    await chaos({ Recipient: { ErrorCode: 550, Probability: 100 } });
    try {
      const order = await create('alice@example.com', [
        { productId: 'prod_notebook', quantity: 1 },
      ]);
      await answer(await startAttempt(order.id), 'approve');
      keep(
        'paid, but the confirmation email is dead (re-drive it with npm run email:redrive)',
        'Alice',
        await until(`the email of order ${order.id} to fail`, async () => {
          const current = await load(order.id);
          return current.paymentStatus === 'paid' && current.notifications[0]?.status === 'dead'
            ? current
            : null;
        }),
      );
    } finally {
      await chaos({});
    }
  }

  return out;
}
