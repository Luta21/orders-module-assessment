import { EVENT_LABELS } from '@orders/shared';
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { mockApi, problem, renderApp, type MockCall } from '../../test/render.tsx';
import {
  ATTEMPT_ID,
  ORDER_ID,
  REFUND_ID,
  T0,
  T0_ISO,
  attempt,
  event,
  makeOrder,
  notification,
  paidOrder,
  refund,
} from './orderFixtures.ts';

// W2 (design section 13): the Order screen shows what the server says and offers only what the
// server offers. A pending order whose DTO lists no action shows no pay or refund control, a
// hostile name is text, the late-payment and needs-attention messages come from the DTO, and each
// refund confirmation is one request with its own Idempotency-Key.

const route = `/orders/${ORDER_ID}`;
const orderUrl = `GET /api/orders/${ORDER_ID}`;
const attemptsUrl = `POST /api/orders/${ORDER_ID}/payment-attempts`;
const refundUrl = `POST /api/orders/${ORDER_ID}/refund`;
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const refundPosts = (calls: MockCall[]) =>
  calls.filter((call) => call.method === 'POST' && call.path.endsWith('/refund'));
const getCount = (calls: MockCall[]) => calls.filter((call) => call.method === 'GET').length;

/** A refund requested on a paid order, as the 202 answer shows it. */
function refundInProgress() {
  return paidOrder({
    paymentStatus: 'refund_pending',
    availableActions: [],
    refunds: [refund()],
    events: [...paidOrder().events, event('refund_requested', 'customer', {}, 9000)],
  });
}

async function openOrder(order = makeOrder()) {
  const api = mockApi({ [orderUrl]: () => ({ body: order }) });
  const view = renderApp(route);
  await screen.findByRole('heading', { level: 1, name: `Order ${order.orderRef}` });
  return { api, ...view };
}

describe('what the page shows', () => {
  it('shows the statuses, the items and the totals exactly as the server sent them', async () => {
    const order = paidOrder({
      coupon: { code: 'SAVE10', discountBps: 1000, category: null },
      subtotalNetMinor: 10001,
      discountMinor: 777,
      netTotalMinor: 9224,
      vatMinor: 424242,
      totalMinor: 433466,
    });
    await openOrder(order);

    expect(screen.getByText('Confirmed')).toBeTruthy();
    expect(screen.getAllByText('Paid').length).toBeGreaterThan(0);
    const totals = within(screen.getByRole('region', { name: 'Totals' }));
    // Numbers that no sum of the lines could give: they are the server's, shown as they came.
    expect(totals.getByText('£100.01')).toBeTruthy();
    expect(totals.getByText('£7.77')).toBeTruthy();
    expect(totals.getByText('£92.24')).toBeTruthy();
    expect(totals.getByText('£4,242.42')).toBeTruthy();
    expect(totals.getByText('£4,334.66')).toBeTruthy();
    expect(totals.getByText(/VAT \(20%\)/)).toBeTruthy();
    expect(totals.getByText(/coupon SAVE10, 10% off/)).toBeTruthy();

    const items = within(screen.getByRole('region', { name: 'Items' }));
    expect(items.getByText('Standing desk')).toBeTruthy();
  });

  it('shows amounts in euro with the Irish locale for an Irish order', async () => {
    const order = makeOrder({
      currency: 'EUR',
      deliveryCountry: 'IE',
      vatRateBps: 2300,
      totalMinor: 1234567,
    });
    await openOrder(order);
    const totals = within(screen.getByRole('region', { name: 'Totals' }));
    expect(totals.getByText('€12,345.67')).toBeTruthy();
    expect(totals.getByText(/VAT \(23%\)/)).toBeTruthy();
  });

  it('shows the timeline oldest first, in the shared labels', async () => {
    await openOrder(paidOrder());
    const items = within(screen.getByRole('region', { name: 'Timeline' })).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining(EVENT_LABELS.order_created),
      expect.stringContaining(EVENT_LABELS.payment_attempt_started),
      expect.stringContaining(EVENT_LABELS.payment_succeeded),
      expect.stringContaining(EVENT_LABELS.email_sent),
    ]);
  });

  it('renders a hostile product name and customer name as text, never as markup', async () => {
    const order = makeOrder({
      customerName: '<script>alert(1)</script>',
      lines: [
        {
          ...makeOrder().lines[0]!,
          name: '<img src=x onerror=alert(1)>',
        },
      ],
    });
    const { container } = await openOrder(order);
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(screen.getByText(/<script>alert\(1\)<\/script>/)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
  });

  it('sets the page title from the order', async () => {
    await openOrder();
    expect(document.title).toContain('ORD-100001');
  });
});

