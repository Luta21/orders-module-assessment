import { OrderDetailDto } from '@orders/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ApiError, apiPost } from '../../api/client.ts';
import { Badge, Empty, ErrorBanner, Money, useAnnounce } from '../../components/index.ts';
import { queryKeys } from '../../query.ts';
import { formatTime } from './format.ts';
import { REFUND_KIND, REFUND_STATUS } from './labels.ts';
import { useAsyncAction } from './useAsyncAction.ts';

type Refund = OrderDetailDto['refunds'][number];

// A native <dialog> is opened with showModal(); jsdom (the test environment) has no showModal, so
// the fallback sets the `open` attribute, which is all the dialog's state is.
function openModal(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function closeModal(dialog: HTMLDialogElement): void {
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

/**
 * The refunds of the order, and the one action that can start one. "Request refund" is offered only
 * while the latest answer lists `refund` in `availableActions`; it opens a confirmation dialog, and
 * each confirmation is its own request with its own new `Idempotency-Key` (a double click sends one).
 */
export function RefundSection({
  order,
  onChanged,
}: {
  order: OrderDetailDto;
  /** Look at the order again now. */
  onChanged: () => void;
}) {
  const announce = useAnnounce();
  const queryClient = useQueryClient();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [staleNotice, setStaleNotice] = useState(false);
  const canRefund = order.availableActions.includes('refund');

  const request = useAsyncAction(async () => {
    // One new key per confirmation click: the refund that this click asks for, and no other.
    const idempotencyKey = crypto.randomUUID();
    let updated: OrderDetailDto;
    try {
      updated = await apiPost(
        `/api/orders/${encodeURIComponent(order.id)}/refund`,
        undefined,
        OrderDetailDto,
        {
          idempotencyKey,
        },
      );
    } catch (error) {
      if (error instanceof ApiError && error.code === 'refund_not_allowed') {
        // The order is not refundable any more: the server's answer is the truth, so look again.
        if (dialogRef.current) closeModal(dialogRef.current);
        setStaleNotice(true);
        onChanged();
        return;
      }
      throw error;
    }
    // The answer is the order as the request left it (refund in progress): show it at once.
    queryClient.setQueryData(queryKeys.order(order.id), updated);
    if (dialogRef.current) closeModal(dialogRef.current);
    announce('Refund requested. It is being processed.');
  });

  return (
    <section aria-labelledby="order-refunds-title" className="card">
      <h2 id="order-refunds-title">Refunds</h2>
      {order.refunds.length === 0 ? (
        <Empty>No refund has been requested for this order.</Empty>
      ) : (
        <ul className="order-list">
          {order.refunds.map((refund) => (
            <RefundItem key={refund.id} refund={refund} />
          ))}
        </ul>
      )}

      {staleNotice ? (
        <p className="banner banner-info">
          This order can no longer be refunded. It has been refreshed.
        </p>
      ) : null}

      {canRefund ? (
        <>
          <p>
            <button
              type="button"
              className="button button-secondary"
              onClick={() => {
                setStaleNotice(false);
                request.reset();
                if (dialogRef.current) openModal(dialogRef.current);
              }}
            >
              Request refund
            </button>
          </p>
          <dialog
            ref={dialogRef}
            className="order-dialog"
            aria-labelledby="order-refund-dialog-title"
            aria-describedby="order-refund-dialog-text"
            onClose={() => {
              request.reset();
            }}
          >
            <h2 id="order-refund-dialog-title">Request a full refund?</h2>
            <p id="order-refund-dialog-text">
              The full amount of <Money minor={order.totalMinor} currency={order.currency} /> goes
              back to the original payment, and the items return to stock. This cannot be undone.
            </p>
            {request.error ? <ErrorBanner error={request.error} /> : null}
            <div className="order-button-row">
              <button
                type="button"
                className="button button-secondary"
                onClick={() => {
                  if (dialogRef.current) closeModal(dialogRef.current);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button button-danger"
                disabled={request.pending}
                onClick={() => {
                  void request.run();
                }}
              >
                {request.pending ? 'Requesting…' : 'Confirm refund'}
              </button>
            </div>
          </dialog>
        </>
      ) : null}
    </section>
  );
}

function RefundItem({ refund }: { refund: Refund }) {
  const status = REFUND_STATUS[refund.status];
  return (
    <li>
      <p>
        <strong>{REFUND_KIND[refund.kind]}</strong> <Badge tone={status.tone}>{status.label}</Badge>
        {refund.unresolvedAt ? (
          <>
            {' '}
            <Badge tone="danger">Needs attention</Badge>
          </>
        ) : null}
      </p>
      <p>
        <Money minor={refund.amountMinor} currency={refund.currency} />, requested{' '}
        <time dateTime={refund.createdAt}>{formatTime(refund.createdAt)}</time>
        {refund.completedAt ? (
          <>
            , finished <time dateTime={refund.completedAt}>{formatTime(refund.completedAt)}</time>
          </>
        ) : null}
        {refund.failureReason ? <>. Reason: {refund.failureReason}</> : null}
      </p>
    </li>
  );
}
