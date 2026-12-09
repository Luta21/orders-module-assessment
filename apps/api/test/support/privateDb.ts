import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';

// A database of its own inside the shared test Postgres, for a suite that does something the
// shared database cannot take: pg-boss owns the `pgboss` schema of a database, so a suite that
// drops or reinstalls that schema (or blocks connections to the database) must not do it to the
// one the other files use. Empty on creation: the suite installs what it needs.

export type PrivateDatabase = {
  url: string;
  // Drops the database, ending any connection still open to it. Close your own pools first.
  drop(): Promise<void>;
};

async function asAdmin(adminUrl: string, statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

export async function createPrivateDatabase(label: string): Promise<PrivateDatabase> {
  // The label becomes part of an identifier in a statement that cannot take parameters.
  if (!/^[a-z][a-z0-9_]{0,24}$/.test(label)) {
    throw new Error(`private database label must match [a-z][a-z0-9_]{0,24}, got "${label}"`);
  }
  const adminUrl = inject('databaseUrl');
  const name = `priv_${label}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  await asAdmin(adminUrl, `create database ${name}`);

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  let dropped = false;
  return {
    url: url.toString(),
    async drop() {
      if (dropped) return;
      dropped = true;
      await asAdmin(adminUrl, `drop database if exists ${name} with (force)`);
    },
  };
}
