import {
  COUPON_REJECTIONS,
  CustomerDto,
  ProductDto,
  QuoteResponse,
  type CouponRejection,
} from '@orders/shared';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AppProviders } from '../../App.tsx';
import { createQueryClient } from '../../query.ts';
import { AppRoutes } from '../../routes.tsx';
import {
  alice,
  mockApi,
  problem,
  renderApp,
  type MockCall,
  type MockReply,
} from '../../test/render.tsx';
import { cartFingerprint, emptyCart, withQuantity, type Cart } from './cart.ts';

// W1 (design section 13): the Shop shows server-quoted totals and coupon errors, maps each error
// code as in design section 11, and follows the idempotency key rule. The fake server answers with
// numbers no client arithmetic could produce, so a total that is computed in the browser shows.

const ORDER_ID = '0b9f3f6e-8a0e-4d5e-9c3b-2f1a7d6c5b4a';
const HOSTILE_NAME = '<img src=x onerror="window.__pwned = true">';

function product(over: Partial<ProductDto> & Pick<ProductDto, 'id' | 'name'>): ProductDto {
  return ProductDto.parse({
    shortDescription: `About ${over.name}`,
    category: 'furniture',
    unitNetMinor: 45000,
    currency: 'GBP',
    availability: 'in_stock',
    maxQuantity: 5,
    ...over,
  });
}

const PRODUCTS = [
  product({ id: 'prod_sofa', name: 'Oak Sofa', maxQuantity: 5 }),
  product({
    id: 'prod_cable',
    name: 'USB Cable',
    category: 'electronics',
    unitNetMinor: 1500,
    availability: 'backorder',
    maxQuantity: 99,
  }),
  product({ id: 'prod_lamp', name: 'Desk Lamp', availability: 'sold_out', maxQuantity: 0 }),
  product({ id: 'prod_evil', name: HOSTILE_NAME, unitNetMinor: 100 }),
];

/** A quote whose figures do not add up: 1,234.57 + 314.15 is not 999.99, so only a verbatim total shows. */
function quote(over: Record<string, unknown> = {}): QuoteResponse {
  return QuoteResponse.parse({
    subtotalNetMinor: 123457,
    discountMinor: 0,
    netTotalMinor: 123457,
    vatRateBps: 2000,
    vatMinor: 31415,
    totalMinor: 99999,
    currency: 'GBP',
    deliveryCountry: 'GB',
    lines: [
      {
        productId: 'prod_sofa',
        name: 'Oak Sofa',
        category: 'furniture',
        quantity: 1,
        unitNetMinor: 45000,
        lineNetMinor: 31337,
        lineDiscountMinor: 0,
        lineNetAfterDiscountMinor: 31337,
      },
    ],
    coupon: null,
    warnings: [],
    ...over,
  });
}

