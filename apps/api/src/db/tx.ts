import type { Kysely, Transaction } from 'kysely';
import type { Database } from './types.ts';

// What a repository function takes: the pool, or the transaction a service has open. A function
// that reads or writes through `Db` runs in the caller's transaction when it is given one, which
// is how a service keeps its writes (and the job it enqueues) in one commit.
export type Db = Kysely<Database> | Transaction<Database>;
