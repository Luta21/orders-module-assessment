import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProductDto, QuoteResponse } from '@orders/shared';
import { screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import {
  ATTEMPT_ID,
  ORDER_ID,
  REFUND_ID,
  attempt,
  event,
  makeOrder,
  notification,
  paidOrder,
  refund,
} from './screens/order/orderFixtures.ts';
import { alice, brian, mockApi, problem, renderApp } from './test/render.tsx';

// W3 (design section 13): axe passes on the three screens, each in its main states. The pages are
// rendered whole (router, layout, providers) against a fake server, and axe runs on the document.
//
// Colour contrast is NOT checked by axe here. jsdom does not apply the stylesheets (Vitest does not
// process CSS) and has no canvas, so axe cannot compute a colour: the rule is turned off rather
// than left to report "incomplete" on every node. Two things stand in for it: the contrast of every
// colour pair of `base.css` is computed from the stylesheet's own custom properties below, and the
// Lighthouse run of phase P12 audits the real pages in a browser.

// Vitest gives an empty string for a stylesheet imported with `?raw`, so it is read from the disk.
const baseCss = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), 'styles', 'base.css'),
  'utf8',
);

// What the real page gets from `index.html` (the test document has neither): the language and the
// title. The `index.html` block below checks that the file really has them.
const indexDocument = new DOMParser().parseFromString(indexHtml, 'text/html');

