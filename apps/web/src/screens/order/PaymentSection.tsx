import {
  SimulatorDecisionResponse,
  StartAttemptResponse,
  type OrderDetailDto,
  type SimulatorDecision,
} from '@orders/shared';
import { useEffect, useRef, useState } from 'react';
import { ApiError, apiPost } from '../../api/client.ts';
import { Badge, Empty, ErrorBanner, Money, useAnnounce } from '../../components/index.ts';
import { formatCountdown, formatTime } from './format.ts';
import { ATTEMPT_STATUS } from './labels.ts';
import { useAsyncAction } from './useAsyncAction.ts';

type Attempt = OrderDetailDto['attempts'][number];

/**
 * The payment part of the page: the countdown, the "Pay now" action, the simulated bank for an open
 * attempt, and the list of attempts. The action is offered only while the latest answer offers it
 * (`availableActions`) and the countdown has not reached zero; the browser never decides that an
 * order has expired, it only stops offering to pay and asks the server again (see `polling.ts`).
 */
export function PaymentSection({
  order,
  remainingMs,
  onChanged,
}: {
  order: OrderDetailDto;
  /** Milliseconds to `expiresAt` by the server's clock (display and the "pay" gate only). */
  remainingMs: number;
  /** Look at the order again now. */
  onChanged: () => void;
}) {
  const announce = useAnnounce();
  // A failure of the bank's answer is kept here, not in the bank panel: a closed attempt makes the
  // panel disappear on the refetch, and the customer should still read why.
  const [bankError, setBankError] = useState<unknown>(null);
  // Focus follows the customer's action: the control they used is replaced or switched off by the
  // answer, and focus would otherwise fall back to the document. `heading` is the stable place to
  // return to (it is there whatever the answer was); `bankWanted` asks the bank panel to take focus
  // when it appears after Pay now.
  const heading = useRef<HTMLHeadingElement>(null);
  const [bankWanted, setBankWanted] = useState(false);
  const pending = order.paymentStatus === 'pending';
  const canPay = order.availableActions.includes('pay') && remainingMs > 0;
  const openAttempt = order.attempts.find((attempt) => attempt.status === 'initiated');

  const start = useAsyncAction(async () => {
    setBankError(null);
    try {
      await apiPost(
        `/api/orders/${encodeURIComponent(order.id)}/payment-attempts`,
        undefined,
        StartAttemptResponse,
      );
    } catch (error) {
      // The order can no longer be paid: the server's answer is the truth, so look again.
      if (error instanceof ApiError && error.code === 'payment_not_allowed') onChanged();
      heading.current?.focus();
      throw error;
    }
    announce('Payment started. The simulated bank is waiting for your answer.');
    // The bank panel arrives with the next answer and takes focus then; "Pay now" goes with it.
    setBankWanted(true);
    onChanged();
  });

  return (
    <section aria-labelledby="order-payment-title" className="card">
      <h2 id="order-payment-title" ref={heading} tabIndex={-1}>
        Payment
      </h2>

      {pending ? (
        remainingMs > 0 ? (
          <p className="order-countdown">
            Time left to pay:{' '}
            <time className="order-countdown-value">{formatCountdown(remainingMs)}</time>
          </p>
        ) : (
          <p className="order-countdown">The time to pay has run out. Checking with the server…</p>
        )
      ) : null}

      {canPay && openAttempt ? (
        <BankPanel
          order={order}
          attempt={openAttempt}
          onChanged={onChanged}
          onFailure={setBankError}
          takeFocus={bankWanted}
          onFocusTaken={() => {
            setBankWanted(false);
          }}
          onAnswered={() => {
            heading.current?.focus();
          }}
        />
      ) : null}

      {canPay && !openAttempt ? (
        <p>
          <button
            type="button"
            className="button"
            disabled={start.pending}
            onClick={() => {
              void start.run();
            }}
          >
            {start.pending ? 'Starting payment…' : 'Pay now'}
          </button>
        </p>
      ) : null}
      {start.error ? <ErrorBanner error={start.error} /> : null}
      {bankError ? <ErrorBanner error={bankError} /> : null}

      <h3>Payment attempts</h3>
      {order.attempts.length === 0 ? (
        <Empty>No payment has been started for this order.</Empty>
      ) : (
        <ul className="order-list">
          {order.attempts.map((attempt) => (
            <AttemptItem key={attempt.id} attempt={attempt} />
          ))}
        </ul>
      )}
    </section>
  );
}