const CUSTOMER = CustomerDto.parse({
  id: 'cus_alice',
  name: 'Alice Morgan',
  deliveryCountry: 'GB',
  orderCurrency: 'GBP',
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Handlers = Parameters<typeof mockApi>[0];

/** The fake server of the Shop: catalogue, a fixed quote, and the order screen's read (a 404). */
function shop(overrides: Handlers = {}) {
  return mockApi({
    'GET /api/products': () => ({ body: PRODUCTS }),
    'POST /api/orders/quote': () => ({ body: quote() }),
    [`GET /api/orders/${ORDER_ID}`]: () => problem('order_not_found'),
    ...overrides,
  });
}

const CREATED: MockReply = { status: 201, body: { id: ORDER_ID } };

function callsTo(calls: MockCall[], method: string, path: string) {
  return calls.filter((call) => call.method === method && call.path === path);
}
const quoteCalls = (calls: MockCall[]) => callsTo(calls, 'POST', '/api/orders/quote');
const orderCalls = (calls: MockCall[]) => callsTo(calls, 'POST', '/api/orders');
const keysOf = (calls: MockCall[]) =>
  orderCalls(calls).map((c) => c.headers.get('idempotency-key'));

async function open() {
  const view = renderApp('/', { customer: alice });
  await screen.findByRole('heading', { name: 'Oak Sofa' });
  return view;
}

async function add(user: Awaited<ReturnType<typeof open>>['user'], name: string, times = 1) {
  const button = await screen.findByRole('button', { name: `Increase quantity of ${name}` });
  for (let i = 0; i < times; i += 1) await user.click(button);
}

const cartPanel = () => screen.getByRole('region', { name: 'Your cart' });
const placeButton = () =>
  screen.getByRole<HTMLButtonElement>('button', { name: /place order|placing order/i });

/** The text of the `<dd>` that goes with a `<dt>` of the totals. */
function figure(label: string | RegExp): string | null | undefined {
  return within(cartPanel()).getByText(label, { selector: 'dt' }).nextElementSibling?.textContent;
}

async function openWithPricedCart() {
  const view = await open();
  await add(view.user, 'Oak Sofa');
  await within(cartPanel()).findByText('£999.99');
  await waitFor(() => {
    expect(placeButton().disabled).toBe(false);
  });
  return view;
}

describe('identification', () => {
  it('shows an unknown address by the field and stores nothing', async () => {
    const api = mockApi({
      'POST /api/customers/lookup': () => problem('customer_not_found'),
    });
    const { user } = renderApp('/');

    await user.type(screen.getByLabelText('Email address'), 'nobody@example.com');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    const message = await screen.findByText(/could not find a customer with that email/i);
    const input = screen.getByLabelText('Email address');
    expect(input.getAttribute('aria-describedby')).toContain(message.id);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(localStorage.getItem('orders.customer')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Products' })).toBeNull();
    expect(api.calls).toHaveLength(1);
  });

  it('does not ask the server about text that is not an address', async () => {
    const api = mockApi({});
    const { user } = renderApp('/');

    await user.type(screen.getByLabelText('Email address'), 'not-an-address');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText(/enter a valid email address/i)).toBeTruthy();
    expect(api.calls).toHaveLength(0);
  });

  it('shows the catalogue after a known address and keeps the customer', async () => {
    shop({ 'POST /api/customers/lookup': () => ({ body: CUSTOMER }) });
    const { user } = renderApp('/');

    await user.type(screen.getByLabelText('Email address'), ' Alice@Example.com ');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByRole('heading', { name: 'Oak Sofa' })).toBeTruthy();
    const stored = JSON.parse(localStorage.getItem('orders.customer') ?? 'null') as {
      id: string;
      email: string;
    };
    expect(stored).toMatchObject({ id: 'cus_alice', email: 'alice@example.com' });
  });

  it('asks for the customer again when the stored one is unknown to the server', async () => {
    shop({ 'GET /api/products': () => problem('customer_not_found') });
    renderApp('/', { customer: alice });

    expect(await screen.findByRole('heading', { name: 'Who is ordering?' })).toBeTruthy();
    expect(localStorage.getItem('orders.customer')).toBeNull();
  });

  it('switching customer clears the identification, the cart and the idempotency key', async () => {
    shop({
      'POST /api/orders': () => problem('service_unavailable'),
      'POST /api/customers/lookup': () => ({ body: CUSTOMER }),
    });
    const { user } = await openWithPricedCart();
    await user.click(placeButton());
    await screen.findByText(/busy right now/i);
    expect(sessionStorage.getItem('orders.idem')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Switch customer' }));

    expect(await screen.findByRole('heading', { name: 'Who is ordering?' })).toBeTruthy();
    expect(localStorage.getItem('orders.customer')).toBeNull();
    expect(sessionStorage.getItem('orders.idem')).toBeNull();

    // The next customer starts with an empty cart.
    await user.type(screen.getByLabelText('Email address'), 'alice@example.com');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: 'Oak Sofa' });
    expect(within(cartPanel()).getByText(/your cart is empty/i)).toBeTruthy();
  });
});

