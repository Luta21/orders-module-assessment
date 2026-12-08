import { loadConfigOrExit } from './config/index.ts';
import { createDb } from './db/client.ts';
import { migrateToLatest } from './db/migrator.ts';

// `npm run db:migrate`: brings the database to the latest schema and exits. Running it again with
// nothing pending changes nothing. It validates the same configuration as the API and the worker
// (design section 14), so a bad environment stops here with the variable's name.

const config = loadConfigOrExit();
const db = createDb(config.databaseUrl, { max: 1 });

let exitCode = 0;
try {
  const { applied } = await migrateToLatest(db);
  process.stdout.write(
    applied.length === 0
      ? 'database schema is up to date\n'
      : `applied ${applied.length} migration(s): ${applied.join(', ')}\n`,
  );
} catch (error) {
  process.stderr.write(`migration failed: ${error instanceof Error ? error.message : 'unknown'}\n`);
  exitCode = 1;
} finally {
  await db.destroy();
}
process.exit(exitCode);
