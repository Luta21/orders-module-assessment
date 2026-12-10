import { formatMoney, type Currency } from '@orders/shared';

/**
 * An amount for display. `formatMoney` formats integer minor units with a fixed locale per
 * currency (`en-GB` for GBP, `en-IE` for EUR); nothing here adds, subtracts or multiplies.
 */
export function Money({ minor, currency }: { minor: number; currency: Currency }) {
  return <span className="money">{formatMoney(minor, currency)}</span>;
}