describe('catalogue and cart', () => {
  it('asks for the catalogue by customer id, never by address', async () => {
    const api = shop();
    await open();

    const [call] = callsTo(api.calls, 'GET', '/api/products');
    expect(call?.url.search).toBe('?customerId=cus_alice');
    expect(call?.url.href).not.toContain('@');
  });

  it('shows the availability of each product', async () => {
    shop();
    await open();
    const sofa = screen.getByRole('heading', { name: 'Oak Sofa' }).closest('li');
    const cable = screen.getByRole('heading', { name: 'USB Cable' }).closest('li');
    const lamp = screen.getByRole('heading', { name: 'Desk Lamp' }).closest('li');
    expect(within(sofa as HTMLElement).getByText('In stock')).toBeTruthy();
    expect(within(cable as HTMLElement).getByText('Backorder')).toBeTruthy();
    expect(within(lamp as HTMLElement).getByText('Sold out')).toBeTruthy();
    expect(within(sofa as HTMLElement).getByText('£450.00')).toBeTruthy();
  });

  it('cannot add a sold-out product', async () => {
    const api = shop();
    const { user } = await open();
    const increase = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Increase quantity of Desk Lamp',
    });

    expect(increase.disabled).toBe(true);
    await user.click(increase);

    expect(within(cartPanel()).getByText(/your cart is empty/i)).toBeTruthy();
    expect(localStorage.getItem('orders.cart')).toBeNull();
    expect(quoteCalls(api.calls)).toHaveLength(0);
  });

  it('stops the quantity at the maximum the server allows', async () => {
    shop();
    const { user } = await open();
    await add(user, 'Oak Sofa', 7);

    const group = screen.getByRole('group', { name: 'Quantity of Oak Sofa' });
    expect(group.textContent).toContain('5');
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Increase quantity of Oak Sofa' })
        .disabled,
    ).toBe(true);
  });

  it('shows a product name as text, never as markup', async () => {
    shop();
    const { user } = await open();

    expect(screen.getByRole('heading', { name: HOSTILE_NAME })).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
    await add(user, HOSTILE_NAME);
    expect(within(cartPanel()).getByText(HOSTILE_NAME)).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it('shows the empty and the failed catalogue', async () => {
    shop({ 'GET /api/products': () => ({ body: [] }) });
    renderApp('/', { customer: alice });
    expect(await screen.findByText(/no products are available/i)).toBeTruthy();
  });

  it('offers a retry when the catalogue cannot be loaded', async () => {
    let failing = true;
    shop({
      'GET /api/products': () => (failing ? problem('internal_error') : { body: PRODUCTS }),
    });
    const { user } = renderApp('/', { customer: alice });

    expect(await screen.findByText(/something went wrong on our side/i)).toBeTruthy();
    failing = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Oak Sofa' })).toBeTruthy();
  });
});

