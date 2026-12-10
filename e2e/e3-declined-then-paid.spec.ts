import { expect, test } from '@playwright/test';
import { SEED } from './support/env.ts';
import { confirmationsFor } from './support/mailpit.ts';
import { SETTLE_TIMEOUT, ShopPage } from './support/pages.ts';

// E3 (design section 13): a declined payment leaves the order payable, and a second attempt on the
// same order succeeds. Both answers come from the simulated bank, through the queue and the signed
// webhook, exactly as a real provider's would.
test('E3: a declined payment, then a successful retry on the same order', async ({ page }) => {
  const shop = new ShopPage(page);
  await shop.open();
  await shop.identify(SEED.alice.email);
  await shop.add('Notebook', 1);

  const order = await shop.placeOrder();
  const orderRef = await order.orderRef();
  const orderId = order.orderId();

  // First attempt: the bank declines it.
  await order.startPayment();
  await order.decline.click();
  await expect(order.attempts.filter({ hasText: 'Declined' })).toHaveCount(1, {
    timeout: SETTLE_TIMEOUT,
  });

  // The order is still awaiting payment and can be paid again; no email has been sent.
  await expect(order.paymentStatus).toContainText('Awaiting payment');
  await expect(order.orderStatus).toContainText('Pending');
  await expect(order.payNow).toBeVisible();
  expect(await confirmationsFor(SEED.alice.email, orderRef)).toHaveLength(0);

  // Second attempt, on the same order: approved.
  await order.startPayment();
  await order.approve.click();
  await expect(order.paymentStatus).toContainText('Paid', { timeout: SETTLE_TIMEOUT });
  await expect(order.orderStatus).toContainText('Confirmed');
  await expect(order.payNow).toHaveCount(0);

  // The history shows both attempts, and the page is still the one order.
  await expect(order.attempts.filter({ hasText: 'Declined' })).toHaveCount(1);
  await expect(order.attempts.filter({ hasText: 'Paid' })).toHaveCount(1);
  expect(order.orderId()).toBe(orderId);

  // One confirmation email, for the payment that went through.
  await expect
    .poll(async () => (await confirmationsFor(SEED.alice.email, orderRef)).length, {
      timeout: SETTLE_TIMEOUT,
    })
    .toBe(1);
});
