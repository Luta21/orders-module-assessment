import { expect, test } from '@playwright/test';
import { getOrder, productMaxQuantity } from './support/api.ts';
import { ORDER_EXPIRY_SECONDS, SEED } from './support/env.ts';
import { OrderPage, ShopPage } from './support/pages.ts';

// E2 (design section 13): create an order, close the page, wait out the short lifetime of this stack
// (ORDER_EXPIRY_SECONDS), reopen it: "expired", no way to pay. Expiry belongs to the server (the
// delayed job, with the sweeper behind it), so the wait is on the server's own answer, read with
// plain HTTP while the browser page is closed, and the first time the browser looks at the order
// again is after it has expired.
test('E2: an unpaid order expires with the page closed', async ({ page, context }) => {
  test.setTimeout((ORDER_EXPIRY_SECONDS + 90) * 1000);

  const shop = new ShopPage(page);
  await shop.open();
  await shop.identify(SEED.alice.email);
  const before = await productMaxQuantity(SEED.alice.id, 'prod_headphones');
  await shop.add('Headphones', 1);

  const order = await shop.placeOrder();
  const orderId = order.orderId();
  await expect(order.paymentStatus).toContainText('Awaiting payment');

  // The unit is held while the order waits.
  expect(await productMaxQuantity(SEED.alice.id, 'prod_headphones')).toBe(before - 1);

  // Close the page: nothing in a browser is watching this order any more.
  await page.close();

  // Wait, on the server, for the order to expire by itself.
  await expect
    .poll(async () => (await getOrder(orderId)).paymentStatus, {
      timeout: 90_000,
      intervals: [2_000],
      message: 'the order should expire by itself',
    })
    .toBe('expired');

  // Reopen it in a fresh page: expired and cancelled, nothing to pay, the unit back in stock.
  const reopened = new OrderPage(await context.newPage());
  await reopened.open(orderId);
  await expect(reopened.paymentStatus).toContainText('Expired');
  await expect(reopened.orderStatus).toContainText('Cancelled');
  await expect(reopened.payNow).toHaveCount(0);
  await expect(reopened.approve).toHaveCount(0);
  await expect(reopened.requestRefund).toHaveCount(0);
  await expect(reopened.page.getByText('Order expired')).toBeVisible();
  expect(await productMaxQuantity(SEED.alice.id, 'prod_headphones')).toBe(before);
});
