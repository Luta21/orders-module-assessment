import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

// One Postgres 18 for the whole integration run, shared by every test file (design
// section 13). Set TEST_DATABASE_URL to use an instance that is already running instead.
// Migrations are applied here from P3 on.
export default async function setup(project: TestProject): Promise<(() => Promise<void>) | void> {
  const external = process.env.TEST_DATABASE_URL;
  if (external) {
    project.provide('databaseUrl', external);
    return;
  }

  const container = await new PostgreSqlContainer('postgres:18').start();
  project.provide('databaseUrl', container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