describe('the quote', () => {
  it('shows the totals the server quoted, verbatim', async () => {
    const api = shop({
      'POST /api/orders/quote': () => ({
        body: quote({
          discountMinor: 7777,
          coupon: { applied: true, code: 'SAVE10', discountBps: 1000, category: null },
        }),
      }),
    });
    const { user } = await open();
    await add(user, 'Oak Sofa');
    await within(cartPanel()).findByText('£999.99');

    expect(figure('Subtotal')).toBe('£1,234.57');
    expect(figure('Discount')).toBe('−£77.77');
    expect(figure('VAT (20%)')).toBe('£314.15');
    expect(figure('Total')).toBe('£999.99');
    // The line's own amount is the server's too (45000 x 1 would be £450.00).
    expect(within(cartPanel()).getByText('£313.37')).toBeTruthy();
    expect(within(cartPanel()).queryByText('£450.00')).toBeNull();

    const [call] = quoteCalls(api.calls);
    expect(call?.body).toEqual({
      email: 'alice@example.com',
      lines: [{ productId: 'prod_sofa', quantity: 1 }],
    });
  });

  it('leaves the discount out when there is none', async () => {
    shop();
    const { user } = await open();
    await add(user, 'Oak Sofa');
    await within(cartPanel()).findByText('£999.99');
    expect(within(cartPanel()).queryByText('Discount', { selector: 'dt' })).toBeNull();
  });

  it('prices a cart only after it stops changing, and asks once', async () => {
    const api = shop();
    const { user } = await open();
    await add(user, 'Oak Sofa', 3);
    await within(cartPanel()).findByText('£999.99');

    const calls = quoteCalls(api.calls);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toMatchObject({ lines: [{ productId: 'prod_sofa', quantity: 3 }] });
  });

  it('shows only the answer for the cart that is on screen', async () => {
    const first = deferred<MockReply>();
    let asked = 0;
    const api = shop({
      'POST /api/orders/quote': () => {
        asked += 1;
        return asked === 1 ? first.promise : { body: quote({ totalMinor: 22222 }) };
      },
    });
    const { user } = await open();

    await add(user, 'Oak Sofa');
    await waitFor(() => {
      expect(quoteCalls(api.calls)).toHaveLength(1);
    });
    await add(user, 'Oak Sofa');
    await within(cartPanel()).findByText('£222.22');

    // The slow answer for the first cart arrives late and is dropped.
    first.resolve({ body: quote({ totalMinor: 11111 }) });
    await act(async () => {
      await new Promise((done) => setTimeout(done, 50));
    });
    expect(figure('Total')).toBe('£222.22');
    expect(within(cartPanel()).queryByText('£111.11')).toBeNull();
  });

  it('cannot place the order while the price is pending or missing', async () => {
    shop();
    const { user } = await open();
    expect(placeButton().disabled).toBe(true);

    await add(user, 'Oak Sofa');
    expect(placeButton().disabled).toBe(true);
    await waitFor(() => {
      expect(placeButton().disabled).toBe(false);
    });

    // A change makes the answer stale at once, before the new one is asked for.
    await add(user, 'Oak Sofa');
    expect(placeButton().disabled).toBe(true);
    await waitFor(() => {
      expect(placeButton().disabled).toBe(false);
    });
  });

  it('shows a failed quote and prices again on request', async () => {
    let failing = true;
    shop({
      'POST /api/orders/quote': () =>
        failing ? problem('service_unavailable') : { body: quote() },
    });
    const { user } = await open();
    await add(user, 'Oak Sofa');

    expect(await within(cartPanel()).findByText(/service is busy/i)).toBeTruthy();
    expect(placeButton().disabled).toBe(true);
    failing = false;
    await user.click(within(cartPanel()).getByRole('button', { name: 'Try again' }));
    expect(await within(cartPanel()).findByText('£999.99')).toBeTruthy();
  });

  it('shows the warnings of the quote and holds the order back when stock is short', async () => {
    shop({
      'POST /api/orders/quote': () => ({
        body: quote({
          warnings: [
            { code: 'backorder', productId: 'prod_cable', requested: 4, available: 1 },
            { code: 'insufficient_stock', productId: 'prod_sofa', requested: 3, available: 2 },
          ],
        }),
      }),
    });
    const { user } = await open();
    await add(user, 'Oak Sofa');
    await within(cartPanel()).findByText('£999.99');

    expect(within(cartPanel()).getByText(/only 2 available, you asked for 3/i)).toBeTruthy();
    expect(within(cartPanel()).getByText(/4 requested, 1 in stock now/i)).toBeTruthy();
    expect(placeButton().disabled).toBe(true);
  });
});

