import type { Db } from '../../db/tx.ts';
import type { CustomerRow } from '../../db/types.ts';

// `email` is already trimmed and lower-cased (the request schema does it once, at the boundary).
// The comparison is `lower(email)`, the expression of the unique index `customers_email_uq`, so
// the index serves the lookup and "Dana.Mixed@Example.com" in the table is found by any casing.
export async function findByEmail(db: Db, email: string): Promise<CustomerRow | undefined> {
  return db
    .selectFrom('customers')
    .selectAll()
    .where((eb) => eb(eb.fn<string>('lower', ['email']), '=', email))
    .executeTakeFirst();
}

export async function findById(db: Db, id: string): Promise<CustomerRow | undefined> {
  return db.selectFrom('customers').selectAll().where('id', '=', id).executeTakeFirst();
}
