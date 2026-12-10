import { expect, test } from '@playwright/test';
import { SEED } from './support/env.ts';
import { confirmationsFor } from './support/mailpit.ts';
import { SETTLE_TIMEOUT, ShopPage } from './support/pages.ts';

// E1 (design section 13): shop, order, approve the payment, "paid", the confirmation email is in
// Mailpit with the order total in its body, then a refund through the page and "refunded".
//
// The cart is two lines and a coupon, so the whole path is exercised: the server's quote, the order
// with its snapshot, the signed webhook, the outbox email and the full refund. The expected total is
// worked out here by hand, independently of the code under test:
//   1 Headphones at 129.00 and 2 Notebooks at 5.99     net 129.00 + 11.98 = 140.98
//   SAVE10 (10% of the whole order)                    discount 14.098, rounds to 14.10 -> net 126.88
//   VAT 20% on the net total, rounded once per order   25.376 -> 25.38
//   total                                              126.88 + 25.38 = 152.26
const EXPECTED_TOTAL = '£152.26';

test('E1: shop, pay, confirmation email in Mailpit, refund', async ({ page }) => {
  const shop = new ShopPage(page);
  await shop.open();
  await shop.identify(SEED.alice.email);
  await shop.add('Headphones', 1);
  await shop.add('Notebook', 2);
  await shop.applyCoupon('SAVE10');
  await expect(shop.quotedTotal).toHaveText(EXPECTED_TOTAL);

  const order = await shop.placeOrder();
  const orderRef = await order.orderRef();

  // The order as created: awaiting payment, the same total the quote promised, nothing mailed yet.
  await expect(order.paymentStatus).toContainText('Awaiting payment');
  await expect(order.orderStatus).toContainText('Pending');
  await expect(order.total).toHaveText(EXPECTED_TOTAL);
  expect(await confirmationsFor(SEED.alice.email, orderRef)).toHaveLength(0);

  // Pay through the simulated bank: approve, and the webhook makes it paid.
  await order.startPayment();
  await order.approve.click();
  await expect(order.paymentStatus).toContainText('Paid', { timeout: SETTLE_TIMEOUT });
  await expect(order.orderStatus).toContainText('Confirmed');
  await expect(order.payNow).toHaveCount(0);

  // The confirmation email: the page says it was sent, and Mailpit holds exactly one message to the
  // customer, about this order, with the total in its body.
  await expect(order.emailPanel.getByText('Sent', { exact: true })).toBeVisible({
    timeout: SETTLE_TIMEOUT,
  });
  await expect
    .poll(async () => (await confirmationsFor(SEED.alice.email, orderRef)).length, {
      timeout: SETTLE_TIMEOUT,
    })
    .toBe(1);
  const [message] = await confirmationsFor(SEED.alice.email, orderRef);
  expect(message?.to).toEqual([SEED.alice.email]);
  expect(message?.subject).toContain(orderRef);
  expect(message?.text).toContain(orderRef);
  expect(message?.text).toContain(EXPECTED_TOTAL);

  // The refund, through the confirmation dialog: the order ends refunded and the refund completed.
  await order.refund();
  await expect(order.paymentStatus).toContainText('Refunded', { timeout: SETTLE_TIMEOUT });
  await expect(order.orderStatus).toContainText('Refunded');
  await expect(order.refunds.getByText('Completed')).toBeVisible();
  await expect(order.requestRefund).toHaveCount(0);

  // A refund sends no second email.
  expect(await confirmationsFor(SEED.alice.email, orderRef)).toHaveLength(1);
});