describe('the coupon', () => {
  const REASON_TEXT: Record<CouponRejection, RegExp> = {
    unknown: /not recognised/i,
    expired: /has expired/i,
    no_eligible_lines: /does not apply to anything/i,
    no_effect: /would not change the price/i,
    zero_total: /whole order free/i,
  };

  it.each(COUPON_REJECTIONS)('shows the reason %s by the coupon field', async (reason) => {
    const api = shop({
      'POST /api/orders/quote': () => ({
        body: quote({ coupon: { applied: false, code: 'NOPE', reason } }),
      }),
    });
    const { user } = await open();
    await add(user, 'Oak Sofa');
    await user.type(screen.getByLabelText('Coupon code'), ' nope ');

    const message = await screen.findByText(REASON_TEXT[reason]);
    const input = screen.getByLabelText('Coupon code');
    expect(input.getAttribute('aria-describedby')).toBe(message.id);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    await within(cartPanel()).findByText('£999.99');
    expect(placeButton().disabled).toBe(true);
    // The text goes to the server as typed; the server trims and upper-cases it.
    expect(quoteCalls(api.calls).at(-1)?.body).toMatchObject({ couponCode: 'nope' });
  });

  it('says when a coupon was applied', async () => {
    shop({
      'POST /api/orders/quote': () => ({
        body: quote({
          discountMinor: 7777,
          coupon: { applied: true, code: 'SAVE10', discountBps: 1000, category: 'furniture' },
        }),
      }),
    });
    const { user } = await open();
    await add(user, 'Oak Sofa');
    await user.type(screen.getByLabelText('Coupon code'), 'save10');

    expect(await screen.findByText('Coupon SAVE10 applied to furniture only.')).toBeTruthy();
    await waitFor(() => {
      expect(placeButton().disabled).toBe(false);
    });
  });

  it('keeps the coupon out of the request when it is blank', async () => {
    const api = shop();
    const { user } = await open();
    await user.type(screen.getByLabelText('Coupon code'), '   ');
    await add(user, 'Oak Sofa');
    await within(cartPanel()).findByText('£999.99');
    expect(quoteCalls(api.calls)[0]?.body).not.toHaveProperty('couponCode');
  });
});

