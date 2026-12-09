import { ERROR_CATALOGUE, QuoteRequest } from '@orders/shared';
import { describe, expect, it } from 'vitest';
import { normaliseLines } from './lines.ts';
import type { RawLine } from './lines.ts';

// U11 (design section 13): line normalisation, and the request limits Zod enforces before any
// business rule runs. Design section 7 gives the order: Zod checks each line and the raw array,
// duplicates merge by summing, then a merged quantity above 99 or more than 20 distinct products
// fails naming the line. The error precedence across the services is tested with the services (5.5).

const line = (productId: string, quantity: number): RawLine => ({ productId, quantity });

/** `prod_01` to `prod_NN`: zero-padded so that code-unit order is numeric order. */
const products = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `prod_${String(i + 1).padStart(2, '0')}`);

function normalised(raw: readonly RawLine[]) {
  const result = normaliseLines(raw);
  if (!result.ok) throw new Error(`expected ok, got a failure at index ${String(result.index)}`);
  return result.lines;
}

function rejected(raw: readonly RawLine[]) {
  const result = normaliseLines(raw);
  if (result.ok) throw new Error('expected a failure, got ok');
  return result;
}

describe('normaliseLines: merging and order', () => {
  it('merges two lines of one product to their sum', () => {
    expect(normalised([line('prod_a', 2), line('prod_a', 3)])).toEqual([line('prod_a', 5)]);
  });

  it('merges lines that are not next to each other and keeps the other products', () => {
    expect(normalised([line('prod_a', 1), line('prod_b', 4), line('prod_a', 2)])).toEqual([
      line('prod_a', 3),
      line('prod_b', 4),
    ]);
  });

  it('sorts by product id whatever the input order', () => {
    const lines = [line('prod_c', 1), line('prod_a', 2), line('prod_b', 3)];
    const expected = [line('prod_a', 2), line('prod_b', 3), line('prod_c', 1)];
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    for (const order of orders) {
      expect(normalised(order.map((i) => lines[i] as (typeof lines)[number]))).toEqual(expected);
    }
  });

  it('sorts by code unit, not by locale or by number, so every caller locks rows in one order', () => {
    // Upper case sorts before lower case, and "prod_10" before "prod_9".
    expect(
      normalised([line('prod_9', 1), line('prod_a', 1), line('prod_10', 1), line('prod_B', 1)]).map(
        (l) => l.productId,
      ),
    ).toEqual(['prod_10', 'prod_9', 'prod_B', 'prod_a']);
  });

  it('returns an empty list for an empty array (the schema forbids it, this function does not)', () => {
    expect(normalised([])).toEqual([]);
  });

  it('does not change its input', () => {
    const raw = Object.freeze([
      Object.freeze(line('prod_b', 1)),
      Object.freeze(line('prod_a', 2)),
      Object.freeze(line('prod_b', 3)),
    ]);
    expect(normalised(raw)).toEqual([line('prod_a', 2), line('prod_b', 4)]);
    expect(raw).toEqual([line('prod_b', 1), line('prod_a', 2), line('prod_b', 3)]);
  });
});

describe('normaliseLines: the quantity limit of 99 per product', () => {
  it('accepts exactly 99, in one line or merged from several', () => {
    expect(normalised([line('prod_a', 99)])).toEqual([line('prod_a', 99)]);
    expect(normalised([line('prod_a', 50), line('prod_a', 49)])).toEqual([line('prod_a', 99)]);
  });

  it('rejects 100, naming the line that reached it', () => {
    const failure = rejected([line('prod_a', 100)]);
    expect(failure).toMatchObject({ ok: false, index: 0, productId: 'prod_a' });
    expect(failure.message).toMatch(/99/);
  });

  it('rejects [60, 40] of one product at index 1', () => {
    expect(rejected([line('prod_a', 60), line('prod_a', 40)])).toMatchObject({
      index: 1,
      productId: 'prod_a',
    });
  });

  it('names the line that pushed the sum over, not the first line of that product', () => {
    expect(
      rejected([
        line('prod_b', 1),
        line('prod_a', 50),
        line('prod_b', 2),
        line('prod_a', 49),
        line('prod_a', 1),
      ]),
    ).toMatchObject({ index: 4, productId: 'prod_a' });
  });

  it('counts each product on its own', () => {
    expect(normalised([line('prod_a', 99), line('prod_b', 99)])).toEqual([
      line('prod_a', 99),
      line('prod_b', 99),
    ]);
  });
});