beforeEach(() => {
  document.documentElement.lang = indexDocument.documentElement.lang;
  document.title = indexDocument.title;
  // jsdom has no canvas and prints "Not implemented" every time axe asks for one; a null context is
  // what it answers anyway.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

// The harness tests write straight into the body; nothing of theirs may reach the next test.
afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

// axe only runs these two rules for a whole page, and in jsdom it never takes the document for one,
// so on every page it reports them as "incomplete" ("needs review") and never as a violation. They
// are asserted directly instead (one main landmark, one level-one heading) by `problems` below.
const PAGE_LEVEL_RULES = new Set(['landmark-one-main', 'page-has-heading-one']);

// One "needs review" answer that was reviewed by hand and is accepted: the quantity stepper's
// buttons show "+" and "−" and are named "Increase quantity of <product>". axe cannot tell whether a
// symbol is the "visible text" that WCAG 2.5.3 (label in name) wants inside the name, so it asks for
// a review. A plus or minus sign is a symbol and not a word (a voice user says "increase quantity",
// and the name starts with it), so it is accepted. It is accepted only for these buttons: any other
// element, or any other text on them, is still reported.
const REVIEWED_STEPPER_BUTTON =
  /^<button[^>]* class="[^"]*\bstepper-button\b[^"]*"[^>]*>[+−-]<\/button>$/;

/**
 * Everything wrong with the page in the document, as sentences: each axe violation, each axe result
 * left "incomplete" other than the two page-level rules above (an unsure answer is not a pass), and
 * a page that does not have exactly one main landmark and exactly one level-one heading.
 */
async function problems(): Promise<string[]> {
  const results = await axe.run(document, {
    rules: { 'color-contrast': { enabled: false } },
    resultTypes: ['violations', 'incomplete'],
  });
  const describe = (kind: string, result: axe.Result) =>
    `${kind} ${result.id} (${result.impact ?? 'no impact'}): ${result.help}\n` +
    result.nodes
      .map((node) => `    ${node.target.join(' ')}: ${node.html.slice(0, 160)}`)
      .join('\n');
  const found = [
    ...results.violations.map((violation) => describe('violation', violation)),
    ...results.incomplete
      .filter((result) => !PAGE_LEVEL_RULES.has(result.id))
      .map((result) =>
        result.id === 'label-content-name-mismatch'
          ? {
              ...result,
              nodes: result.nodes.filter((node) => !REVIEWED_STEPPER_BUTTON.test(node.html)),
            }
          : result,
      )
      .filter((result) => result.nodes.length > 0)
      .map((result) => describe('needs review', result)),
  ];
  const mains = screen.queryAllByRole('main').length;
  const headings = screen.queryAllByRole('heading', { level: 1 }).length;
  if (mains !== 1) found.push(`the page has ${String(mains)} main landmarks, not 1`);
  if (headings !== 1) found.push(`the page has ${String(headings)} level-one headings, not 1`);
  return found;
}

async function expectAccessible() {
  expect(await problems()).toEqual([]);
}

const orderUrl = `GET /api/orders/${ORDER_ID}`;
const orderRoute = `/orders/${ORDER_ID}`;

describe('the harness', () => {
  it('reports a form field without a label and an image without text', async () => {
    document.body.innerHTML = '<main><h1>x</h1><input type="text" /><img src="x.png" /></main>';
    const found = (await problems()).join('\n');
    expect(found).toContain('violation label');
    expect(found).toContain('violation image-alt');
  });

  it('reports a page with no main landmark and no level-one heading', async () => {
    document.body.innerHTML = '<div><p>nothing to navigate by</p></div>';
    expect(await problems()).toEqual(
      expect.arrayContaining([
        'the page has 0 main landmarks, not 1',
        'the page has 0 level-one headings, not 1',
      ]),
    );
  });

  it('reports two main landmarks and two level-one headings', async () => {
    document.body.innerHTML = '<main><h1>a</h1></main><main><h1>b</h1></main>';
    expect(await problems()).toEqual(
      expect.arrayContaining([
        'the page has 2 main landmarks, not 1',
        'the page has 2 level-one headings, not 1',
      ]),
    );
  });

  it('accepts the reviewed plus button and nothing else of that kind', async () => {
    document.body.innerHTML =
      '<main><h1>Title</h1>' +
      '<button type="button" class="button stepper-button" aria-label="Increase quantity of Sofa">+</button>' +
      '</main>';
    expect(await problems()).toEqual([]);

    // The exemption is for the symbol on the stepper's own buttons only. (axe lists one node of this
    // rule per run, so each case is a page of its own.)
    for (const button of [
      '<button type="button" aria-label="Increase quantity of Sofa">+</button>',
      '<button type="button" class="stepper-button" aria-label="Increase quantity of Sofa">Add</button>',
    ]) {
      document.body.innerHTML = `<main><h1>Title</h1>${button}</main>`;
      const found = (await problems()).join('\n');
      expect(found).toContain('label-content-name-mismatch');
      expect(found).toContain(button);
    }
  });

  it('finds nothing wrong in a small correct page', async () => {
    document.body.innerHTML =
      '<header><nav aria-label="Main"><a href="/">Home</a></nav></header>' +
      '<main><h1>Title</h1><label for="a">Name</label><input id="a" type="text" /></main>';
    expect(await problems()).toEqual([]);
  });
});

describe('index.html', () => {
  it('declares the language, a title and a viewport that allows zooming', () => {
    expect(indexDocument.documentElement.getAttribute('lang')).toBe('en');
    expect(indexDocument.title.trim()).not.toBe('');
    const viewport = indexDocument.querySelector('meta[name="viewport"]')?.getAttribute('content');
    expect(viewport).toContain('width=device-width');
    expect(viewport).not.toMatch(/user-scalable\s*=\s*(no|0)/);
    expect(viewport).not.toMatch(/maximum-scale/);
  });
});

describe('the shell', () => {
  it('has no violations for a visitor nobody has identified, on a page that does not exist', async () => {
    renderApp('/nowhere');
    await screen.findByRole('heading', { level: 1, name: 'Page not found' });
    await expectAccessible();
  });
});

describe('the Orders screen', () => {
  const row = (number: number, overrides: Record<string, unknown> = {}) => ({
    id: `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`,
    orderNumber: number,
    orderRef: `ORD-${String(number)}`,
    customerId: 'cus_alice',
    customerName: 'Alice Morgan',
    currency: 'GBP',
    paymentStatus: 'pending',
    orderStatus: 'pending',
    totalMinor: 14814,
    lineCount: 1,
    unitCount: 2,
    createdAt: '2026-12-10T09:15:00.000Z',
    expiresAt: '2026-12-10T09:25:00.000Z',
    availableActions: ['pay'],
    ...overrides,
  });
  const list = (items: unknown[], nextCursor: string | null = null) => ({
    body: { items, nextCursor, serverNow: '2026-12-10T12:00:00.000Z' },
  });

  const everyStatus = [
    row(100005, { paymentStatus: 'paid', orderStatus: 'confirmed' }),
    row(100004, { paymentStatus: 'expired', orderStatus: 'cancelled', availableActions: [] }),
    row(100003, { paymentStatus: 'refund_pending', orderStatus: 'confirmed' }),
    row(100002, { paymentStatus: 'refunded', orderStatus: 'refunded', availableActions: [] }),
    row(100001, { customerId: 'cus_brian', customerName: 'Brian Doyle', currency: 'EUR' }),
  ];

  it('has no violations with orders, every status, and a Load more button', async () => {
    mockApi({ 'GET /api/orders': () => list(everyStatus, '100001') });
    renderApp('/orders', { customer: alice });
    await screen.findByRole('table');
    await screen.findByRole('button', { name: 'Load more' });
    await expectAccessible();
  });

  it('has no violations with every customer shown and a filter chosen', async () => {
    mockApi({ 'GET /api/orders': () => list(everyStatus) });
    const { user } = renderApp('/orders', { customer: alice });
    await screen.findByRole('table');
    await user.click(screen.getByRole('checkbox', { name: 'Show only my orders' }));
    await user.selectOptions(screen.getByLabelText('Payment status'), 'paid');
    await screen.findByRole('columnheader', { name: 'Customer' });
    await expectAccessible();
  });

  it('has no violations for nobody identified (no toggle)', async () => {
    mockApi({ 'GET /api/orders': () => list(everyStatus) });
    renderApp('/orders');
    await screen.findByRole('table');
    await expectAccessible();
  });

  it('has no violations when it is empty', async () => {
    mockApi({ 'GET /api/orders': () => list([]) });
    renderApp('/orders', { customer: alice });
    await screen.findByText(/You have no orders yet/);
    await expectAccessible();
  });

  it('has no violations while loading', async () => {
    mockApi({ 'GET /api/orders': () => new Promise<never>(() => {}) });
    renderApp('/orders', { customer: alice });
    await screen.findByText('Loading orders…');
    await expectAccessible();
  });

  it('has no violations when the list failed', async () => {
    mockApi({ 'GET /api/orders': () => problem('service_unavailable', 503) });
    renderApp('/orders', { customer: alice });
    await screen.findByRole('alert');
    await expectAccessible();
  });
});

describe('the Order screen', () => {
  async function open(order = makeOrder(), customer = alice) {
    const api = mockApi({ [orderUrl]: () => ({ body: order }) });
    const view = renderApp(orderRoute, { customer });
    await screen.findByRole('heading', { level: 1, name: `Order ${order.orderRef}` });
    return { api, ...view };
  }

  it('has no violations while the order is waiting for payment', async () => {
    await open(makeOrder());
    await screen.findByRole('button', { name: /Pay now/ });
    await expectAccessible();
  });

  it('has no violations with the simulated bank open on an attempt', async () => {
    await open(makeOrder({ attempts: [attempt()] }));
    await screen.findByRole('button', { name: /Approve/ });
    await expectAccessible();
  });

  it('has no violations for a paid order with a coupon and its refund on offer', async () => {
    await open(
      paidOrder({
        coupon: { code: 'SAVE10', discountBps: 1000, category: null },
        subtotalNetMinor: 13717,
        discountMinor: 1372,
        netTotalMinor: 12345,
      }),
    );
    await screen.findByRole('button', { name: 'Request refund' });
    await expectAccessible();
  });

  it('has no violations with the refund confirmation open, and the dialog has a name', async () => {
    const { user } = await open(paidOrder());
    await user.click(screen.getByRole('button', { name: 'Request refund' }));
    const dialog = await screen.findByRole('dialog', { name: 'Request a full refund?' });
    expect(within(dialog).getByRole('button', { name: /Cancel|Keep/ })).toBeTruthy();
    await expectAccessible();
  });

  it('has no violations while a refund is in progress', async () => {
    await open(
      paidOrder({
        paymentStatus: 'refund_pending',
        availableActions: [],
        refunds: [refund()],
        events: [...paidOrder().events, event('refund_requested', 'customer', {}, 9000)],
      }),
    );
    await screen.findByText('In progress');
    await expectAccessible();
  });

  it('has no violations for an expired order whose late payment was refunded, and a dead email', async () => {
    await open(
      makeOrder({
        paymentStatus: 'expired',
        orderStatus: 'cancelled',
        availableActions: [],
        attempts: [attempt({ status: 'succeeded_unapplied' })],
        refunds: [refund({ kind: 'unapplied_payment', status: 'requested', unresolvedAt: null })],
        notifications: [
          notification({ status: 'dead', attempts: 3, lastError: 'EENVELOPE (550)' }),
        ],
        events: [
          event('order_created', 'customer', {}, 0),
          event('order_expired', 'system', {}, 600_000),
          event(
            'payment_not_applied',
            'provider',
            { reason: 'expired', refundId: REFUND_ID, attemptId: ATTEMPT_ID },
            601_000,
          ),
        ],
        flags: {
          hasUnresolvedRefund: true,
          hasUnappliedPayment: true,
          hasIgnoredPaymentEvent: true,
        },
      }),
    );
    await screen.findByText(/needs attention/);
    await expectAccessible();
  });

  it('has no violations for a euro order of an Irish customer', async () => {
    await open(
      makeOrder({ currency: 'EUR', deliveryCountry: 'IE', customerId: 'cus_brian' }),
      brian,
    );
    await expectAccessible();
  });

  it('has no violations when the order does not exist', async () => {
    mockApi({ [orderUrl]: () => problem('order_not_found', 404) });
    renderApp(orderRoute, { customer: alice });
    await screen.findByRole('heading', { level: 1, name: 'Order not found' });
    await expectAccessible();
  });

  it('has no violations when the order could not be read', async () => {
    mockApi({ [orderUrl]: () => problem('internal_error', 500) });
    renderApp(orderRoute, { customer: alice });
    await screen.findByRole('alert');
    await expectAccessible();
  });
});

describe('the Shop screen', () => {
  const product = (id: string, name: string, over: Record<string, unknown> = {}) =>
    ProductDto.parse({
      id,
      name,
      shortDescription: `About ${name}`,
      category: 'furniture',
      unitNetMinor: 45000,
      currency: 'GBP',
      availability: 'in_stock',
      maxQuantity: 5,
      ...over,
    });
  const PRODUCTS = [
    product('prod_sofa', 'Oak Sofa'),
    product('prod_cable', 'USB Cable', {
      category: 'electronics',
      unitNetMinor: 1500,
      availability: 'backorder',
      maxQuantity: 99,
    }),
    product('prod_lamp', 'Desk Lamp', { availability: 'sold_out', maxQuantity: 0 }),
  ];
  const quote = (over: Record<string, unknown> = {}) =>
    QuoteResponse.parse({
      subtotalNetMinor: 45000,
      discountMinor: 0,
      netTotalMinor: 45000,
      vatRateBps: 2000,
      vatMinor: 9000,
      totalMinor: 54000,
      currency: 'GBP',
      deliveryCountry: 'GB',
      lines: [
        {
          productId: 'prod_sofa',
          name: 'Oak Sofa',
          category: 'furniture',
          quantity: 1,
          unitNetMinor: 45000,
          lineNetMinor: 45000,
          lineDiscountMinor: 0,
          lineNetAfterDiscountMinor: 45000,
        },
      ],
      coupon: null,
      warnings: [],
      ...over,
    });

  type Handlers = Parameters<typeof mockApi>[0];
  const shop = (overrides: Handlers = {}) =>
    mockApi({
      'GET /api/products': () => ({ body: PRODUCTS }),
      'POST /api/orders/quote': () => ({ body: quote() }),
      ...overrides,
    });

  /** The Shop for Alice with one sofa in the cart and its quote on screen. */
  async function withPricedCart(overrides: Handlers = {}) {
    shop(overrides);
    const view = renderApp('/', { customer: alice });
    await view.user.click(
      await screen.findByRole('button', { name: 'Increase quantity of Oak Sofa' }),
    );
    await within(screen.getByRole('region', { name: 'Your cart' })).findByText('£540.00');
    return view;
  }

  it('has no violations for a visitor nobody has identified', async () => {
    renderApp('/');
    await screen.findByRole('heading', { name: 'Who is ordering?' });
    await expectAccessible();
  });

  it('has no violations when the address is not valid, and when it is unknown', async () => {
    mockApi({ 'POST /api/customers/lookup': () => problem('customer_not_found') });
    const { user } = renderApp('/');
    await user.type(screen.getByLabelText('Email address'), 'not-an-address');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText(/enter a valid email address/i);
    await expectAccessible();

    await user.clear(screen.getByLabelText('Email address'));
    await user.type(screen.getByLabelText('Email address'), 'nobody@example.com');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText(/could not find a customer with that email/i);
    await expectAccessible();
  });

  it('has no violations with the catalogue and an empty cart', async () => {
    shop();
    renderApp('/', { customer: alice });
    await screen.findByRole('heading', { name: 'Oak Sofa' });
    await expectAccessible();
  });

  it('has no violations with a priced cart', async () => {
    await withPricedCart();
    await expectAccessible();
  });

  it('has no violations with a coupon applied, and with a coupon refused', async () => {
    const applied = quote({
      discountMinor: 4500,
      coupon: { applied: true, code: 'SAVE10', discountBps: 1000, category: 'furniture' },
    });
    const refused = quote({ coupon: { applied: false, code: 'NOPE', reason: 'expired' } });
    let answer = applied;
    const { user } = await withPricedCart({ 'POST /api/orders/quote': () => ({ body: answer }) });

    await user.type(screen.getByLabelText('Coupon code'), 'save10');
    await screen.findByText('Coupon SAVE10 applied to furniture only.');
    await expectAccessible();

    answer = refused;
    await user.clear(screen.getByLabelText('Coupon code'));
    await user.type(screen.getByLabelText('Coupon code'), 'nope');
    await screen.findByText(/has expired/i);
    await expectAccessible();
  });

  it('has no violations when the quote warns about stock', async () => {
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
    const { user } = renderApp('/', { customer: alice });
    await user.click(await screen.findByRole('button', { name: 'Increase quantity of Oak Sofa' }));
    await screen.findByText(/only 2 available, you asked for 3/i);
    await expectAccessible();
  });

  it('has no violations when the server changed the price, and when it failed', async () => {
    let answer: 'changed' | 'failed' = 'changed';
    const { user } = await withPricedCart({
      'POST /api/orders': () =>
        answer === 'changed'
          ? problem('price_changed', 409, { quote: quote({ totalMinor: 88888 }) })
          : problem('internal_error', 500),
    });
    await user.click(screen.getByRole('button', { name: /place order/i }));
    await screen.findByText(/the price changed since you last looked/i);
    await expectAccessible();

    answer = 'failed';
    await user.click(screen.getByRole('button', { name: /place order/i }));
    await screen.findByText(/something went wrong on our side/i);
    await expectAccessible();
  });

  it('has no violations when the catalogue is empty, and when it could not be loaded', async () => {
    shop({ 'GET /api/products': () => ({ body: [] }) });
    renderApp('/', { customer: alice });
    await screen.findByText(/no products are available/i);
    await expectAccessible();
  });

  it('has no violations when the catalogue failed', async () => {
    shop({ 'GET /api/products': () => problem('internal_error') });
    renderApp('/', { customer: alice });
    await screen.findByRole('alert');
    await expectAccessible();
  });
});

describe('colour contrast of the stylesheet (what axe cannot compute here)', () => {
  const tokens = new Map<string, string>();
  for (const match of baseCss.matchAll(/(--color-[a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    tokens.set(match[1] as string, (match[2] as string).toLowerCase());
  }

  function luminance(hex: string): number {
    const channel = (offset: number) => {
      const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  }

  function ratio(foreground: string, background: string): number {
    const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return ((light as number) + 0.05) / ((dark as number) + 0.05);
  }

  const color = (name: string): string => {
    const value = tokens.get(`--color-${name}`);
    if (value === undefined) throw new Error(`base.css has no --color-${name}`);
    return value;
  };

  // Each pair is a text colour on the background it is drawn on in `base.css` and the screens'
  // files: the page and card backgrounds, the buttons (rest and hover), the badges and banners, the
  // disabled button, the field error, links, and the danger button with its fixed hover colour.
  const pairs: [string, string, string][] = [
    ['text', 'bg', 'body text on the page'],
    ['text', 'surface', 'body text on a card'],
    ['text', 'neutral-bg', 'the app name on its chip'],
    ['muted', 'bg', 'hints on the page'],
    ['muted', 'surface', 'hints on a card'],
    ['muted', 'neutral-bg', 'a disabled button'],
    ['link', 'bg', 'a link on the page'],
    ['link', 'surface', 'a link on a card'],
    ['primary', 'surface', 'a secondary button'],
    ['primary', 'info-bg', 'a secondary button on hover'],
    ['on-primary', 'primary', 'a primary button'],
    ['on-primary', 'primary-hover', 'a primary button on hover'],
    ['on-primary', 'danger-text', 'a danger button'],
    ['danger-text', 'surface', 'a field error'],
    ['danger-text', 'bg', 'a field error on the page'],
  ];

  it.each(pairs)('%s on %s is at least 4.5:1 (%s)', (foreground, background) => {
    expect(ratio(color(foreground), color(background))).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the danger button hover colour at 4.5:1 with white text', () => {
    const hover =
      /\.button-danger:hover:not\(:disabled\)\s*\{[^}]*background:\s*(#[0-9a-fA-F]{6})/.exec(
        baseCss,
      )?.[1];
    expect(hover).toBeDefined();
    expect(ratio(color('on-primary'), (hover as string).toLowerCase())).toBeGreaterThanOrEqual(4.5);
  });

  it('checks every status colour against its own background, and every badge has one', () => {
    const names = [...tokens.keys()]
      .filter((name) => name.endsWith('-bg') && name !== '--color-bg')
      .map((name) => name.slice('--color-'.length, -'-bg'.length))
      .filter((name) => tokens.has(`--color-${name}-text`));
    expect(names.sort()).toEqual(['danger', 'info', 'neutral', 'success', 'warning']);
    for (const name of names) {
      expect(ratio(color(`${name}-text`), color(`${name}-bg`))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('reads the colours it checks (a stylesheet that lost its tokens would pass an empty loop)', () => {
    expect(tokens.size).toBeGreaterThanOrEqual(20);
    expect(ratio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(ratio('#777777', '#ffffff')).toBeLessThan(4.5);
  });
});
