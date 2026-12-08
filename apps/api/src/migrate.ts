import { QUEUES } from '@orders/shared';
import { loadConfigOrExit } from './config/index.ts';
import { createDb } from './db/client.ts';
import { migrateToLatest } from './db/migrator.ts';
import { createProducerBoss, ensureQueues, installBossSchema } from './jobs/boss.ts';

// `npm run db:migrate`: brings the database to the latest schema and exits. First the tables of
// the module, then the pg-boss schema, then the queues (dead-letter queues first). Running it
// again with nothing pending changes nothing. It validates the same configuration as the API and
// the worker (design section 14), so a bad environment stops here with the variable's name, and
// no request-serving process ever installs anything (design section 10).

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

  await installBossSchema(config.databaseUrl);

  // A producer-mode instance is enough to create queues: it starts no supervision and no
  // scheduling, so there is nothing to wait for when it stops.
  const boss = await createProducerBoss(config);
  try {
    await ensureQueues(boss, config);
  } finally {
    await boss.stop({ graceful: true });
  }
  process.stdout.write(`pg-boss schema installed, ${Object.values(QUEUES).length} queues ready\n`);
} catch (error) {
  process.stderr.write(`migration failed: ${error instanceof Error ? error.message : 'unknown'}\n`);
  exitCode = 1;
} finally {
  await db.destroy();
}
process.exit(exitCode);
