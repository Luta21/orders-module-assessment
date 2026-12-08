import type { Country, Currency } from './enums.ts';

// Money is integer minor units end to end. Nothing here multiplies or divides a fractional
// amount: percentages are read from their decimal text, and formatting splits an integer.

/** Standard VAT rate of each delivery country, in basis points (1 bp = 0.01%). */
export const VAT_BPS: Record<Country, number> = { GB: 2000, IE: 2300 };

// Whole part of one or two digits, optional fraction of one or two digits. Anything else (a sign,
// an exponent, a third decimal, surrounding space) is not a discount percentage.
const PERCENTAGE = /^(\d{1,2})(?:\.(\d{1,2}))?$/;

/**
 * Converts a percentage such as `12.5` or `'12.5'` to integer basis points (1250).
 *
 * The conversion reads the decimal text, never `value * 100`, because in floating point
 * `0.29 * 100` is 28.999999999999996. It accepts 0.01 to 99.99 with at most two decimals and
 * throws a `RangeError` naming the input for anything else, including 0 and 100 (a coupon that
 * takes nothing off, or everything off, is not a discount; design C23).
 */
export function bpsFromPercentage(value: string | number): number {
  const text = String(value);
  const match = PERCENTAGE.exec(text);
  if (!match) throw rejected(text);
  const bps = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  if (bps < 1 || bps > 9999) throw rejected(text);
  return bps;
}

function rejected(text: string): RangeError {
  return new RangeError(
    `invalid discount percentage "${text}": expected 0.01 to 99.99 with at most two decimals`,
  );
}

// One fixed locale per currency, so the same amount reads the same on every machine.
const FORMAT: Record<Currency, { symbol: string; wholeUnits: Intl.NumberFormat }> = {
  GBP: { symbol: '£', wholeUnits: new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 }) },
  EUR: { symbol: '€', wholeUnits: new Intl.NumberFormat('en-IE', { maximumFractionDigits: 0 }) },
};

/**
 * Formats an amount in minor units as text, for display only: `formatMoney(1234, 'GBP')` is
 * `£12.34`. Only whole units pass through `Intl.NumberFormat`; the two-digit cents come from the
 * integer remainder, so no fractional amount is ever computed. Throws a `RangeError` for a value
 * that is not a non-negative safe integer.
 */
export function formatMoney(minor: number, currency: Currency): string {
  if (!Number.isSafeInteger(minor) || minor < 0) {
    throw new RangeError(`invalid amount in minor units: ${String(minor)}`);
  }
  const { symbol, wholeUnits } = FORMAT[currency];
  const cents = String(minor % 100).padStart(2, '0');
  return `${symbol}${wholeUnits.format(Math.floor(minor / 100))}.${cents}`;
}
