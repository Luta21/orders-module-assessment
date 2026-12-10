import { expect, type Locator, type Page } from '@playwright/test';

// Page objects for the Shop and the Order screen. They find everything by role, label and visible
// text, the way a customer (or a screen reader) does, so a class name or a layout change cannot
// break a test and a missing label shows up as a failing test. Waiting is by web-first assertion,
// never by a fixed pause.

// How long a payment or a refund may take to show on the page. The path is real: the click queues a
// job, the worker delivers a signed webhook, the API applies it, and the page notices on its next
// poll (every 2 s while something is in progress), so this is the cap on a chain, not a pause.
export const SETTLE_TIMEOUT = 40_000;

const ORDER_URL = /\/orders\/[0-9a-f-]{36}$/;

export class ShopPage {
  readonly page: Page;
  readonly cart: Locator;

  constructor(page: Page) {
    this.page = page;
    this.cart = page.getByRole('region', { name: 'Your cart' });
  }

  async open(): Promise<void> {
    await this.page.goto('/');
    await expect(this.page.getByRole('heading', { level: 1, name: 'Shop' })).toBeVisible();
  }

  /** Identify as a seeded customer by email address (identification, not a login). */
  async identify(email: string): Promise<void> {
    await this.page.getByLabel('Email address').fill(email);
    await this.page.getByRole('button', { name: 'Continue' }).click();
    await expect(this.page.getByRole('heading', { name: 'Products' })).toBeVisible();
    await expect(this.page.getByRole('button', { name: 'Switch customer' })).toBeVisible();
  }

  /** Put `quantity` units of a product in the cart with its stepper. */
  async add(productName: string, quantity = 1): Promise<void> {
    const increase = this.page.getByRole('button', { name: `Increase quantity of ${productName}` });
    for (let i = 0; i < quantity; i++) await increase.click();
    await expect(this.cart.getByText(`× ${quantity}`)).toBeVisible();
  }

  async applyCoupon(code: string): Promise<void> {
    await this.page.getByLabel('Coupon code').fill(code);
  }

  /** The total of the server's quote as shown in the cart (for example `£152.26`). */
  get quotedTotal(): Locator {
    return this.cart
      .getByRole('term')
      .filter({ hasText: /^Total$/ })
      .locator('xpath=following-sibling::dd[1]');
  }

  get placeOrderButton(): Locator {
    return this.cart.getByRole('button', { name: 'Place order' });
  }

  /** Place the order (the button is enabled only once the quote is current) and land on its page. */
  async placeOrder(): Promise<OrderPage> {
    await expect(this.placeOrderButton).toBeEnabled();
    await this.placeOrderButton.click();
    await this.page.waitForURL(ORDER_URL);
    const order = new OrderPage(this.page);
    await expect(order.heading).toBeVisible();
    return order;
  }
}

export class OrderPage {
  readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(orderId: string): Promise<void> {
    await this.page.goto(`/orders/${orderId}`);
    await expect(this.heading).toBeVisible();
  }

  get heading(): Locator {
    return this.page.getByRole('heading', { level: 1, name: /^Order ORD-\d+$/ });
  }

  /** `ORD-100001`, read from the heading. */
  async orderRef(): Promise<string> {
    const text = (await this.heading.textContent()) ?? '';
    const match = /ORD-\d+/.exec(text);
    if (!match) throw new Error(`no order number in the heading "${text}"`);
    return match[0];
  }

  /** The order id (a UUID) from the address. */
  orderId(): string {
    const id = /\/orders\/([0-9a-f-]{36})$/.exec(this.page.url())?.[1];
    if (!id) throw new Error(`not an order page: ${this.page.url()}`);
    return id;
  }

  /** The line of the page that names a status, for example "Payment status Paid". */
  get paymentStatus(): Locator {
    return this.page
      .locator('p')
      .filter({ has: this.page.getByText('Payment status', { exact: true }) });
  }

  get orderStatus(): Locator {
    return this.page
      .locator('p')
      .filter({ has: this.page.getByText('Order status', { exact: true }) });
  }

  /** The order's total as the page shows it. */
  get total(): Locator {
    return this.page
      .getByRole('region', { name: 'Totals', exact: true })
      .getByRole('term')
      .filter({ hasText: /^Total$/ })
      .locator('xpath=following-sibling::dd[1]');
  }

  get payNow(): Locator {
    return this.page.getByRole('button', { name: 'Pay now' });
  }

  get approve(): Locator {
    return this.page.getByRole('button', { name: 'Approve payment' });
  }

  get decline(): Locator {
    return this.page.getByRole('button', { name: 'Decline payment' });
  }

  get attempts(): Locator {
    return this.page.getByRole('region', { name: 'Payment', exact: true }).getByRole('listitem');
  }

  get emailPanel(): Locator {
    return this.page.getByRole('region', { name: 'Confirmation email' });
  }

  get refunds(): Locator {
    return this.page.getByRole('region', { name: 'Refunds' });
  }

  get requestRefund(): Locator {
    return this.page.getByRole('button', { name: 'Request refund' });
  }

  /** Start a payment attempt: the simulated bank panel appears with Approve and Decline. */
  async startPayment(): Promise<void> {
    await this.payNow.click();
    await expect(this.approve).toBeEnabled();
    await expect(this.decline).toBeEnabled();
  }

  /** Request a full refund through the confirmation dialog. */
  async refund(): Promise<void> {
    await this.requestRefund.click();
    const dialog = this.page.getByRole('dialog', { name: 'Request a full refund?' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Confirm refund' }).click();
    await expect(dialog).toBeHidden();
  }
}
