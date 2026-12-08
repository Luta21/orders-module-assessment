import type { QueueName } from '@orders/shared';
import type { Transaction } from 'kysely';
import { fromKysely, type PgBoss, type SendOptions } from 'pg-boss';
import type { Database } from '../db/types.ts';

// The transactional outbox (design sections 4 and 8): the job is written in the caller's own
// transaction, so it exists if and only if the state change that asked for it commits.

export class EnqueueError extends Error {
  queue: string;

  constructor(queue: string) {
    super(`no job was written to ${queue}`);
    this.name = 'EnqueueError';
    this.queue = queue;
  }
}

// `send` resolves null, rather than throwing, when it inserts no row: a job id that already
// exists, or a queue whose policy already holds a job (PB-4). The caller's transaction would
// then commit without the job, so this throws and the transaction rolls back. Any other failure
// (a queue that does not exist, an SQL error) already throws. The caller's `db` option is the
// transaction, so it cannot be passed in `options`.
export async function enqueue(
  boss: PgBoss,
  trx: Transaction<Database>,
  queue: QueueName,
  data: object,
  options: Omit<SendOptions, 'db'> = {},
): Promise<string> {
  const id = await boss.send(queue, data, { ...options, db: fromKysely(trx) });
  if (id === null) throw new EnqueueError(queue);
  return id;
}
