import type { OrderListItemDto, OrderListResponse } from '@orders/shared';
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { alice, mockApi, problem, renderApp, type MockRequest } from '../../test/render.tsx';

// 11.4: the Orders list. The fake server answers from the query string it receives, so every test
// also reads which filters and which cursor the screen asked for.

const SERVER_NOW = '2026-12-10T12:00:00.000Z';

function order(number: number, overrides: Partial<OrderListItemDto> = {}): OrderListItemDto {
  return {
    id: `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`,
    orderNumber: number,
    orderRef: `ORD-${String(number)}`,
    customerId: 'cus_alice',
    customerName: 'Alice Morgan',
    currency: 'GBP',
    paymentStatus: 'pending',
    orderStatus: 'pending',
    totalMinor: 12345,
    lineCount: 1,
    unitCount: 2,
    createdAt: '2026-12-10T09:15:00.000Z',
    expiresAt: '2026-12-10T09:25:00.000Z',
    availableActions: ['pay'],
    ...overrides,
  };
}

function page(
  items: OrderListItemDto[],
  nextCursor: string | null = null,
): { body: OrderListResponse } {
  return { body: { items, nextCursor, serverNow: SERVER_NOW } };
}

const params = (request: MockRequest) => Object.fromEntries(request.url.searchParams);

describe('the list', () => {
  it('shows each order with its reference as a link, statuses as text, items and total', async () => {
    mockApi({
      'GET /api/orders': () =>
        page([
          order(100002, {
            paymentStatus: 'paid',
            orderStatus: 'confirmed',
            totalMinor: 107880,
            unitCount: 1,
          }),
          order(100001, { currency: 'EUR', totalMinor: 123450, unitCount: 3 }),
        ]),
    });
    renderApp('/orders', { customer: alice });

    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);

    const first = within(rows[0]!);
    expect(first.getByRole('link', { name: 'ORD-100002' }).getAttribute('href')).toBe(
      '/orders/00000000-0000-4000-8000-000000100002',
    );
    expect(first.getByText('Paid')).toBeTruthy();
    expect(first.getByText('Confirmed')).toBeTruthy();
    expect(first.getByText('1 item')).toBeTruthy();
    expect(first.getByText('£1,078.80')).toBeTruthy();

    const second = within(rows[1]!);
    expect(second.getAllByText('Pending')).toHaveLength(2);
    expect(second.getByText('3 items')).toBeTruthy();
    expect(second.getByText('€1,234.50')).toBeTruthy();

    const time = first.getByText('10 Dec 2026, 09:15 UTC');
    expect(time.tagName).toBe('TIME');
    expect(time.getAttribute('datetime')).toBe('2026-12-10T09:15:00.000Z');
  });

  it('is a table that collapses to cards: every cell names its column', async () => {
    mockApi({ 'GET /api/orders': () => page([order(100001)]) });
    renderApp('/orders');

    const table = await screen.findByRole('table');
    expect(table.className).toContain('table-cards');
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((th) => th.textContent),
    ).toEqual(['Order', 'Customer', 'Placed', 'Payment', 'Status', 'Items', 'Total']);
    const cells = within(within(table).getAllByRole('row')[1]!).getAllByRole('cell');
    expect(cells.map((cell) => cell.getAttribute('data-label'))).toEqual([
      'Order',
      'Customer',
      'Placed',
      'Payment',
      'Status',
      'Items',
      'Total',
    ]);
  });

  it('shows no email address and does not show serverNow', async () => {
    mockApi({ 'GET /api/orders': () => page([order(100001), order(100002)]) });
    renderApp('/orders', { customer: alice });

    await screen.findByRole('table');
    const text = screen.getByRole('main').textContent ?? '';
    expect(text).not.toContain('@');
    expect(text).not.toContain(SERVER_NOW);
    expect(text).not.toContain('12:00');
  });

  it('shows a hostile customer name as text', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    mockApi({ 'GET /api/orders': () => page([order(100001, { customerName: hostile })]) });
    renderApp('/orders');

    const table = await screen.findByRole('table');
    expect(within(table).getByText(hostile)).toBeTruthy();
    expect(table.querySelector('img')).toBeNull();
  });
});

