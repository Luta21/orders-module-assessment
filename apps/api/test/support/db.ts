import path from 'node:path';
import { sql, type Kysely } from 'kysely';
import { inject } from 'vitest';
import { createDb } from '../../src/db/client.ts';
import { loadSeedFiles, seedDatabase } from '../../src/db/seed.ts';
import type { Database } from '../../src/db/types.ts';

const SEED_DIR = path.resolve(import.meta.dirname, '../../seed');

let shared: Kysely<Database> | undefined;

// One lazily created connection pool per test file; the URL comes from global setup.
export function testDb(): Kysely<Database> {
  shared ??= createDb(inject('databaseUrl'), { max: 5 });
  return shared;
}

export async function closeTestDb(): Promise<void> {
  const db = shared;
  shared = undefined;
  await db?.destroy();
}

// Empties every application table so each test starts from a known state. Only schema
// `public` is touched, and the Kysely migration tables (`kysely_*`) are kept, so the
// pg-boss schema and the applied migrations survive.
export async function resetDb(db: Kysely<Database>): Promise<void> {
  const { rows } = await sql<{ tablename: string }>`
    select tablename from pg_tables
    where schemaname = 'public' and left(tablename, 7) <> 'kysely_'
    order by tablename`.execute(db);
  if (rows.length === 0) return;
  const tables = sql.join(rows.map((row) => sql.table(`public.${row.tablename}`)));
  await sql`truncate table ${tables} restart identity cascade`.execute(db);
}

// The demo data of `apps/api/seed` through the real loader: 5 customers, 6 coupons, 9 products. For
// tests of the shop's own data (the catalogue, the quote of a seeded customer); a test that only
// needs a customer or a product makes one with a factory. Loading twice changes nothing.
export async function seedDemo(db: Kysely<Database>): Promise<void> {
  await seedDatabase(db, await loadSeedFiles(SEED_DIR));
}
