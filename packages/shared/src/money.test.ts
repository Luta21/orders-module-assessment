import { describe, expect, it } from 'vitest';
import { bpsFromPercentage, formatMoney, VAT_BPS } from './money.ts';

// U6 of design section 13: percentages to basis points, the VAT map and money formatting.

describe('VAT_BPS', () => {
  it('holds the standard rate of each delivery country in basis points', () => {
    expect(VAT_BPS).toEqual({ GB: 2000, IE: 2300 });
  });
});

describe('bpsFromPercentage', () => {
  it.each([
    [10, 1000],
    ['12.5', 1250],
    ['0.01', 1],
    ['99.99', 9999],
    [1.1, 110],
  ] as const)('converts %j to %i basis points', (input, expected) => {
    expect(bpsFromPercentage(input)).toBe(expected);
  });

  // Each of these is wrong when computed as `value * 100` in floating point.
  it.each([
    [0.07, 7],
    [0.29, 29],
    [4.35, 435],
    ['4.35', 435],
    [8.2, 820],
  ] as const)('does not leak float error for %j', (input, expected) => {
    expect(bpsFromPercentage(input)).toBe(expected);
  });

  it.each([
    0,
    '0.00',
    100,
    '100',
    -5,
    '10.001',
    0.001,
    Number.NaN,
    'abc',
    1e-7,
    '',
    ' 10',
    '1e1',
    Number.POSITIVE_INFINITY,
  ] as const)('rejects %j with a RangeError that names the input', (input) => {
    expect(() => bpsFromPercentage(input)).toThrow(RangeError);
    expect(() => bpsFromPercentage(input)).toThrow(String(input));
  });
});

describe('formatMoney', () => {
  it.each([
    [1234, 'GBP', '£12.34'],
    [1234, 'EUR', '€12.34'],
    [0, 'GBP', '£0.00'],
    [5, 'GBP', '£0.05'],
    [100000, 'GBP', '£1,000.00'],
    [1217700000, 'EUR', '€12,177,000.00'],
  ] as const)('formats %i %s as %s', (minor, currency, expected) => {
    expect(formatMoney(minor, currency)).toBe(expected);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1] as const)(
    'rejects %j with a RangeError',
    (minor) => {
      expect(() => formatMoney(minor, 'GBP')).toThrow(RangeError);
    },
  );
});