describe('normaliseLines: the limit of 20 distinct products', () => {
  it('accepts 20 distinct products, even at 99 each', () => {
    const raw = products(20).map((id) => line(id, 99));
    expect(normalised(raw)).toHaveLength(20);
  });

  it('rejects the 21st distinct product, naming the line that introduced it', () => {
    const raw = products(21).map((id) => line(id, 1));
    const failure = rejected(raw);
    expect(failure).toMatchObject({ ok: false, index: 20, productId: 'prod_21' });
    expect(failure.message).toMatch(/20/);
  });

  it('names the first line that introduces the 21st product, after repeats of known ones', () => {
    const raw = [...products(20).map((id) => line(id, 1)), line('prod_01', 1), line('prod_21', 1)];
    expect(rejected(raw)).toMatchObject({ index: 21, productId: 'prod_21' });
  });

  it('accepts the same product repeated 21 times, as one product', () => {
    const raw = Array.from({ length: 21 }, () => line('prod_a', 1));
    expect(normalised(raw)).toEqual([line('prod_a', 21)]);
  });

  it('accepts 50 raw lines that merge to a handful of products (the schema allows up to 50)', () => {
    const raw = Array.from({ length: 50 }, (_, i) => line(`prod_${String(i % 5)}`, 1));
    expect(normalised(raw)).toEqual([0, 1, 2, 3, 4].map((n) => line(`prod_${String(n)}`, 10)));
  });
});

describe('normaliseLines: the first broken rule wins', () => {
  it('reports the earlier line when an overflow comes before the 21st product', () => {
    const raw = [line('prod_a', 99), line('prod_a', 1), ...products(21).map((id) => line(id, 1))];
    expect(rejected(raw)).toMatchObject({ index: 1, productId: 'prod_a' });
  });

  it('reports the earlier line when the 21st product comes before an overflow', () => {
    const raw = [...products(21).map((id) => line(id, 99)), line('prod_01', 1)];
    expect(rejected(raw)).toMatchObject({ index: 20, productId: 'prod_21' });
  });
});

// ---- U11 through the schema -----------------------------------------------------------------

const validBody = () => ({
  email: 'customer@example.com',
  lines: [{ productId: 'prod_a', quantity: 1 }],
});

/** An address of exactly `length` characters: a 64-character local part and labels of at most 63. */
function emailOfLength(length: number): string {
  const labelLength = length - (64 + 1 + 63 + 1 + 63 + 1 + '.com'.length);
  if (labelLength < 1 || labelLength > 63) throw new RangeError(`cannot build ${String(length)}`);
  return `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(labelLength)}.com`;
}

function issuePaths(body: unknown): string[] {
  const parsed = QuoteRequest.safeParse(body);
  if (parsed.success) throw new Error('expected the request to be rejected');
  return parsed.error.issues.map((issue) => issue.path.join('.')).sort();
}