describe('placing the order', () => {
  it('sends the quoted total with a key, then goes to the order and forgets the key', async () => {
    const api = shop({ 'POST /api/orders': () => CREATED });
    const { user } = await openWithPricedCart();

    await user.click(placeButton());

    await waitFor(() => {
      expect(callsTo(api.calls, 'GET', `/api/orders/${ORDER_ID}`)).toHaveLength(1);
    });
    const [call] = orderCalls(api.calls);
    expect(call?.body).toEqual({
      email: 'alice@example.com',
      lines: [{ productId: 'prod_sofa', quantity: 1 }],
      expectedTotalMinor: 99999,
    });
    expect(call?.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(sessionStorage.getItem('orders.idem')).toBeNull();
  });

  it('sends one request for two quick clicks and disables the button meanwhile', async () => {
    const created = deferred<MockReply>();
    const api = shop({ 'POST /api/orders': () => created.promise });
    await openWithPricedCart();
    const button = placeButton();

    // Both clicks land before React renders again, so only the in-flight guard can stop the second.
    act(() => {
      button.click();
      button.click();
    });

    expect(orderCalls(api.calls)).toHaveLength(1);
    await waitFor(() => {
      expect(placeButton().disabled).toBe(true);
    });
    expect(placeButton().textContent).toBe('Placing order…');

    created.resolve(CREATED);
    await waitFor(() => {
      expect(callsTo(api.calls, 'GET', `/api/orders/${ORDER_ID}`)).toHaveLength(1);
    });
    expect(orderCalls(api.calls)).toHaveLength(1);
  });

  describe('the idempotency key', () => {
    it('is kept for the same cart after a 503', async () => {
      const api = shop({ 'POST /api/orders': () => problem('service_unavailable') });
      const { user } = await openWithPricedCart();

      await user.click(placeButton());
      await screen.findByText(/busy right now/i);
      await user.click(placeButton());
      await waitFor(() => {
        expect(orderCalls(api.calls)).toHaveLength(2);
      });

      const [first, second] = keysOf(api.calls);
      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      expect(second).toBe(first);
      expect(screen.getByText(/placing it again is safe/i)).toBeTruthy();
    });

    it('is kept for the same cart after a network error', async () => {
      const api = shop({
        'POST /api/orders': () => {
          throw new TypeError('offline');
        },
      });
      const { user } = await openWithPricedCart();

      await user.click(placeButton());
      await screen.findByText(/could not reach the server/i);
      await user.click(placeButton());
      await waitFor(() => {
        expect(orderCalls(api.calls)).toHaveLength(2);
      });

      const [first, second] = keysOf(api.calls);
      expect(second).toBe(first);
    });

    it('is kept after a 5xx that is not a problem answer', async () => {
      const api = shop({ 'POST /api/orders': () => ({ status: 502, body: 'Bad gateway' }) });
      const { user } = await openWithPricedCart();

      await user.click(placeButton());
      await screen.findByText(/something unexpected happened/i);
      await user.click(placeButton());
      await waitFor(() => {
        expect(orderCalls(api.calls)).toHaveLength(2);
      });
      const [first, second] = keysOf(api.calls);
      expect(second).toBe(first);
    });

    it('is new after a 422 for the same cart', async () => {
      const api = shop({
        'POST /api/orders': () =>
          problem('product_not_purchasable', 422, {
            productId: 'prod_sofa',
            reason: 'unknown_product',
          }),
      });
      const { user } = await openWithPricedCart();

      await user.click(placeButton());
      await screen.findByText(/cannot be bought/i);
      expect(sessionStorage.getItem('orders.idem')).toBeNull();
      await user.click(placeButton());
      await waitFor(() => {
        expect(orderCalls(api.calls)).toHaveLength(2);
      });

      const [first, second] = keysOf(api.calls);
      expect(first).toBeTruthy();
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
    });

    it('is new after a 201, even for the same cart again', async () => {
      const api = shop({ 'POST /api/orders': () => CREATED });
      const { user } = await openWithPricedCart();
      await user.click(placeButton());
      await waitFor(() => {
        expect(callsTo(api.calls, 'GET', `/api/orders/${ORDER_ID}`)).toHaveLength(1);
      });
      expect(sessionStorage.getItem('orders.idem')).toBeNull();

      // The same cart built again on the Shop gets its own key.
      await user.click(screen.getByRole('link', { name: 'Shop' }));
      await add(user, 'Oak Sofa');
      await within(cartPanel()).findByText('£999.99');
      await waitFor(() => {
        expect(placeButton().disabled).toBe(false);
      });
      await user.click(placeButton());
      await waitFor(() => {
        expect(orderCalls(api.calls)).toHaveLength(2);
      });

      const [first, second] = keysOf(api.calls);
      expect(second).not.toBe(first);
    });

    it('is new after a change to the cart', async () => {
      const api = shop({ 'POST /api/orders': () => problem('service_unavailable') });
      const { user } = await openWithPricedCart();
      await user.click(placeButton());
      await screen.findByText(/busy right now/i);

      await add(user, 'Oak Sofa');
      await waitFor(() => {
        expect(placeButton().disabled).toBe(false);
      });
      await user.click(placeButton());
      await waitFor(() => {
        expect(orderCalls(api.calls)).toHaveLength(2);
      });

      const [first, second] = keysOf(api.calls);
      expect(second).not.toBe(first);
    });

    it('treats the same lines, ordered and written differently, as one cart', () => {
      const a: Cart = {
        lines: [
          { productId: 'prod_b', quantity: 2 },
          { productId: 'prod_a', quantity: 1 },
        ],
        coupon: ' save10 ',
      };
      const b: Cart = {
        lines: [
          { productId: 'prod_a', quantity: 1 },
          { productId: 'prod_b', quantity: 2 },
        ],
        coupon: 'SAVE10',
      };
      expect(cartFingerprint(a)).toBe(cartFingerprint(b));
      expect(cartFingerprint(withQuantity(a, 'prod_a', 2))).not.toBe(cartFingerprint(b));
      expect(cartFingerprint({ ...a, coupon: 'OTHER' })).not.toBe(cartFingerprint(b));
      expect(cartFingerprint(emptyCart)).not.toBe(cartFingerprint(b));
    });
  });

  describe('when the server refuses', () => {
    it('price_changed: shows the fresh quote and sends the new total with a new key on confirm', async () => {
      let answer: 'changed' | 'created' = 'changed';
      const api = shop({
        'POST /api/orders': () =>
          answer === 'changed'
            ? problem('price_changed', 409, { quote: quote({ totalMinor: 88888 }) })
            : CREATED,
      });
      const { user } = await openWithPricedCart();

      await user.click(placeButton());

      const alert = await screen.findByText(/the price changed since you last looked/i);
      expect(within(alert).getByText('£888.88')).toBeTruthy();
      expect(figure('Total')).toBe('£888.88');
      expect(placeButton().textContent).toBe('Confirm new total and place order');
      expect(placeButton().disabled).toBe(false);
      expect(orderCalls(api.calls)).toHaveLength(1);

      answer = 'created';
      await user.click(placeButton());
      await waitFor(() => {
        expect(callsTo(api.calls, 'GET', `/api/orders/${ORDER_ID}`)).toHaveLength(1);
      });
      const [first, second] = orderCalls(api.calls);
      expect(first?.body).toMatchObject({ expectedTotalMinor: 99999 });
      expect(second?.body).toMatchObject({ expectedTotalMinor: 88888 });
      expect(second?.headers.get('idempotency-key')).not.toBe(
        first?.headers.get('idempotency-key'),
      );
    });

    it('insufficient_stock: refreshes the catalogue and marks the short line', async () => {
      const api = shop({
        'POST /api/orders': () =>
          problem('insufficient_stock', 409, {
            productId: 'prod_sofa',
            requested: 2,
            available: 1,
          }),
      });
      const { user } = await open();
      await add(user, 'USB Cable');
      await add(user, 'Oak Sofa', 2);
      await within(cartPanel()).findByText('£999.99');
      await waitFor(() => {
        expect(placeButton().disabled).toBe(false);
      });

      await user.click(placeButton());

      const lines = within(cartPanel()).getAllByRole('listitem');
      const sofa = lines.find((line) => line.textContent?.includes('Oak Sofa'));
      const cable = lines.find((line) => line.textContent?.includes('USB Cable'));
      await waitFor(() => {
        expect(
          within(sofa as HTMLElement).getByText(/only 1 available, you asked for 2/i),
        ).toBeTruthy();
      });
      expect(within(cable as HTMLElement).queryByText(/not enough stock/i)).toBeNull();
      await waitFor(() => {
        expect(callsTo(api.calls, 'GET', '/api/products')).toHaveLength(2);
      });
      expect(sessionStorage.getItem('orders.idem')).toBeNull();

      // Changing that product's quantity clears the mark.
      await user.click(screen.getByRole('button', { name: 'Decrease quantity of Oak Sofa' }));
      expect(within(cartPanel()).queryByText(/not enough stock/i)).toBeNull();
    });

    it('coupon_invalid: shows the reason by the coupon field', async () => {
      shop({
        'POST /api/orders': () => problem('coupon_invalid', 422, { reason: 'expired' }),
      });
      const { user } = await open();
      await add(user, 'Oak Sofa');
      await user.type(screen.getByLabelText('Coupon code'), 'SAVE10');
      await within(cartPanel()).findByText('£999.99');
      await waitFor(() => {
        expect(placeButton().disabled).toBe(false);
      });

      await user.click(placeButton());

      const message = await screen.findByText(/has expired/i);
      expect(screen.getByLabelText('Coupon code').getAttribute('aria-describedby')).toBe(
        message.id,
      );
      expect(placeButton().disabled).toBe(true);
    });

    it.each(['customer_email_unknown', 'customer_not_found'] as const)(
      '%s: clears the stored identification',
      async (code) => {
        shop({ 'POST /api/orders': () => problem(code) });
        await openWithPricedCart();

        act(() => {
          placeButton().click();
        });

        expect(await screen.findByRole('heading', { name: 'Who is ordering?' })).toBeTruthy();
        expect(localStorage.getItem('orders.customer')).toBeNull();
      },
    );

    it('idempotency_key_reuse: asks to try again and uses a new key', async () => {
      let asked = 0;
      const api = shop({
        'POST /api/orders': () => {
          asked += 1;
          return asked === 1 ? problem('idempotency_key_reuse') : CREATED;
        },
      });
      const { user } = await openWithPricedCart();

      await user.click(placeButton());
      expect(await screen.findByText(/could not be completed/i)).toBeTruthy();
      expect(sessionStorage.getItem('orders.idem')).toBeNull();

      await user.click(placeButton());
      await waitFor(() => {
        expect(callsTo(api.calls, 'GET', `/api/orders/${ORDER_ID}`)).toHaveLength(1);
      });
      const [first, second] = keysOf(api.calls);
      expect(second).not.toBe(first);
    });

    it('anything else: shows a banner with the request id', async () => {
      shop({
        'POST /api/orders': () =>
          problem('internal_error', 500, { requestId: '7d3c9f0e-1111-4222-8333-444455556666' }),
      });
      const { user } = await openWithPricedCart();

      await user.click(placeButton());

      const banner = await screen.findByText(/something went wrong on our side/i);
      expect(banner.closest('[role="alert"]')?.textContent).toContain(
        '7d3c9f0e-1111-4222-8333-444455556666',
      );
    });
  });
});

describe('the cart lives in memory only', () => {
  /** What a reload does to the app: the page is gone, the browser storage stays. */
  function reload(view: { unmount: () => void }) {
    view.unmount();
    return render(
      <AppProviders queryClient={createQueryClient({ retryDelayMs: 0 })}>
        <MemoryRouter initialEntries={['/']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>,
    );
  }

  it('writes nothing under orders.cart, and a reload starts with an empty cart', async () => {
    shop();
    const view = await open();
    await add(view.user, 'Oak Sofa', 2);
    await view.user.type(screen.getByLabelText('Coupon code'), 'SAVE10');
    await within(cartPanel()).findByText('£999.99');
    expect(within(cartPanel()).getByText('Oak Sofa')).toBeTruthy();

    // Only the identification is stored, in localStorage; the cart is stored nowhere.
    expect(localStorage.getItem('orders.cart')).toBeNull();
    expect(sessionStorage.getItem('orders.cart')).toBeNull();
    expect(localStorage.length).toBe(1);
    expect(localStorage.key(0)).toBe('orders.customer');
    expect(sessionStorage.length).toBe(0);

    reload(view);

    // Still identified, with nothing in the cart.
    await screen.findByRole('heading', { name: 'Oak Sofa' });
    expect(within(cartPanel()).getByText(/your cart is empty/i)).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Quantity of Oak Sofa' }).textContent).toContain('0');
    expect(screen.getByLabelText<HTMLInputElement>('Coupon code').value).toBe('');
    expect(placeButton().disabled).toBe(true);
    expect(localStorage.getItem('orders.cart')).toBeNull();
  });

  it('keeps only the idempotency key in sessionStorage after a failed order', async () => {
    shop({ 'POST /api/orders': () => problem('service_unavailable') });
    const { user } = await openWithPricedCart();

    await user.click(placeButton());
    await screen.findByText(/busy right now/i);

    // The key carries the cart's fingerprint, not the cart; the cart itself is stored nowhere.
    expect(sessionStorage.length).toBe(1);
    expect(sessionStorage.key(0)).toBe('orders.idem');
    expect(localStorage.getItem('orders.cart')).toBeNull();
  });
});
