import type { OrderStatus, PaymentStatus } from '@orders/shared';
import type { BadgeTone } from '../../components/index.ts';

// What the list calls each status. The words are the meaning; the tone only reinforces them.

export const PAYMENT_LABELS: Record<PaymentStatus, { label: string; tone: BadgeTone }> = {
  pending: { label: 'Pending', tone: 'warning' },
  paid: { label: 'Paid', tone: 'success' },
  expired: { label: 'Expired', tone: 'neutral' },
  refund_pending: { label: 'Refund pending', tone: 'warning' },
  refunded: { label: 'Refunded', tone: 'info' },
};

export const ORDER_LABELS: Record<OrderStatus, { label: string; tone: BadgeTone }> = {
  pending: { label: 'Pending', tone: 'warning' },
  confirmed: { label: 'Confirmed', tone: 'success' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  refunded: { label: 'Refunded', tone: 'info' },
};

// One formatter, fixed to UTC and a fixed locale, so a time reads the same on every machine; the
// text says UTC. The `<time>` element carries the exact instant for anything that needs it.
const WHEN = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'UTC',
});

export function formatWhen(iso: string): string {
  return `${WHEN.format(new Date(iso))} UTC`;
}

export function itemsText(unitCount: number): string {
  return unitCount === 1 ? '1 item' : `${String(unitCount)} items`;
}
