import { ERROR_CODES } from '@orders/shared';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../api/client.ts';
import {
  AnnounceProvider,
  Badge,
  Empty,
  ErrorBanner,
  errorSentence,
  Loading,
  Money,
  StatusRegion,
  useAnnounce,
} from './index.ts';

afterEach(cleanup);

function Announcer({ message }: { message: string }) {
  const announce = useAnnounce();
  return (
    <button
      type="button"
      onClick={() => {
        announce(message);
      }}
    >
      say
    </button>
  );
}

describe('StatusRegion and useAnnounce', () => {
  it('is one polite live region, empty until something is announced', () => {
    render(
      <AnnounceProvider>
        <StatusRegion />
      </AnnounceProvider>,
    );
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');
  });

  it('shows what is announced, again when the same message is announced twice', async () => {
    const user = userEvent.setup();
    render(
      <AnnounceProvider>
        <StatusRegion />
        <Announcer message="Order paid" />
      </AnnounceProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'say' }));
    const first = screen.getByRole('status').firstElementChild;
    expect(screen.getByRole('status').textContent).toBe('Order paid');
    await user.click(screen.getByRole('button', { name: 'say' }));
    expect(screen.getByRole('status').textContent).toBe('Order paid');
    // A new node each time, so a screen reader reads the sentence again.
    expect(screen.getByRole('status').firstElementChild).not.toBe(first);
  });

  it('does nothing outside the provider', async () => {
    const user = userEvent.setup();
    render(<Announcer message="x" />);
    await user.click(screen.getByRole('button', { name: 'say' }));
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('ErrorBanner', () => {
  it('is an alert with a fixed sentence and the request id', () => {
    const error = new ApiError({ status: 503, code: 'service_unavailable', requestId: 'req-42' });
    render(<ErrorBanner error={error} />);
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText(errorSentence(error))).toBeTruthy();
    expect(alert.textContent).toContain('Request ID: req-42');
  });

  it('shows no request id when there is none (a network failure)', () => {
    render(<ErrorBanner error={new ApiError({ status: 0, code: 'network' })} />);
    expect(screen.getByRole('alert').textContent).toContain('could not reach the server');
    expect(screen.getByRole('alert').textContent).not.toContain('Request ID');
  });

  it('never shows the text of an error that is not an ApiError', () => {
    render(<ErrorBanner error={new Error('secret probe.zz9@example.com')} />);
    expect(screen.getByRole('alert').textContent).not.toContain('probe.zz9');
    expect(screen.getByRole('alert').textContent).toContain('Something unexpected happened');
  });

  it.each(ERROR_CODES)('has its own sentence for %s, not the code itself', (code) => {
    const sentence = errorSentence(new ApiError({ status: 400, code }));
    expect(sentence.length).toBeGreaterThan(10);
    expect(sentence).not.toContain(code);
  });
});

describe('Badge, Money, Loading and Empty', () => {
  it('Badge shows its words', () => {
    render(<Badge tone="success">Paid</Badge>);
    expect(screen.getByText('Paid').className).toContain('badge-success');
  });

  it('Money formats minor units with a fixed locale per currency', () => {
    render(
      <p>
        <Money minor={107880} currency="GBP" /> <Money minor={123450} currency="EUR" />{' '}
        <Money minor={5} currency="GBP" />
      </p>,
    );
    expect(screen.getByText('£1,078.80')).toBeTruthy();
    expect(screen.getByText('€1,234.50')).toBeTruthy();
    expect(screen.getByText('£0.05')).toBeTruthy();
  });

  it('Loading is busy but is not a live region, and Empty shows its text', () => {
    render(
      <>
        <Loading />
        <Empty>No orders yet.</Empty>
      </>,
    );
    expect(screen.getByText('Loading…').getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('No orders yet.')).toBeTruthy();
  });
});
