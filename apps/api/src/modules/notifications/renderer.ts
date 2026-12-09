import { formatMoney } from '@orders/shared';
import type { OrderDetailDto } from '@orders/shared';

// The confirmation email (design section 8, "Confirmation email", step 2), rendered from the order
// snapshot and from nothing else: no clock, no database, no read of the payment status, so the same
// order gives the same email whatever has happened to it since (a refund, a changed customer
// record, a changed price). The address is not part of the email's content at all; it travels as
// the envelope recipient.

export type RenderedEmail = { subject: string; text: string; html: string };

const ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** The one place text becomes markup: every name, code and number in the HTML goes through it. */
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ESCAPES[character as keyof typeof ESCAPES]);
}

/**
 * A tagged template for markup: every interpolated value is escaped, so there is no call site that
 * can forget to, and a name, a code or a number cannot reach the HTML raw. The fixed text between
 * the values is the markup itself.
 */
function markup(strings: TemplateStringsArray, ...values: string[]): string {
  return strings.reduce((out, chunk, index) => out + escapeHtml(String(values[index - 1])) + chunk);
}

/** `2000` is `20%`, `1950` is `19.5%`, `505` is `5.05%`: whole numbers of basis points, no floats. */
function formatRate(basisPoints: number): string {
  const whole = Math.floor(basisPoints / 100);
  const fraction = basisPoints % 100;
  if (fraction === 0) return `${String(whole)}%`;
  return `${String(whole)}.${String(fraction).padStart(2, '0').replace(/0$/, '')}%`;
}

type ItemRow = { name: string; quantity: string; total: string };
type SummaryRow = { label: string; amount: string; strong: boolean };

const TD = 'padding:6px 0;border-bottom:1px solid #e5e5e5;';

function htmlItem(row: ItemRow): string {
  return (
    markup`<tr><td style="${TD}">${row.name}</td>` +
    markup`<td align="right" style="${TD}">${row.quantity}</td>` +
    markup`<td align="right" style="${TD}">${row.total}</td></tr>`
  );
}

function htmlSummary(row: SummaryRow): string {
  const weight = row.strong ? 'font-weight:bold;' : '';
  return (
    markup`<tr><td colspan="2" style="${TD}${weight}">${row.label}</td>` +
    markup`<td align="right" style="${TD}${weight}">${row.amount}</td></tr>`
  );
}

/**
 * Renders the confirmation. The subject is the order number and nothing else, built from the
 * integer order number and never from a name, so no customer-supplied text reaches a header. In the
 * HTML part every name is escaped; in the plain-text part (always sent) names are written as they
 * are, since text has no markup to break. Money is formatted by the shared `formatMoney` in the
 * order's currency, from the amounts snapshotted on the order.
 */
export function renderConfirmation(order: OrderDetailDto): RenderedEmail {
  const money = (minor: number): string => formatMoney(minor, order.currency);
  const reference = `ORD-${String(order.orderNumber)}`;
  const subject = `Order ${reference} confirmed`;

  const items: ItemRow[] = order.lines.map((line) => ({
    name: line.name,
    quantity: String(line.quantity),
    total: money(line.lineNetMinor),
  }));

  const summary: SummaryRow[] = [
    { label: 'Subtotal', amount: money(order.subtotalNetMinor), strong: false },
  ];
  if (order.discountMinor > 0) {
    summary.push({
      label: order.coupon === null ? 'Discount' : `Discount (${order.coupon.code})`,
      amount: `-${money(order.discountMinor)}`,
      strong: false,
    });
  }
  summary.push(
    {
      label: `VAT (${formatRate(order.vatRateBps)})`,
      amount: money(order.vatMinor),
      strong: false,
    },
    { label: 'Total', amount: money(order.totalMinor), strong: true },
  );

  const text =
    [
      subject,
      '',
      'Thank you for your order. Item prices are shown before VAT.',
      '',
      ...items.map((item) => `${item.quantity} x ${item.name}: ${item.total}`),
      '',
      ...summary.map((row) => `${row.label}: ${row.amount}`),
    ].join('\n') + '\n';

  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    markup`<title>${subject}</title>`,
    '</head>',
    '<body style="margin:0;padding:16px;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;">',
    '<div style="max-width:560px;margin:0 auto;padding:24px;background:#ffffff;">',
    markup`<h1 style="margin:0 0 8px;font-size:20px;">${subject}</h1>`,
    '<p style="margin:0 0 16px;">Thank you for your order. Item prices are shown before VAT.</p>',
    '<table style="width:100%;border-collapse:collapse;font-size:14px;">',
    '<thead><tr><th align="left" style="padding:6px 0;border-bottom:2px solid #1a1a1a;">Item</th>' +
      '<th align="right" style="padding:6px 0;border-bottom:2px solid #1a1a1a;">Qty</th>' +
      '<th align="right" style="padding:6px 0;border-bottom:2px solid #1a1a1a;">Total</th></tr></thead>',
    '<tbody>',
    ...items.map(htmlItem),
    ...summary.map(htmlSummary),
    '</tbody>',
    '</table>',
    '</div>',
    '</body>',
    '</html>',
  ].join('\n');

  return { subject, text, html };
}
