import { OrderDetailDto } from '@orders/shared';
import { describe, expect, it } from 'vitest';
import { renderConfirmation } from './renderer.ts';

// U9 (design section 13): the confirmation email is rendered from the order's snapshot, with every
// line, the totals and the VAT, in both a plain-text part and an HTML part. Names reach the HTML
// escaped and the text verbatim, and the subject never holds anything but the order number.
//
// The fixture is built by hand and parsed with the shared schema, so a change to the DTO breaks
// this file before it can leave the renderer reading a field that no longer exists. Money is
// hand-typed: three lines of 25,000, 4,990 and 89,900 minor units (subtotal 119,890), a 10%
// coupon (11,989), VAT at 20% on 107,901 (21,580) and a total of 129,481.

const ID = {
  order: '11111111-1111-4111-8111-111111111111',
  lineA: '22222222-2222-4222-8222-222222222221',
  lineB: '22222222-2222-4222-8222-222222222222',
  lineC: '22222222-2222-4222-8222-222222222223',
  attempt: '33333333-3333-4333-8333-333333333333',
  refund: '44444444-4444-4444-8444-444444444444',
  notification: '55555555-5555-4555-8555-555555555555',
};

const T0 = '2026-12-09T12:00:00.000Z';
const T1 = '2026-12-09T12:10:00.000Z';

const ADDRESS = 'alice@example.com';

function line(id: string, productId: string, name: string, quantity: number, unitNetMinor: number) {
  const lineNetMinor = quantity * unitNetMinor;
  const lineDiscountMinor = Math.round(lineNetMinor / 10);
  return {
    id,
    productId,
    name,
    category: 'furniture' as const,
    quantity,
    unitNetMinor,
    lineNetMinor,
    lineDiscountMinor,
    lineNetAfterDiscountMinor: lineNetMinor - lineDiscountMinor,
  };
}

const baseInput = {
  id: ID.order,
  orderNumber: 100001,
  orderRef: 'ORD-100001',
  customerId: 'cus_alice',
  customerName: 'Alice Example',
  customerEmail: ADDRESS,
  deliveryCountry: 'GB',
  currency: 'GBP',
  paymentStatus: 'paid',
  orderStatus: 'confirmed',
  subtotalNetMinor: 119890,
  discountMinor: 11989,
  netTotalMinor: 107901,
  vatRateBps: 2000,
  vatMinor: 21580,
  totalMinor: 129481,
  coupon: { code: 'SAVE10', discountBps: 1000, category: null },
  lines: [
    line(ID.lineA, 'prod_armchair', 'Armchair', 2, 12500),
    line(ID.lineB, 'prod_lamp', 'Desk lamp', 1, 4990),
    line(ID.lineC, 'prod_laptop', 'Laptop', 1, 89900),
  ],
  createdAt: T0,
  expiresAt: T1,
  paidAt: T0,
  expiredAt: null,
  refundedAt: null,
  serverNow: T0,
  availableActions: ['refund'],
  attempts: [
    {
      id: ID.attempt,
      status: 'succeeded',
      amountMinor: 129481,
      currency: 'GBP',
      providerReference: 'sim_pay_0123',
      failureReason: null,
      createdAt: T0,
      completedAt: T0,
    },
  ],
  refunds: [],
  notifications: [
    {
      id: ID.notification,
      kind: 'order_confirmation',
      status: 'queued',
      toEmail: ADDRESS,
      attempts: 0,
      lastError: null,
      sentAt: null,
      createdAt: T0,
    },
  ],
  events: [],
  flags: { hasUnresolvedRefund: false, hasUnappliedPayment: false, hasIgnoredPaymentEvent: false },
} as const;

type Overrides = Partial<Record<keyof typeof baseInput, unknown>>;

/** A parsed order: the schema rejects a fixture that has drifted from the DTO. */
function order(overrides: Overrides = {}): OrderDetailDto {
  return OrderDetailDto.parse({ ...baseInput, ...overrides });
}

const withLines = (lines: ReturnType<typeof line>[]): OrderDetailDto => order({ lines });