describe('QuoteRequest: limits checked before any business rule', () => {
  it('accepts a minimal valid request', () => {
    expect(QuoteRequest.safeParse(validBody()).success).toBe(true);
  });

  it.each([
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['the string "3"', '3'],
    ['100', 100],
    ['null', null],
  ])('rejects a line quantity of %s', (_label, quantity) => {
    const body = { ...validBody(), lines: [{ productId: 'prod_a', quantity }] };
    expect(issuePaths(body)).toEqual(['lines.0.quantity']);
  });

  it('accepts a line quantity of 1 and of 99', () => {
    for (const quantity of [1, 99]) {
      const body = { ...validBody(), lines: [{ productId: 'prod_a', quantity }] };
      expect(QuoteRequest.safeParse(body).success).toBe(true);
    }
  });

  it('rejects an empty product id', () => {
    const body = { ...validBody(), lines: [{ productId: '', quantity: 1 }] };
    expect(issuePaths(body)).toEqual(['lines.0.productId']);
  });

  it('accepts 50 raw lines and rejects 51', () => {
    const lines = (count: number) =>
      Array.from({ length: count }, () => ({ productId: 'prod_a', quantity: 1 }));
    expect(QuoteRequest.safeParse({ ...validBody(), lines: lines(50) }).success).toBe(true);
    expect(issuePaths({ ...validBody(), lines: lines(51) })).toEqual(['lines']);
  });

  it('rejects an empty lines array', () => {
    expect(issuePaths({ ...validBody(), lines: [] })).toEqual(['lines']);
  });

  it('accepts a 64-character coupon code and rejects 65', () => {
    expect(QuoteRequest.safeParse({ ...validBody(), couponCode: 'X'.repeat(64) }).success).toBe(
      true,
    );
    expect(issuePaths({ ...validBody(), couponCode: 'X'.repeat(65) })).toEqual(['couponCode']);
  });

  it('accepts a blank coupon code (the service later treats it as none)', () => {
    const parsed = QuoteRequest.safeParse({ ...validBody(), couponCode: '   ' });
    expect(parsed.success).toBe(true);
    expect(QuoteRequest.safeParse({ ...validBody(), couponCode: '' }).success).toBe(true);
  });

  it('accepts a 254-character email and rejects 255', () => {
    expect(QuoteRequest.safeParse({ ...validBody(), email: emailOfLength(254) }).success).toBe(
      true,
    );
    expect(issuePaths({ ...validBody(), email: emailOfLength(255) })).toEqual(['email']);
  });

  it('measures the email after trimming, so padding does not count against the limit', () => {
    const padded = `  ${emailOfLength(254)}  `;
    expect(QuoteRequest.safeParse({ ...validBody(), email: padded }).success).toBe(true);
  });

  it('rejects a misspelt or unknown member instead of ignoring it', () => {
    expect(issuePaths({ ...validBody(), coupon: 'SAVE10' })).toEqual(['']);
  });

  it('answers 400 validation_error: that is the catalogue status of a request Zod rejects', () => {
    expect(ERROR_CATALOGUE.validation_error.status).toBe(400);
  });
});

describe('QuoteRequest: a request wrong in two ways reports shape errors only', () => {
  const tooManyLines = Array.from({ length: 51 }, () => ({ productId: 'prod_a', quantity: 1 }));

  it.each([
    [
      'quantity 0 and a 65-character coupon',
      { ...validBody(), lines: [{ productId: 'prod_a', quantity: 0 }], couponCode: 'X'.repeat(65) },
      ['couponCode', 'lines.0.quantity'],
    ],
    [
      'a malformed email and 51 lines',
      { ...validBody(), email: 'not-an-email', lines: tooManyLines },
      ['email', 'lines'],
    ],
    [
      'an empty lines array and a 255-character email',
      { ...validBody(), email: emailOfLength(255), lines: [] },
      ['email', 'lines'],
    ],
    [
      'a quantity of "3" and an empty product id on the same line',
      { ...validBody(), lines: [{ productId: '', quantity: '3' }] },
      ['lines.0.productId', 'lines.0.quantity'],
    ],
    [
      'a quantity of 1.5 on one line and 0 on another',
      {
        ...validBody(),
        lines: [
          { productId: 'prod_a', quantity: 1.5 },
          { productId: 'prod_b', quantity: 0 },
        ],
      },
      ['lines.0.quantity', 'lines.1.quantity'],
    ],
  ])('%s', (_label, body, expected) => {
    expect(issuePaths(body)).toEqual(expected);
  });

  it('does not look at business rules: an unknown customer, product and coupon add no issue', () => {
    // These are all well-formed values; whether they exist is for the services, which run after
    // Zod and report in the order of design section 7.
    const body = {
      email: 'nobody@example.com',
      lines: [{ productId: 'prod_does_not_exist', quantity: 0 }],
      couponCode: 'NO-SUCH-CODE',
    };
    expect(issuePaths(body)).toEqual(['lines.0.quantity']);
  });
});
