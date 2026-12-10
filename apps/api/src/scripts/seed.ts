import { fileURLToPath } from 'node:url';
import { loadConfigOrExit } from '../config/index.ts';
import { createDb } from '../db/client.ts';
import { loadSeedLayers, SeedError, seedDatabase } from '../db/seed.ts';

// `npm run db:seed`: loads the customers, coupons and products of apps/api/seed and of its `extra`
// layer (design section 12.1) that are not in the database yet, and prints how many it inserted. Run it again and it inserts zero; it never
// changes a row that exists and never touches orders. To start over: `docker compose down -v`.

const SEED_DIRS = [
  fileURLToPath(new URL('../../seed', import.meta.url)),
  fileURLToPath(new URL('../../seed/extra', import.meta.url)),
];

const config = loadConfigOrExit();
const db = createDb(config.databaseUrl, { max: 1 });

let exitCode = 0;
try {
  const inserted = await seedDatabase(db, await loadSeedLayers(SEED_DIRS));
  process.stdout.write(
    `seeded ${inserted.customers} customers, ${inserted.coupons} coupons, ${inserted.products} products\n`,
  );
} catch (error) {
  const reason = error instanceof Error ? error.message : 'unknown error';
  process.stderr.write(
    `${error instanceof SeedError ? 'seed refused' : 'seed failed'}: ${reason}\n`,
  );
  exitCode = 1;
} finally {
  await db.destroy();
}
process.exit(exitCode);
