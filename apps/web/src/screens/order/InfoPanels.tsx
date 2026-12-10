import { EVENT_LABELS, type OrderDetailDto } from '@orders/shared';
import { Badge, Empty } from '../../components/index.ts';
import { formatTime } from './format.ts';
import { ACTOR, EMAIL_STATUS } from './labels.ts';

/** The confirmation email: its status, the address the DTO carries for display, and a failure by class and code. */
export function EmailPanel({ order }: { order: OrderDetailDto }) {
  return (
    <section aria-labelledby="order-email-title" className="card">
      <h2 id="order-email-title">Confirmation email</h2>
      {order.notifications.length === 0 ? (
        <Empty>No confirmation email yet: it is sent once the order is paid.</Empty>
      ) : (
        <ul className="order-list">
          {order.notifications.map((notification) => {
            const status = EMAIL_STATUS[notification.status];
            return (
              <li key={notification.id}>
                <p>
                  <Badge tone={status.tone}>{status.label}</Badge>
                </p>
                {notification.status === 'sent' && notification.sentAt ? (
                  <p>
                    Sent to {notification.toEmail} on{' '}
                    <time dateTime={notification.sentAt}>{formatTime(notification.sentAt)}</time>.
                  </p>
                ) : null}
                {notification.status === 'queued' ? (
                  <p>
                    {notification.attempts > 0
                      ? `A send to ${notification.toEmail} failed and will be tried again.`
                      : `It will be sent to ${notification.toEmail} shortly.`}
                  </p>
                ) : null}
                {notification.status === 'dead' ? (
                  <p>
                    It could not be delivered to {notification.toEmail}. An operator can retry it;
                    your order is not affected.
                  </p>
                ) : null}
                {notification.lastError ? (
                  <p className="order-hint">
                    Last problem: {notification.lastError} (attempts: {notification.attempts})
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** What happened to the order, oldest first, in words (the labels are the shared ones). */
export function Timeline({ order }: { order: OrderDetailDto }) {
  return (
    <section aria-labelledby="order-timeline-title" className="card">
      <h2 id="order-timeline-title">Timeline</h2>
      {order.events.length === 0 ? (
        <Empty>Nothing has happened yet.</Empty>
      ) : (
        <ol className="order-timeline">
          {order.events.map((event) => (
            <li key={event.id}>
              <span className="order-timeline-label">{EVENT_LABELS[event.type]}</span>{' '}
              <span className="order-timeline-meta">
                by {ACTOR[event.actor]} at{' '}
                <time dateTime={event.createdAt}>{formatTime(event.createdAt)}</time>
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
