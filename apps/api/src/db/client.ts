import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from './types.ts';

export type CreateDbOptions = {
  max?: number;
  // Called when an idle pooled connection errors (for example the database restarts).
  onError?: (err: Error) => void;
};

function reportPoolError(err: Error): void {
  process.stderr.write(`database pool error: ${err.name}\n`);
}

// A Kysely instance over a `pg` pool. A pool without an `error` listener turns a dropped
// idle connection into an uncaught exception, so the listener is always attached: the
// process logs the error and survives (design section 14, Lifecycle).
export function createDb(databaseUrl: string, opts: CreateDbOptions = {}): Kysely<Database> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: opts.max ?? 10 });
  pool.on('error', opts.onError ?? reportPoolError);
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}
