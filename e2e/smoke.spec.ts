import { expect, test } from '@playwright/test';
import { createOrder, decide, getOrder, startAttempt } from './support/api.ts';
import { SEED } from './support/env.ts';
import { confirmationsFor } from './support/mailpit.ts';

// Proves the harness before the three flows rely on it: the web app and the API behind its proxy
// answer, and the whole backend loop works with the real worker, queue and mailbox (an order, a
// payment through the simulated bank and the signed webhook, a confirmation email in Mailpit).
// It drives no screen, so it says nothing about the UI; E1 to E3 do that.

test('the web app and the API behind its proxy are up', async ({ page, request }) => {
  const ready = await request.get('/api/health/ready');
  expect(ready.ok()).toBe(true);

  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Orders' })).toBeVisible();
});

test('the backend loop works: order, payment, webhook, confirmation email', async () => {
  const order = await createOrder(SEED.alice.email, [{ productId: 'prod_notebook', quantity: 1 }]);
  expect(order.paymentStatus).toBe('pending');

  const reference = await startAttempt(order.id);
  await decide(reference, 'approve');

  await expect
    .poll(async () => (await getOrder(order.id)).paymentStatus, { timeout: 30_000 })
    .toBe('paid');

  await expect
    .poll(async () => (await confirmationsFor(SEED.alice.email, order.orderRef)).length, {
      timeout: 30_000,
    })
    .toBe(1);
});