describe('the confirmation email panel', () => {
  it('says where a sent email went, and when', async () => {
    await openOrder(paidOrder());
    const panel = within(screen.getByRole('region', { name: 'Confirmation email' }));
    expect(panel.getByText('Sent')).toBeTruthy();
    expect(panel.getByText(/Sent to alice@example\.com/)).toBeTruthy();
  });

  it('shows a dead email by its class and code and the attempts, never reply text', async () => {
    await openOrder(
      paidOrder({
        notifications: [
          notification({ status: 'dead', attempts: 3, lastError: 'EENVELOPE (550)' }),
        ],
      }),
    );
    const panel = within(screen.getByRole('region', { name: 'Confirmation email' }));
    expect(panel.getByText('Could not be delivered')).toBeTruthy();
    expect(panel.getByText(/EENVELOPE \(550\)/)).toBeTruthy();
    expect(panel.getByText(/attempts: 3/)).toBeTruthy();
  });

  it('says a queued email will be tried again after a failed send', async () => {
    await openOrder(
      paidOrder({
        notifications: [
          notification({ status: 'queued', attempts: 2, lastError: 'EENVELOPE (451)' }),
        ],
      }),
    );
    const panel = within(screen.getByRole('region', { name: 'Confirmation email' }));
    expect(panel.getByText(/failed and will be tried again/)).toBeTruthy();
  });
});

