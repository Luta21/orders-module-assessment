import { QUEUES } from '@orders/shared';
import type { Config } from '../../config/index.ts';
import { resolveQueueSpec } from '../../jobs/queues.ts';
import type { HandlerEntry, Logger } from '../../jobs/registry.ts';
import { signPayload } from '../payments/webhookSignature.ts';
import type { DeliveryData } from './decisions.ts';

// The webhook delivery job (design section 8, "Payment", step 3; call C12). This module is part of
// the payment simulator, which production deletes: it stands in for the provider's own retrying
// webhook sender. It posts the signed event to `WEBHOOK_TARGET_URL`, the full URL of the webhook
// route, and the library retries it on the queue's budget (design section 10).

export type DeliveryContext = {
  config: Config;
  log: Logger;
  /** Replaced in unit tests; the global `fetch` otherwise. */
  fetch?: typeof fetch;
  /** Replaced in unit tests; whole seconds of the host clock otherwise. */
  nowUnix?: () => number;
};

// What the call timeout is when neither the queue's table nor a test override says.
const DEFAULT_CALL_TIMEOUT_SECONDS = 10;

// Posts one event, and says by how it ends what the library should do with the job:
//   2xx                        returns: the job completes.
//   4xx other than 429         returns after an error log: the receiver refused the event for a
//                              reason a repeat cannot change (a bad signature, an unknown
//                              reference, a body that fails validation), so the job completes too
//                              (PB-9: a normal return ends the job).
//   429, 5xx, anything else,   throws: the library retries on the queue's backoff. A network
//   a network error, a timeout error and a timeout are the receiver being away, which is what
//                              the retries are for.
//
// The body is built from the job data alone (it carries the event id and the time of the decision),
// so every retry sends the identical bytes and the receiver can tell a repeat from a new event. The
// signature is made afresh on every call, with the time of that call: the one made for the first
// attempt would be older than the receiver's tolerance by the time a late retry arrived. A redirect
// is not followed (and counts as a failure): the signed body must only go where it was configured to.
export async function deliverWebhook(
  job: { data: DeliveryData },
  ctx: DeliveryContext,
): Promise<void> {
  const { data } = job;
  const { config, log } = ctx;
  const send = ctx.fetch ?? globalThis.fetch;
  const nowUnix = ctx.nowUnix ?? (() => Math.floor(Date.now() / 1000));

  const body = JSON.stringify({
    id: data.eventId,
    type: data.type,
    createdAt: data.createdAt,
    data: {
      providerReference: data.providerReference,
      amountMinor: data.amountMinor,
      currency: data.currency,
      ...(data.failureReason !== undefined ? { failureReason: data.failureReason } : {}),
    },
  });
  const signature = signPayload(config.paymentWebhookSecret, body, nowUnix());
  const timeoutSeconds =
    resolveQueueSpec(QUEUES.webhookDelivery, config).callTimeoutSeconds ??
    DEFAULT_CALL_TIMEOUT_SECONDS;

  let response: Response;
  try {
    response = await send(config.webhookTargetUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', 'payment-signature': signature },
      body,
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
  } catch (cause) {
    // The reason is in `cause`; the message says which kind, without the address or the signature.
    const kind = cause instanceof Error && cause.name === 'TimeoutError' ? 'timeout' : 'no answer';
    throw new Error(`webhook delivery failed: ${kind}`, { cause });
  }
  // The answer's body is never read: free the connection without waiting for it.
  await response.body?.cancel().catch(() => undefined);

  const { status } = response;
  if (status >= 200 && status < 300) return;
  if (status >= 400 && status < 500 && status !== 429) {
    log.error(
      { eventId: data.eventId, status },
      'webhook delivery was refused for good and will not be sent again',
    );
    return;
  }
  throw new Error(`webhook delivery failed: HTTP ${status}`);
}

// The consumer of `provider.webhook-delivery`. The job data was written by `recordDecision`, in the
// same module, so it is trusted as `DeliveryData`.
export const deliveryEntry: HandlerEntry = {
  queue: QUEUES.webhookDelivery,
  handle: async (jobs, ctx) => {
    for (const job of jobs) {
      await deliverWebhook(
        { data: job.data as DeliveryData },
        { config: ctx.config, log: ctx.log },
      );
    }
  },
};
