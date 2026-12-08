import { CURRENCIES } from '@orders/shared';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App.tsx';

afterEach(cleanup);

describe('App', () => {
  it('shows the Orders heading', () => {
    render(<App />);
    expect(screen.getByRole('heading', { name: 'Orders' })).toBeTruthy();
  });

  it('lists the currencies of the shared package', () => {
    render(<App />);
    const items = screen.getAllByRole('listitem').map((item) => item.textContent);
    expect(items).toEqual([...CURRENCIES]);
    expect(items).toContain('GBP');
    expect(items).toContain('EUR');
  });
});