describe('actions come only from availableActions', () => {
  it('shows no pay and no refund control for a pending order whose DTO lists no action', async () => {
    await openOrder(makeOrder({ availableActions: [] }));
    expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request refund' })).toBeNull();
  });

  it('shows only pay for an order that lists pay', async () => {
    await openOrder(makeOrder({ availableActions: ['pay'] }));
    expect(screen.getByRole('button', { name: 'Pay now' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Request refund' })).toBeNull();
  });

  it('shows only refund for a paid order that lists refund', async () => {
    await openOrder(paidOrder({ availableActions: ['refund'] }));
    expect(screen.getByRole('button', { name: 'Request refund' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
  });

  it('shows no refund control for a paid order whose DTO lists no action', async () => {
    await openOrder(paidOrder({ availableActions: [] }));
    expect(screen.queryByRole('button', { name: 'Request refund' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
  });

  it('shows no control while a refund is in progress', async () => {
    await openOrder(refundInProgress());
    expect(screen.queryByRole('button', { name: 'Request refund' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
    const refunds = within(screen.getByRole('region', { name: 'Refunds' }));
    expect(refunds.getByText('In progress')).toBeTruthy();
  });
});

describe('paying through the simulated bank', () => {
  const reference = attempt().providerReference;
  const decisionUrl = `POST /api/simulator/payments/${reference}/decision`;

  it('starts one attempt on a double click, then shows the bank for the open attempt', async () => {
    let order = makeOrder({ availableActions: ['pay'] });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = mockApi({
      [orderUrl]: () => ({ body: order }),
      [attemptsUrl]: async () => {
        await gate;
        order = makeOrder({ availableActions: ['pay'], attempts: [attempt()] });
        return { status: 201, body: { attempt: attempt(), serverNow: T0_ISO } };
      },
    });
    const { user } = renderApp(route);

    await user.dblClick(await screen.findByRole('button', { name: 'Pay now' }));
    release();

    expect(await screen.findByRole('heading', { name: 'Simulated bank' })).toBeTruthy();
    expect(api.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve payment' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Decline payment' })).toBeTruthy();
  });

  it('sends the decision for the attempt reference, once, and waits for the bank', async () => {
    const api = mockApi({
      [orderUrl]: () => ({ body: makeOrder({ availableActions: ['pay'], attempts: [attempt()] }) }),
      [decisionUrl]: () => ({
        status: 202,
        body: { providerReference: reference, decision: 'approve', decidedAt: T0_ISO },
      }),
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Approve payment' }));

    expect(await screen.findByText(/Approval sent/)).toBeTruthy();
    const posts = api.calls.filter((call) => call.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.path).toBe(`/api/simulator/payments/${reference}/decision`);
    expect(posts[0]?.body).toEqual({ decision: 'approve' });
    // Both buttons are off once a decision is recorded: the other one would be refused.
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Approve payment' }).disabled,
    ).toBe(true);
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Decline payment' }).disabled,
    ).toBe(true);
  });

  it('says the simulator is off on a 404 instead of offering buttons that cannot work', async () => {
    mockApi({
      [orderUrl]: () => ({ body: makeOrder({ availableActions: ['pay'], attempts: [attempt()] }) }),
      [decisionUrl]: () => problem('not_found'),
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Decline payment' }));

    expect(await screen.findByText(/payment simulator is switched off/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve payment' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Decline payment' })).toBeNull();
  });

  it('looks at the order again when the attempt was closed under the customer', async () => {
    let order = makeOrder({ availableActions: ['pay'], attempts: [attempt()] });
    const api = mockApi({
      [orderUrl]: () => ({ body: order }),
      [decisionUrl]: () => {
        order = makeOrder({
          availableActions: ['pay'],
          attempts: [attempt({ status: 'cancelled' })],
        });
        return problem('attempt_closed');
      },
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Approve payment' }));

    expect((await screen.findByRole('alert')).textContent).toContain('closed');
    // The refetch shows the attempt as cancelled and offers a fresh payment.
    expect(await screen.findByRole('button', { name: 'Pay now' })).toBeTruthy();
    expect(getCount(api.calls)).toBeGreaterThanOrEqual(2);
  });

  it('looks at the order again on payment_not_allowed, and stops offering to pay', async () => {
    let order = makeOrder({ availableActions: ['pay'] });
    mockApi({
      [orderUrl]: () => ({ body: order }),
      [attemptsUrl]: () => {
        order = makeOrder({
          paymentStatus: 'expired',
          orderStatus: 'cancelled',
          availableActions: [],
        });
        return problem('payment_not_allowed', 409, { paymentStatus: 'expired' });
      },
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Pay now' }));

    expect((await screen.findByRole('alert')).textContent).toContain('can no longer be paid');
    expect(await screen.findByText('Expired')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
  });
});

describe('keyboard focus while paying', () => {
  const reference = attempt().providerReference;
  const decisionUrl = `POST /api/simulator/payments/${reference}/decision`;
  const paymentHeading = () => screen.getByRole('heading', { level: 2, name: 'Payment' });
  const bankHeading = () => screen.getByRole('heading', { name: 'Simulated bank' });

  it('does not take focus when an order with an open attempt is shown', async () => {
    mockApi({
      [orderUrl]: () => ({ body: makeOrder({ availableActions: ['pay'], attempts: [attempt()] }) }),
    });
    renderApp(route);

    await screen.findByRole('heading', { name: 'Simulated bank' });
    expect(document.activeElement).toBe(document.body);
  });

  it('moves focus to the bank panel when Pay now has replaced itself with it', async () => {
    let order = makeOrder({ availableActions: ['pay'] });
    mockApi({
      [orderUrl]: () => ({ body: order }),
      [attemptsUrl]: () => {
        order = makeOrder({ availableActions: ['pay'], attempts: [attempt()] });
        return { status: 201, body: { attempt: attempt(), serverNow: T0_ISO } };
      },
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Pay now' }));
    await screen.findByRole('heading', { name: 'Simulated bank' });

    expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
    expect(document.activeElement).toBe(bankHeading());
  });

  it('moves focus to the Payment heading once the bank has the answer, while the buttons are off', async () => {
    mockApi({
      [orderUrl]: () => ({ body: makeOrder({ availableActions: ['pay'], attempts: [attempt()] }) }),
      [decisionUrl]: () => ({
        status: 202,
        body: { providerReference: reference, decision: 'approve', decidedAt: T0_ISO },
      }),
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Approve payment' }));
    await screen.findByText(/Approval sent/);

    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Approve payment' }).disabled,
    ).toBe(true);
    expect(document.activeElement).toBe(paymentHeading());
  });

  it('keeps focus on the Payment heading when the closed attempt takes the bank panel away', async () => {
    let order = makeOrder({ availableActions: ['pay'], attempts: [attempt()] });
    mockApi({
      [orderUrl]: () => ({ body: order }),
      [decisionUrl]: () => {
        order = makeOrder({
          availableActions: ['pay'],
          attempts: [attempt({ status: 'cancelled' })],
        });
        return problem('attempt_closed');
      },
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Decline payment' }));
    await screen.findByRole('button', { name: 'Pay now' });

    expect(screen.queryByRole('heading', { name: 'Simulated bank' })).toBeNull();
    expect(document.activeElement).toBe(paymentHeading());
  });

  it('moves focus to the Payment heading when the payment could not be started', async () => {
    let order = makeOrder({ availableActions: ['pay'] });
    mockApi({
      [orderUrl]: () => ({ body: order }),
      [attemptsUrl]: () => {
        order = makeOrder({
          paymentStatus: 'expired',
          orderStatus: 'cancelled',
          availableActions: [],
        });
        return problem('payment_not_allowed', 409, { paymentStatus: 'expired' });
      },
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Pay now' }));
    await screen.findByRole('alert');
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
    });

    expect(document.activeElement).toBe(paymentHeading());
  });
});

describe('the refund dialog', () => {
  it('sends nothing when the customer cancels', async () => {
    const api = mockApi({ [orderUrl]: () => ({ body: paidOrder() }) });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Request refund' }));
    const dialog = screen.getByRole('dialog', { name: 'Request a full refund?' });
    expect(within(dialog).getByText('£148.14')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(refundPosts(api.calls)).toHaveLength(0);
  });

  it('sends one request with an Idempotency-Key on a double click, and shows the refund in progress', async () => {
    let order = paidOrder();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = mockApi({
      [orderUrl]: () => ({ body: order }),
      [refundUrl]: async () => {
        await gate;
        order = refundInProgress();
        return { status: 202, body: order };
      },
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Request refund' }));
    const dialog = screen.getByRole('dialog');
    await user.dblClick(within(dialog).getByRole('button', { name: 'Confirm refund' }));
    release();

    expect(
      await within(screen.getByRole('region', { name: 'Refunds' })).findByText('In progress'),
    ).toBeTruthy();
    const posts = refundPosts(api.calls);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.headers.get('idempotency-key')).toMatch(UUID);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request refund' })).toBeNull();
  });

  it('mints a new Idempotency-Key for each confirmation, even after a failed one', async () => {
    let calls = 0;
    const api = mockApi({
      [orderUrl]: () => ({ body: paidOrder() }),
      [refundUrl]: () => {
        calls += 1;
        return calls === 1
          ? problem('service_unavailable')
          : { status: 202, body: refundInProgress() };
      },
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Request refund' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm refund' }));
    // The dialog stays open with the error, and the button can be pressed again.
    expect((await within(dialog).findByRole('alert')).textContent).toContain('busy');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm refund' }));

    expect(
      await within(screen.getByRole('region', { name: 'Refunds' })).findByText('In progress'),
    ).toBeTruthy();
    const posts = refundPosts(api.calls);
    expect(posts).toHaveLength(2);
    const [first, second] = posts.map((post) => post.headers.get('idempotency-key'));
    expect(first).toMatch(UUID);
    expect(second).toMatch(UUID);
    expect(first).not.toBe(second);
  });

  it('looks at the order again on refund_not_allowed and closes the dialog', async () => {
    let order = paidOrder();
    const api = mockApi({
      [orderUrl]: () => ({ body: order }),
      [refundUrl]: () => {
        order = refundInProgress();
        return problem('refund_not_allowed', 409, { paymentStatus: 'refund_pending' });
      },
    });
    const { user } = renderApp(route);

    await user.click(await screen.findByRole('button', { name: 'Request refund' }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm refund' }),
    );

    expect(await screen.findByText(/can no longer be refunded/)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(
      await within(screen.getByRole('region', { name: 'Refunds' })).findByText('In progress'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Request refund' })).toBeNull();
    expect(getCount(api.calls)).toBeGreaterThanOrEqual(2);
  });
});

describe('messages from the order', () => {
  const lateOrder = (status: 'requested' | 'succeeded') =>
    makeOrder({
      paymentStatus: 'expired',
      orderStatus: 'cancelled',
      expiredAt: iso(600_000),
      availableActions: [],
      attempts: [attempt({ status: 'succeeded_unapplied', completedAt: iso(601_000) })],
      refunds: [
        refund({
          kind: 'unapplied_payment',
          status,
          completedAt: status === 'succeeded' ? iso(603_000) : null,
        }),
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
        hasUnresolvedRefund: false,
        hasUnappliedPayment: true,
        hasIgnoredPaymentEvent: false,
      },
    });

  it('says a payment that arrived after expiry is being refunded', async () => {
    await openOrder(lateOrder('requested'));
    expect(
      screen.getByText('Your payment arrived after the order expired and is being refunded.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request refund' })).toBeNull();
  });

  it('says it has been refunded once the refund has completed', async () => {
    await openOrder(lateOrder('succeeded'));
    expect(
      screen.getByText('Your payment arrived after the order expired and has been refunded.'),
    ).toBeTruthy();
    expect(screen.queryByText(/is being refunded/)).toBeNull();
  });

  it('names a duplicate payment for what it is, not as a late one', async () => {
    const order = lateOrder('requested');
    await openOrder({
      ...order,
      events: order.events.map((e) =>
        e.type === 'payment_not_applied' ? { ...e, data: { ...e.data, reason: 'duplicate' } } : e,
      ),
    });
    expect(
      screen.getByText('A second payment arrived for this order and is being refunded.'),
    ).toBeTruthy();
    expect(screen.queryByText(/after the order expired/)).toBeNull();
  });

  it('says a refund flagged unresolved needs attention, and leaves the order as it is', async () => {
    await openOrder(
      paidOrder({
        paymentStatus: 'refund_pending',
        availableActions: [],
        refunds: [refund({ unresolvedAt: iso(30_000) })],
        flags: {
          hasUnresolvedRefund: true,
          hasUnappliedPayment: false,
          hasIgnoredPaymentEvent: false,
        },
      }),
    );
    expect(screen.getByText(/A refund for this order needs attention/)).toBeTruthy();
    const refunds = within(screen.getByRole('region', { name: 'Refunds' }));
    expect(refunds.getByText('Needs attention')).toBeTruthy();
    expect(screen.getByText('Refund in progress')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Request refund' })).toBeNull();
  });

  it('says a declined refund can be asked for again, and offers it', async () => {
    await openOrder(
      paidOrder({
        availableActions: ['refund'],
        refunds: [
          refund({
            status: 'failed',
            failureReason: 'declined_by_simulator',
            completedAt: iso(9000),
          }),
        ],
      }),
    );
    expect(
      screen.getByText('The last refund request was declined. You can request it again.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Request refund' })).toBeTruthy();
  });
});

describe('an order that cannot be shown', () => {
  it('shows a not-found state for an unknown order', async () => {
    mockApi({ [orderUrl]: () => problem('order_not_found') });
    renderApp(route);
    expect(await screen.findByRole('heading', { name: 'Order not found' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to your orders' }).getAttribute('href')).toBe(
      '/orders',
    );
  });

  it('shows the same state for a malformed id, which the API answers with 400', async () => {
    mockApi({ 'GET /api/orders/not-a-uuid': () => problem('validation_error') });
    renderApp('/orders/not-a-uuid');
    expect(await screen.findByRole('heading', { name: 'Order not found' })).toBeTruthy();
  });

  it('shows an error with its request id and lets the customer try again', async () => {
    let failing = true;
    mockApi({
      [orderUrl]: () =>
        failing ? problem('internal_error', 500, { requestId: 'req-1234' }) : { body: makeOrder() },
    });
    const { user } = renderApp(route);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('req-1234');
    failing = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Order ORD-100001' })).toBeTruthy();
  });
});
