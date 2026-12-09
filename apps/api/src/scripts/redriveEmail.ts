import { z } from 'zod';
import { loadConfigOrExit } from '../config/index.ts';
import { createDb } from '../db/client.ts';
import { createProducerBoss } from '../jobs/boss.ts';
import { redriveEmail } from '../modules/notifications/redrive.ts';

// `npm run email:redrive -- <notificationId>`: queues a dead confirmation email again (design
// section 8, call C19). Exit codes: 0 re-driven, 1 nothing to re-drive (the notification is not dead,
// or there is none) or the command failed, 2 a bad invocation (the usage line is printed and
// nothing else is attempted, so no database or configuration is needed to be told so).
//
// Output carries the outcome and the notification id and nothing else: no address, no database URL.
// A failure is reported by its error class and code, never its message, which can name a host or a
// user (the same rule as the pool and pg-boss error listeners).

const USAGE = 'usage: npm run email:redrive -- <notificationId>   (the id is a UUID)\n';

const args = process.argv.slice(2);
const parsed = z.tuple([z.uuid()]).safeParse(args);
if (!parsed.success) {
  process.stderr.write(USAGE);
  process.exit(2);
}
const [notificationId] = parsed.data;

const config = loadConfigOrExit();
const db = createDb(config.databaseUrl, { max: 2 });

let exitCode = 1;
let boss: Awaited<ReturnType<typeof createProducerBoss>> | undefined;
try {
  boss = await createProducerBoss(config);
  const outcome = await redriveEmail({ db, boss }, notificationId);
  if (outcome === 'redriven') {
    process.stdout.write(`redriven ${notificationId}\n`);
    exitCode = 0;
  } else if (outcome === 'not_dead') {
    process.stderr.write(
      `not_dead ${notificationId}: only a dead notification can be re-driven, nothing was changed\n`,
    );
  } else {
    process.stderr.write(`not_found ${notificationId}: there is no such notification\n`);
  }
} catch (error) {
  const name = error instanceof Error ? error.name : 'unknown error';
  const code = (error as { code?: unknown } | null)?.code;
  process.stderr.write(`redrive failed: ${name}${typeof code === 'string' ? ` (${code})` : ''}\n`);
} finally {
  await boss?.stop({ graceful: true, timeout: 5000 }).catch(() => undefined);
  await db.destroy();
}
process.exit(exitCode);
