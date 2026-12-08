import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { closeTestDb, resetDb, testDb } from '../support/db.ts';
import { waitForLockWait } from '../support/locks.ts';

const db = testDb();

afterAll(async () => {
  await closeTestDb();
});

async function count(table: string): Promise<number> {
  const { rows } = await sql<{
    n: number;
  }>`select count(*)::int as n from ${sql.table(table)}`.execute(db);
  return rows[0]?.n ?? -1;
}

describe('test harness', () => {
  it('resetDb empties public tables and leaves the pgboss schema alone', async () => {
    const schemaExisted = await sql<{ n: number }>`
      select count(*)::int as n from pg_namespace where nspname = 'pgboss'`
      .execute(db)
      .then((result) => (result.rows[0]?.n ?? 0) > 0);
    try {
      await sql`create table public.harness_tmp (id int)`.execute(db);
      await sql`insert into public.harness_tmp values (1), (2)`.execute(db);
      await sql`create schema if not exists pgboss`.execute(db);
      await sql`create table pgboss.harness_probe (id int)`.execute(db);
      await sql`insert into pgboss.harness_probe values (1)`.execute(db);

      await resetDb(db);

      expect(await count('public.harness_tmp')).toBe(0);
      expect(await count('pgboss.harness_probe')).toBe(1);
    } finally {
      await sql`drop table if exists public.harness_tmp`.execute(db);
      await sql`drop table if exists pgboss.harness_probe`.execute(db);
      if (!schemaExisted) await sql`drop schema if exists pgboss`.execute(db);
    }
  });

  it('waitForLockWait returns while a second client is still blocked on a row lock', async () => {
    const url = inject('databaseUrl');
    await sql`create table public.harness_lock (id int primary key)`.execute(db);
    await sql`insert into public.harness_lock values (1)`.execute(db);
    const a = new pg.Client({ connectionString: url });
    const b = new pg.Client({ connectionString: url });
    await Promise.all([a.connect(), b.connect()]);
    try {
      await a.query('begin');
      await a.query('select * from public.harness_lock where id = 1 for update');

      let bSettled = false;
      const bQuery = b
        .query('select * from public.harness_lock where id = 1 for update')
        .then((result) => {
          bSettled = true;
          return result;
        });

      await waitForLockWait(db, { minWaiters: 1 });
      expect(bSettled).toBe(false);

      await a.query('commit');
      const result = await bQuery;
      expect(bSettled).toBe(true);
      expect(result.rowCount).toBe(1);
    } finally {
      await a.query('rollback').catch(() => undefined);
      await b.end();
      await a.end();
      await sql`drop table if exists public.harness_lock`.execute(db);
    }
  });

  it('waitForLockWait rejects when nothing is waiting', async () => {
    await expect(waitForLockWait(db, { timeoutMs: 300 })).rejects.toThrow(/no lock wait/);
  });
});
