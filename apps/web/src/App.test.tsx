import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CART_KEY, CUSTOMER_KEY, IDEMPOTENCY_KEY } from './customer/CustomerContext.tsx';
import { alice, renderApp } from './test/render.tsx';

// Router smoke test for the shell (11.1): every route is rendered inside the layout, which has the
// landmarks the accessibility baseline asks for. Screens may fetch when they mount; here every
// request hangs, so a screen stays in its loading state and only the layout is under test.
beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const ROUTES = ['/', '/orders', '/orders/0f9e5a8e-7e3c-4a4d-8f4a-3a1f3f6f0001', '/no/such/page'];

describe('the layout', () => {
  it.each(ROUTES)(
    '%s has a header, a nav, one main, one status region and a skip link',
    (route) => {
      renderApp(route);

      expect(screen.getAllByRole('banner')).toHaveLength(1);
      const nav = screen.getByRole('navigation', { name: 'Main' });
      expect(within(nav).getByRole('link', { name: 'Shop' }).getAttribute('href')).toBe('/');
      expect(within(nav).getByRole('link', { name: 'Orders' }).getAttribute('href')).toBe(
        '/orders',
      );

      const main = screen.getAllByRole('main');
      expect(main).toHaveLength(1);
      expect(main[0]?.id).toBe('main');

      expect(screen.getAllByRole('status')).toHaveLength(1);

      const skip = screen.getByRole('link', { name: 'Skip to main content' });
      expect(skip.getAttribute('href')).toBe('#main');
      // The skip link comes first in the tab order, before the header.
      expect(document.body.querySelector('a, button, input')).toBe(skip);
    },
  );

  it('shows a not-found page inside the layout for an unknown address', () => {
    renderApp('/no/such/page');
    expect(
      within(screen.getByRole('main')).getByRole('heading', { name: 'Page not found' }),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to the shop' }).getAttribute('href')).toBe('/');
  });

  it('marks the current page in the nav', () => {
    renderApp('/orders');
    expect(screen.getByRole('link', { name: 'Orders' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Shop' }).getAttribute('aria-current')).toBeNull();
  });
});

describe('the customer in the header', () => {
  it('shows nobody and no switch control before identification', () => {
    renderApp('/');
    expect(screen.queryByRole('button', { name: 'Switch customer' })).toBeNull();
  });

  it('shows the name and a Switch customer button once identified', () => {
    renderApp('/', { customer: alice });
    const header = screen.getByRole('banner');
    expect(within(header).getByText('Alice Morgan')).toBeTruthy();
    expect(within(header).getByRole('button', { name: 'Switch customer' })).toBeTruthy();
  });

  it('Switch customer forgets the customer, the cart and the idempotency key, and goes to the shop', async () => {
    const { user } = renderApp('/orders', { customer: alice });
    localStorage.setItem(CART_KEY, '{"lines":[]}');
    sessionStorage.setItem(IDEMPOTENCY_KEY, '{"fingerprint":"x","key":"y"}');

    await user.click(screen.getByRole('button', { name: 'Switch customer' }));

    expect(localStorage.getItem(CUSTOMER_KEY)).toBeNull();
    expect(localStorage.getItem(CART_KEY)).toBeNull();
    expect(sessionStorage.getItem(IDEMPOTENCY_KEY)).toBeNull();
    expect(screen.queryByText('Alice Morgan')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Switch customer' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Shop' }).getAttribute('aria-current')).toBe('page');
  });
});

describe('keyboard focus when the page changes', () => {
  it('leaves focus alone on the first render, so the skip link is still the first stop', () => {
    renderApp('/');
    expect(document.activeElement).toBe(document.body);
  });

  it('moves focus to the main region when a link opens another page', async () => {
    const { user } = renderApp('/');
    await user.click(screen.getByRole('link', { name: 'Orders' }));

    expect(screen.getByRole('link', { name: 'Orders' }).getAttribute('aria-current')).toBe('page');
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('moves focus to the main region when Switch customer removes the button that had it', async () => {
    // The shop is already the page, so the address does not change: only the button goes away.
    const { user } = renderApp('/', { customer: alice });
    await user.click(screen.getByRole('button', { name: 'Switch customer' }));

    expect(screen.queryByRole('button', { name: 'Switch customer' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });
});

describe('the header and the page column', () => {
  // jsdom does no layout, so this reads the stylesheet. On a wide screen `main` is a centred column of
  // `--content-width` with `--space-4` padding, and the header (which keeps the full width for its
  // background and its border) must start its content where that column's content starts, not at
  // the window's edge, or the brand and the page below it do not share a left edge.
  const css = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), 'styles', 'base.css'),
    'utf8',
  );
  const declarations = (selector: string) => {
    const start = css.indexOf(`\n${selector} {`);
    if (start === -1) throw new Error(`base.css has no rule for ${selector}`);
    return css.slice(start, css.indexOf('}', start));
  };

  it('keeps the page column as wide as the header measures against', () => {
    expect(declarations('main')).toContain('max-width: var(--content-width);');
    expect(declarations('main')).toContain('padding: var(--space-4);');
  });

  it('pads the header sideways by the gap between the window and the column, plus the same padding', () => {
    const header = declarations('.app-header');
    expect(header).toMatch(
      /padding:\s*var\(--space-3\)\s+max\(\s*var\(--space-4\),\s*calc\(\(100% - var\(--content-width\)\) \/ 2 \+ var\(--space-4\)\)\s*\);/,
    );
  });
});