describe('my orders', () => {
  it('is on for an identified customer: only their orders are asked for, and the column is gone', async () => {
    const api = mockApi({ 'GET /api/orders': () => page([order(100001)]) });
    renderApp('/orders', { customer: alice });

    const toggle = await screen.findByRole('checkbox', { name: 'Show only my orders' });
    expect(toggle).toHaveProperty('checked', true);
    await screen.findByRole('table');
    expect(params(api.calls[0]!)).toEqual({ customerId: 'cus_alice' });
    expect(screen.queryByRole('columnheader', { name: 'Customer' })).toBeNull();
  });

  it('turning it off asks for everyone, turning it on asks for the customer again', async () => {
    const api = mockApi({
      'GET /api/orders': (request) =>
        request.url.searchParams.has('customerId')
          ? page([order(100001)])
          : page([
              order(100002, { customerId: 'cus_brian', customerName: 'Brian Doyle' }),
              order(100001),
            ]),
    });
    const { user } = renderApp('/orders', { customer: alice });

    await screen.findByRole('table');
    await user.click(screen.getByRole('checkbox', { name: 'Show only my orders' }));
    expect(await screen.findByText('Brian Doyle')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Customer' })).toBeTruthy();
    expect(params(api.calls.at(-1)!)).toEqual({});

    await user.click(screen.getByRole('checkbox', { name: 'Show only my orders' }));
    await waitFor(() => {
      expect(screen.queryByText('Brian Doyle')).toBeNull();
    });
    expect(params(api.calls.at(-1)!)).toEqual({ customerId: 'cus_alice' });
  });

  it('is not offered when nobody is identified, and everything is listed', async () => {
    const api = mockApi({ 'GET /api/orders': () => page([order(100001)]) });
    renderApp('/orders');

    await screen.findByRole('table');
    expect(screen.queryByRole('checkbox', { name: 'Show only my orders' })).toBeNull();
    expect(params(api.calls[0]!)).toEqual({});
  });
});

describe('the filters', () => {
  it('sends the payment status, the order status, both, and drops them again', async () => {
    const api = mockApi({ 'GET /api/orders': () => page([order(100001)]) });
    const { user } = renderApp('/orders');
    await screen.findByRole('table');

    await user.selectOptions(screen.getByLabelText('Payment status'), 'paid');
    await waitFor(() => {
      expect(params(api.calls.at(-1)!)).toEqual({ paymentStatus: 'paid' });
    });

    await user.selectOptions(screen.getByLabelText('Order status'), 'confirmed');
    await waitFor(() => {
      expect(params(api.calls.at(-1)!)).toEqual({
        paymentStatus: 'paid',
        orderStatus: 'confirmed',
      });
    });

    await user.selectOptions(screen.getByLabelText('Payment status'), 'All');
    await waitFor(() => {
      expect(params(api.calls.at(-1)!)).toEqual({ orderStatus: 'confirmed' });
    });
  });

  it('offers every status of the shared lists, with the words the badges use', () => {
    mockApi({ 'GET /api/orders': () => page([]) });
    renderApp('/orders');
    const payment = within(screen.getByLabelText('Payment status'));
    expect(payment.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'All',
      'Pending',
      'Paid',
      'Expired',
      'Refund pending',
      'Refunded',
    ]);
    const status = within(screen.getByLabelText('Order status'));
    expect(status.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'All',
      'Pending',
      'Confirmed',
      'Cancelled',
      'Refunded',
    ]);
  });
});

