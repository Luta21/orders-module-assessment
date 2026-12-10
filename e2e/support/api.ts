import { randomUUID } from 'node:crypto';
import { URLS } from './env.ts';

// A thin client of the real API for what a test needs outside the browser: the smoke test of the
// harness, and a quick way to read an order back. The tests of the three flows drive the UI; this
// file never replaces a step they claim to prove.

export type OrderView = {
  id: string;
  orderRef: string;
  orderStatus: string;
  paymentStatus: string;
  totalMinor: number;
  currency: string;
  availableActions: string[];
  attempts: Array<{ id: string; status: string; providerReference: string }>;
  refunds: Array<{ status: string; kind: string }>;
  notifications: Array<{ status: string; toEmail: string | null }>;
};

async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const response = await fetch(`${URLS.api}${path}`, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  return JSON.parse(text) as T;
}

/** Create an order for the customer with these lines. The caller supplies the product ids. */
export function createOrder(
  email: string,
  lines: Array<{ productId: string; quantity: number }>,
): Promise<OrderView> {
  return call<OrderView>(
    'POST',
    '/api/orders',
    { email, lines },
    { 'idempotency-key': randomUUID() },
  );
}

export function getOrder(id: string): Promise<OrderView> {
  return call<OrderView>('GET', `/api/orders/${id}`);
}

/** Start a payment attempt; returns the provider reference the simulated bank knows it by. */
export async function startAttempt(orderId: string): Promise<string> {
  const { attempt } = await call<{ attempt: { providerReference: string } }>(
    'POST',
    `/api/orders/${orderId}/payment-attempts`,
  );
  return attempt.providerReference;
}

export async function decide(providerReference: string, decision: 'approve' | 'decline') {
  await call('POST', `/api/simulator/payments/${providerReference}/decision`, { decision });
}

/** The most of a product a customer can put in a cart now (`maxQuantity`: the stock, up to 99). */
export async function productMaxQuantity(customerId: string, productId: string): Promise<number> {
  const products = await call<Array<{ id: string; maxQuantity: number }>>(
    'GET',
    `/api/products?customerId=${customerId}`,
  );
  const product = products.find((candidate) => candidate.id === productId);
  if (!product) throw new Error(`product ${productId} is not in the catalogue`);
  return product.maxQuantity;
}