function AttemptItem({ attempt }: { attempt: Attempt }) {
  const status = ATTEMPT_STATUS[attempt.status];
  return (
    <li>
      <Badge tone={status.tone}>{status.label}</Badge>{' '}
      <Money minor={attempt.amountMinor} currency={attempt.currency} /> started{' '}
      <time dateTime={attempt.createdAt}>{formatTime(attempt.createdAt)}</time>
      {attempt.failureReason ? <> ({attempt.failureReason})</> : null}
    </li>
  );
}

/**
 * The simulated bank (design section 8, step 2): Approve or Decline for the open attempt. A 404 with
 * the generic `not_found` code means the server runs without the simulator, and the panel says so
 * instead of offering buttons that cannot work.
 */
function BankPanel({
  order,
  attempt,
  onChanged,
  onFailure,
  takeFocus,
  onFocusTaken,
  onAnswered,
}: {
  order: OrderDetailDto;
  attempt: Attempt;
  onChanged: () => void;
  /** Called with the error of a failed answer, and with null when one went through. */
  onFailure: (error: unknown) => void;
  /** The customer has just started this payment: take focus when the panel appears. */
  takeFocus: boolean;
  onFocusTaken: () => void;
  /** The bank's answer to a click is in (whatever it was): the buttons may be off or gone. */
  onAnswered: () => void;
}) {
  const announce = useAnnounce();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!takeFocus) return;
    title.current?.focus();
    onFocusTaken();
  }, [takeFocus, onFocusTaken]);
  const [decided, setDecided] = useState<{ reference: string; decision: SimulatorDecision } | null>(
    null,
  );
  const [simulatorOff, setSimulatorOff] = useState(false);

  const decide = useAsyncAction(async (decision: SimulatorDecision) => {
    try {
      await answer(decision);
    } finally {
      onAnswered();
    }
  });

  async function answer(decision: SimulatorDecision) {
    try {
      await apiPost(
        `/api/simulator/payments/${encodeURIComponent(attempt.providerReference)}/decision`,
        { decision },
        SimulatorDecisionResponse,
      );
    } catch (error) {
      if (error instanceof ApiError && error.code === 'not_found') {
        setSimulatorOff(true);
        return;
      }
      if (
        error instanceof ApiError &&
        (error.code === 'attempt_closed' || error.code === 'decision_already_made')
      ) {
        onChanged();
      }
      onFailure(error);
      return;
    }
    onFailure(null);
    setDecided({ reference: attempt.providerReference, decision });
    announce(
      decision === 'approve'
        ? 'Payment approved. Waiting for the bank to confirm.'
        : 'Payment declined. Waiting for the bank to confirm.',
    );
    onChanged();
  }

  const answered = decided?.reference === attempt.providerReference ? decided.decision : null;

  return (
    <section aria-labelledby="order-bank-title" className="order-bank">
      <h3 id="order-bank-title" ref={title} tabIndex={-1}>
        Simulated bank
      </h3>
      <p>
        This is a simulated payment provider for the demonstration: no real money moves. Choose how
        the bank answers a payment of{' '}
        <Money minor={attempt.amountMinor} currency={order.currency} />.
      </p>
      {simulatorOff ? (
        <p className="order-bank-off">
          The payment simulator is switched off on this server, so this payment cannot be answered
          here.
        </p>
      ) : (
        <div className="order-button-row">
          <button
            type="button"
            className="button"
            disabled={decide.pending || answered !== null}
            onClick={() => {
              void decide.run('approve');
            }}
          >
            Approve payment
          </button>
          <button
            type="button"
            className="button button-secondary"
            disabled={decide.pending || answered !== null}
            onClick={() => {
              void decide.run('decline');
            }}
          >
            Decline payment
          </button>
        </div>
      )}
      {answered ? (
        <p>
          {answered === 'approve' ? 'Approval' : 'Decline'} sent. Waiting for the bank to confirm;
          this page updates by itself.
        </p>
      ) : null}
    </section>
  );
}
