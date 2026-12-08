import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import { createDb } from '../../src/db/client.ts';
import { migrateToLatest } from '../../src/db/migrator.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

// One Postgres 18 for the whole integration run, shared by every test file (design
// section 13). Set TEST_DATABASE_URL to use an instance that is already running instead.
// The application migrations are applied once here, so every suite starts on the real schema
// (the pg-boss schema is installed by its own tests). schema.test.ts migrates a private
// database of its own and does not rely on this.
async function migrate(databaseUrl: string): Promise<void> {
  const db = createDb(databaseUrl, { max: 1 });
  try {
    await migrateToLatest(db);
  } finally {
    await db.destroy();
  }
}

export default async function setup(project: TestProject): Promise<(() => Promise<void>) | void> {
  const external = process.env.TEST_DATABASE_URL;
  if (external) {
    await migrate(external);
    project.provide('databaseUrl', external);
    return;
  }

  const container = await new PostgreSqlContainer('postgres:18').start();
  await migrate(container.getConnectionUri());
  project.provide('databaseUrl', container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
