import { createHash } from 'node:crypto';
import type { Transaction } from 'kysely';
import type { Database } from './types.ts';

// Idempotency keys for order creation (design section 8, "Create order", step 2). A key belongs to
// a scope (the operation and the customer), and the row is written in the same transaction as the
// order it protects: a committed row always names its order, and a rolled-back attempt leaves no
// row, so the same key can be used again.

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const [key, member] of Object.entries(value).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      sorted[key] = sortKeys(member);
    }
    return sorted;
  }
  return value;
}

// The SHA-256, in hex, of the canonical JSON of what a request means: object keys sorted at every
// depth, arrays left in the order given, members that are `undefined` absent as in any JSON. Two
// requests that mean the same thing hash the same however the client wrote them.
export function hashRequest(intent: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(sortKeys(intent)))
    .digest('hex');
}

export type ClaimResult =
  { kind: 'new' } | { kind: 'replay'; orderId: string } | { kind: 'mismatch' };

// Claims `(scope, key)` for this transaction. A key nobody holds is inserted and the caller goes on
// to create the order. A key that exists is read back: the same request hash is a replay of the order
// it names, a different one is a key reused for another request.
//
// A concurrent duplicate waits on the unique index until the first transaction finishes. If that one
// commits, the insert here does nothing and the committed row is read (READ COMMITTED: the next
// statement sees it); if it rolls back, the insert goes through and this transaction creates the
// order. So no caller ever sees a row that is still in flight.
export async function claimKey(
  trx: Transaction<Database>,
  scope: string,
  key: string,
  requestHash: string,
): Promise<ClaimResult> {
  const inserted = await trx
    .insertInto('idempotency_keys')
    .values({ scope, key, request_hash: requestHash })
    .onConflict((oc) => oc.columns(['scope', 'key']).doNothing())
    .returning('key')
    .executeTakeFirst();
  if (inserted) return { kind: 'new' };

  const existing = await trx
    .selectFrom('idempotency_keys')
    .select(['request_hash', 'order_id'])
    .where('scope', '=', scope)
    .where('key', '=', key)
    .executeTakeFirst();
  if (!existing) {
    throw new Error('an idempotency key disappeared between its conflict and its read');
  }
  if (existing.request_hash !== requestHash) return { kind: 'mismatch' };
  // The row and its order are written in one transaction, so a committed row without an order is a
  // bug, never a state to paper over.
  if (existing.order_id === null) throw new Error('a committed idempotency key names no order');
  return { kind: 'replay', orderId: existing.order_id };
}

// Names the order a claimed key protects. Guarded: the row must exist and still be unattached, or the
// transaction fails and nothing is kept.
export async function attachOrder(
  trx: Transaction<Database>,
  scope: string,
  key: string,
  orderId: string,
): Promise<void> {
  const updated = await trx
    .updateTable('idempotency_keys')
    .set({ order_id: orderId })
    .where('scope', '=', scope)
    .where('key', '=', key)
    .where('order_id', 'is', null)
    .returning('key')
    .execute();
  if (updated.length !== 1) {
    throw new Error(`expected to attach one idempotency key, attached ${String(updated.length)}`);
  }
}