describe('load more', () => {
  const FIRST = [order(100005), order(100004)];
  const SECOND = [order(100003), order(100002)];

  function paged() {
    return mockApi({
      'GET /api/orders': (request) => {
        const cursor = request.url.searchParams.get('cursor');
        if (cursor === null) return page(FIRST, '100004');
        if (cursor === '100004') return page(SECOND, '100002');
        return page([order(100001)], null);
      },
    });
  }

  it('appends the next page with the server cursor and ends when there is no cursor', async () => {
    const api = paged();
    const { user } = renderApp('/orders');
    await screen.findByRole('table');
    expect(within(screen.getByRole('table')).getAllByRole('link')).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'ORD-100002' })).toBeTruthy();
    });
    expect(params(api.calls.at(-1)!)).toEqual({ cursor: '100004' });

    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('link', { name: 'ORD-100001' });
    expect(params(api.calls.at(-1)!)).toEqual({ cursor: '100002' });
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

    const refs = within(screen.getByRole('table'))
      .getAllByRole('link')
      .map((link) => link.textContent);
    expect(refs).toEqual(['ORD-100005', 'ORD-100004', 'ORD-100003', 'ORD-100002', 'ORD-100001']);
  });

  it('shows an order that two pages both hold once', async () => {
    mockApi({
      'GET /api/orders': (request) =>
        request.url.searchParams.has('cursor')
          ? page([order(100004), order(100003)], null)
          : page([order(100005), order(100004)], '100004'),
    });
    const { user } = renderApp('/orders');
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('link', { name: 'ORD-100003' });

    expect(screen.getAllByRole('link', { name: 'ORD-100004' })).toHaveLength(1);
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(1 + 3);
  });

  it('is disabled while the next page is on its way, so a double click sends one request', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = mockApi({
      'GET /api/orders': async (request) => {
        if (!request.url.searchParams.has('cursor')) return page(FIRST, '100004');
        await held;
        return page(SECOND, null);
      },
    });
    const { user } = renderApp('/orders');
    await screen.findByRole('table');

    await user.dblClick(screen.getByRole('button', { name: 'Load more' }));
    const busy = await screen.findByRole('button', { name: 'Loading…' });
    expect(busy).toHaveProperty('disabled', true);
    expect(api.calls.filter((call) => call.url.searchParams.has('cursor'))).toHaveLength(1);

    release();
    await screen.findByRole('link', { name: 'ORD-100003' });
  });

  it('starts again at the first page, with no cursor, when a filter changes', async () => {
    const api = mockApi({
      'GET /api/orders': (request) => {
        const query = params(request);
        if (query.paymentStatus === 'paid') return page([order(100009, { paymentStatus: 'paid' })]);
        return query.cursor ? page(SECOND, null) : page(FIRST, '100004');
      },
    });
    const { user } = renderApp('/orders');
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('link', { name: 'ORD-100003' });

    await user.selectOptions(screen.getByLabelText('Payment status'), 'paid');
    await screen.findByRole('link', { name: 'ORD-100009' });
    expect(params(api.calls.at(-1)!)).toEqual({ paymentStatus: 'paid' });
    expect(screen.queryByRole('link', { name: 'ORD-100003' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

    // And back: the unfiltered list is the first page again, not the two pages seen before.
    await user.selectOptions(screen.getByLabelText('Payment status'), 'All');
    await screen.findByRole('link', { name: 'ORD-100005' });
    expect(screen.queryByRole('link', { name: 'ORD-100003' })).toBeNull();
    expect(params(api.calls.at(-1)!)).toEqual({});
    expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy();
  });

  it('announces how many orders were added', async () => {
    paged();
    const { user } = renderApp('/orders');
    await screen.findByRole('table');
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe('2 orders shown');
    });
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe('2 more orders loaded');
    });
  });
});

describe('empty and failed', () => {
  it('says there are no orders yet for a customer who has none, with a way to the shop', async () => {
    mockApi({ 'GET /api/orders': () => page([]) });
    renderApp('/orders', { customer: alice });
    expect(await screen.findByText(/You have no orders yet/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to the shop' }).getAttribute('href')).toBe('/');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('says that no order matches when a filter is set', async () => {
    mockApi({ 'GET /api/orders': () => page([]) });
    const { user } = renderApp('/orders');
    await screen.findByText('There are no orders yet.');
    await user.selectOptions(screen.getByLabelText('Order status'), 'cancelled');
    expect(await screen.findByText('No orders match these filters.')).toBeTruthy();
  });

  it('shows the failure with its request id and tries again', async () => {
    let failing = true;
    mockApi({
      'GET /api/orders': () =>
        failing
          ? problem('service_unavailable', 503, { requestId: 'req-list-1' })
          : page([order(100001)]),
    });
    const { user } = renderApp('/orders');

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('busy right now');
    expect(alert.textContent).toContain('req-list-1');
    expect(screen.queryByRole('table')).toBeNull();

    failing = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('link', { name: 'ORD-100001' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a network failure in words', async () => {
    mockApi({
      'GET /api/orders': () => {
        throw new TypeError('Failed to fetch');
      },
    });
    renderApp('/orders');
    expect((await screen.findByRole('alert')).textContent).toContain('could not reach the server');
  });

  it('keeps the orders already shown when "Load more" fails, and retries it', async () => {
    let failNext = true;
    mockApi({
      'GET /api/orders': (request) => {
        if (!request.url.searchParams.has('cursor')) return page([order(100005)], '100005');
        if (failNext) return problem('internal_error', 500, { requestId: 'req-more-1' });
        return page([order(100004)], null);
      },
    });
    const { user } = renderApp('/orders');
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: 'Load more' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('req-more-1');
    expect(screen.getByRole('link', { name: 'ORD-100005' })).toBeTruthy();

    failNext = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('link', { name: 'ORD-100004' });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('link', { name: 'ORD-100005' })).toBeTruthy();
  });
});