/** A plain order for Ireland: 23% VAT, euros, no coupon. */
const irishOrder = (): OrderDetailDto =>
  order({
    deliveryCountry: 'IE',
    currency: 'EUR',
    coupon: null,
    lines: [line(ID.lineA, 'prod_desk', 'Desk', 1, 10000)],
    subtotalNetMinor: 10000,
    discountMinor: 0,
    netTotalMinor: 10000,
    vatRateBps: 2300,
    vatMinor: 2300,
    totalMinor: 12300,
  });

// ---- reading the two parts back -----------------------------------------------------------------

/** The text part, line by line. */
const textLines = (text: string): string[] => text.split(/\r?\n/);

/** The text of each cell of each table row of the HTML part, with entities left as written. */
function htmlRows(html: string): string[][] {
  return html
    .split('</tr>')
    .map((row) =>
      [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((cell) => cell[1] ?? ''),
    )
    .filter((cells) => cells.length > 0);
}

describe('renderConfirmation: the subject and the shape of the parts', () => {
  it('has the subject "Order ORD-<number> confirmed" and nothing else', () => {
    expect(renderConfirmation(order()).subject).toBe('Order ORD-100001 confirmed');
  });

  it('builds the subject and the heading from the order number, never from the reference text', () => {
    const rendered = renderConfirmation({
      ...order({ orderNumber: 100042 }),
      orderRef: 'ORD-9\r\nBcc: x@example.com',
    });
    expect(rendered.subject).toBe('Order ORD-100042 confirmed');
    expect(rendered.text).not.toContain('Bcc');
    expect(rendered.html).not.toContain('Bcc');
    expect(rendered.html).toContain('<title>Order ORD-100042 confirmed</title>');
  });

  it('is a complete HTML document with a language and a title', () => {
    const { html } = renderConfirmation(order());
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('<title>Order ORD-100001 confirmed</title>');
    expect(html.trimEnd().endsWith('</html>')).toBe(true);
  });

  it('always has a plain-text part, and it is not the markup', () => {
    const { text } = renderConfirmation(order());
    expect(text.trim().length).toBeGreaterThan(0);
    expect(text).not.toContain('<');
  });

  it('loads no external resource', () => {
    const { html } = renderConfirmation(order());
    expect(html).not.toMatch(/<(script|link|img|iframe)\b/i);
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/url\(/i);
  });
});

describe('renderConfirmation: the order number, every line and the totals (U9)', () => {
  it('carries the order number in both parts', () => {
    const { text, html } = renderConfirmation(order());
    expect(text).toContain('ORD-100001');
    expect(html).toContain('ORD-100001');
    // as the heading, not only in the title
    expect(html).toMatch(/<h1[^>]*>[^<]*ORD-100001[^<]*<\/h1>/);
  });

  it.each([
    ['Armchair', '2', '£250.00'],
    ['Desk lamp', '1', '£49.90'],
    ['Laptop', '1', '£899.00'],
  ])('lists %s with its quantity %s and its line total %s, in both parts', (name, qty, total) => {
    const { text, html } = renderConfirmation(order());
    expect(textLines(text)).toContain(`${qty} x ${name}: ${total}`);
    expect(htmlRows(html)).toContainEqual([name, qty, total]);
  });

  it('lists the lines in the order of the snapshot', () => {
    const { text, html } = renderConfirmation(order());
    const names = ['Armchair', 'Desk lamp', 'Laptop'];
    const inText = names.map((name) => text.indexOf(name));
    const inHtml = names.map((name) => html.indexOf(`>${name}<`));
    expect(inText).toEqual([...inText].sort((a, b) => a - b));
    expect(inHtml).toEqual([...inHtml].sort((a, b) => a - b));
    expect(inText.every((index) => index >= 0)).toBe(true);
    expect(inHtml.every((index) => index >= 0)).toBe(true);
  });

  it('shows the subtotal, the discount with its code, the VAT rate and amount, and the total', () => {
    const { text, html } = renderConfirmation(order());
    const lines = textLines(text);
    expect(lines).toContain('Subtotal: £1,198.90');
    expect(lines).toContain('Discount (SAVE10): -£119.89');
    expect(lines).toContain('VAT (20%): £215.80');
    expect(lines).toContain('Total: £1,294.81');

    expect(htmlRows(html)).toContainEqual(['Subtotal', '£1,198.90']);
    expect(htmlRows(html)).toContainEqual(['Discount (SAVE10)', '-£119.89']);
    expect(htmlRows(html)).toContainEqual(['VAT (20%)', '£215.80']);
    expect(htmlRows(html)).toContainEqual(['Total', '£1,294.81']);
  });

  it('shows no discount line in either part when the order has no coupon', () => {
    const plain = order({
      coupon: null,
      discountMinor: 0,
      netTotalMinor: 119890,
      vatMinor: 23978,
      totalMinor: 143868,
    });
    const { text, html } = renderConfirmation(plain);
    expect(text.toLowerCase()).not.toContain('discount');
    expect(html.toLowerCase()).not.toContain('discount');
    // the other lines are still there
    expect(textLines(text)).toContain('Subtotal: £1,198.90');
    expect(textLines(text)).toContain('VAT (20%): £239.78');
    expect(textLines(text)).toContain('Total: £1,438.68');
    expect(htmlRows(html)).toContainEqual(['Total', '£1,438.68']);
  });

  it('shows a discount of a single minor unit', () => {
    const { text, html } = renderConfirmation(order({ discountMinor: 1 }));
    expect(textLines(text)).toContain('Discount (SAVE10): -£0.01');
    expect(htmlRows(html)).toContainEqual(['Discount (SAVE10)', '-£0.01']);
  });

  it('labels a discount without a code when the order has no coupon to name', () => {
    const { text, html } = renderConfirmation(order({ coupon: null }));
    expect(textLines(text)).toContain('Discount: -£119.89');
    expect(htmlRows(html)).toContainEqual(['Discount', '-£119.89']);
  });

  it('formats an Irish order in euros at 23%', () => {
    const { text, html } = renderConfirmation(irishOrder());
    expect(textLines(text)).toContain('VAT (23%): €23.00');
    expect(textLines(text)).toContain('Total: €123.00');
    expect(textLines(text)).toContain('1 x Desk: €100.00');
    expect(htmlRows(html)).toContainEqual(['VAT (23%)', '€23.00']);
    expect(htmlRows(html)).toContainEqual(['Total', '€123.00']);
    expect(text).not.toContain('£');
    expect(html).not.toContain('£');
  });

  it.each([
    [0, '0%'],
    [500, '5%'],
    [505, '5.05%'],
    [1950, '19.5%'],
    [1999, '19.99%'],
    [2000, '20%'],
    [2300, '23%'],
    [10000, '100%'],
  ])('writes a VAT rate of %i basis points as %s', (vatRateBps, written) => {
    const { text, html } = renderConfirmation(order({ vatRateBps }));
    expect(textLines(text)).toContain(`VAT (${written}): £215.80`);
    expect(htmlRows(html)).toContainEqual([`VAT (${written})`, '£215.80']);
  });
});

describe('renderConfirmation: hostile and awkward names', () => {
  const HOSTILE = `<img src=x onerror=alert(1)> & "Tom's"`;
  const ESCAPED = '&lt;img src=x onerror=alert(1)&gt; &amp; &quot;Tom&#39;s&quot;';

  it('escapes every markup character of a name in the HTML and keeps the text verbatim', () => {
    const { text, html } = renderConfirmation(
      withLines([line(ID.lineA, 'prod_x', HOSTILE, 1, 10000)]),
    );
    expect(html).not.toContain('<img');
    expect(html).not.toContain('onerror=alert(1)>');
    expect(htmlRows(html)).toContainEqual([ESCAPED, '1', '£100.00']);
    expect(text).toContain(`1 x ${HOSTILE}: £100.00`);
  });

  it.each([
    ['&', '&amp;'],
    ['<', '&lt;'],
    ['>', '&gt;'],
    ['"', '&quot;'],
    ["'", '&#39;'],
  ])('escapes %s as %s on its own', (character, entity) => {
    const name = `a${character}b`;
    const { html } = renderConfirmation(withLines([line(ID.lineA, 'prod_x', name, 1, 10000)]));
    expect(htmlRows(html)).toContainEqual([`a${entity}b`, '1', '£100.00']);
  });

  it('does not escape an ampersand twice', () => {
    const { html } = renderConfirmation(
      withLines([line(ID.lineA, 'prod_x', 'Tom & Jerry <3', 1, 10000)]),
    );
    expect(htmlRows(html)).toContainEqual(['Tom &amp; Jerry &lt;3', '1', '£100.00']);
    expect(html).not.toContain('&amp;amp;');
    expect(html).not.toContain('&amp;lt;');
  });

  it('escapes the coupon code in the HTML', () => {
    const { html, text } = renderConfirmation(
      order({ coupon: { code: `A&B<"'>`, discountBps: 1000, category: null } }),
    );
    expect(htmlRows(html)).toContainEqual(['Discount (A&amp;B&lt;&quot;&#39;&gt;)', '-£119.89']);
    expect(html).not.toContain(`A&B<`);
    expect(textLines(text)).toContain(`Discount (A&B<"'>): -£119.89`);
  });

  it('never lets a name reach the subject, and the subject has no line break', () => {
    const plain = renderConfirmation(order());
    const hostile = renderConfirmation(
      withLines([
        line(ID.lineA, 'prod_x', 'Chair\r\nBcc: x@example.com', 1, 10000),
        line(ID.lineB, 'prod_y', 'Subject: injected\nX-Header: 1', 2, 5000),
        line(ID.lineC, 'prod_z', HOSTILE, 1, 100),
      ]),
    );
    expect(hostile.subject).toBe(plain.subject);
    expect(hostile.subject).toBe('Order ORD-100001 confirmed');
    expect(hostile.subject).not.toMatch(/[\r\n]/);
    expect(hostile.subject).not.toContain('Bcc');
    expect(hostile.subject).not.toContain('injected');
  });

  it('keeps a very long name whole and still shows the totals after it', () => {
    const long = 'Long'.repeat(75); // 300 characters
    expect(long).toHaveLength(300);
    const { text, html } = renderConfirmation(
      withLines([
        line(ID.lineA, 'prod_x', long, 1, 10000),
        line(ID.lineB, 'prod_y', 'Lamp', 1, 500),
      ]),
    );
    expect(text).toContain(`1 x ${long}: £100.00`);
    expect(htmlRows(html)).toContainEqual([long, '1', '£100.00']);
    expect(textLines(text)).toContain('Total: £1,294.81');
    expect(htmlRows(html)).toContainEqual(['Total', '£1,294.81']);
    expect(text.indexOf('Total: ')).toBeGreaterThan(text.indexOf(long));
    expect(html.lastIndexOf('>Total<')).toBeGreaterThan(html.indexOf(long));
  });
});

describe('renderConfirmation: a function of the snapshot only', () => {
  it('returns equal strings when called twice and leaves its input alone', () => {
    const input = order();
    const before = structuredClone(input);
    const first = renderConfirmation(input);
    const second = renderConfirmation(input);
    expect(second).toEqual(first);
    expect(input).toEqual(before);
  });

  it('does not change when the order is refunded or the customer record has moved on', () => {
    const paid = renderConfirmation(order());
    const later = renderConfirmation(
      order({
        paymentStatus: 'refunded',
        orderStatus: 'refunded',
        refundedAt: T1,
        availableActions: [],
        refunds: [
          {
            id: ID.refund,
            kind: 'order',
            status: 'succeeded',
            amountMinor: 129481,
            currency: 'GBP',
            failureReason: null,
            attemptId: ID.attempt,
            unresolvedAt: null,
            createdAt: T1,
            completedAt: T1,
          },
        ],
        customerName: 'Somebody Else',
        customerEmail: 'someone.else@example.org',
        serverNow: T1,
      }),
    );
    expect(later).toEqual(paid);
  });

  it('writes no email address into the subject or either part', () => {
    const { subject, text, html } = renderConfirmation(order());
    for (const part of [subject, text, html]) {
      expect(part).not.toContain(ADDRESS);
      expect(part).not.toContain('@');
    }
  });
});
