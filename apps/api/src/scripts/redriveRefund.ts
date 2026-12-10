import { z } from 'zod';
import { loadConfigOrExit } from '../config/index.ts';
import { createDb } from '../db/client.ts';
import { createProducerBoss } from '../jobs/boss.ts';
import { redriveRefund } from '../modules/refunds/redrive.ts';

// `npm run refund:redrive -- <refundId>`: queues a refund that is flagged unresolved again (design
// section 8, call C18). Exit codes: 0 re-driven, 1 nothing to re-drive (the refund is not flagged, or
// there is none) or the command failed, 2 a bad invocation (the usage line is printed and nothing
// else is attempted, so no database or configuration is needed to be told so).
//
// Output carries the outcome and the refund id and nothing else: no address, no database URL. A
// failure is reported by its error class and code, never its message, which can name a host or a
// user (the same rule as the pool and pg-boss error listeners).

const USAGE = 'usage: npm run refund:redrive -- <refundId>   (the id is a UUID)\n';

const args = process.argv.slice(2);
const parsed = z.tuple([z.uuid()]).safeParse(args);
if (!parsed.success) {
  process.stderr.write(USAGE);
  process.exit(2);
}
const [refundId] = parsed.data;

const config = loadConfigOrExit();
const db = createDb(config.databaseUrl, { max: 2 });

let exitCode = 1;
let boss: Awaited<ReturnType<typeof createProducerBoss>> | undefined;
try {
  boss = await createProducerBoss(config);
  const outcome = await redriveRefund({ db, boss }, refundId);
  if (outcome === 'redriven') {
    process.stdout.write(`redriven ${refundId}\n`);
    exitCode = 0;
  } else if (outcome === 'not_redrivable') {
    process.stderr.write(
      `not_redrivable ${refundId}: only a refund flagged unresolved can be re-driven, nothing was changed\n`,
    );
  } else {
    process.stderr.write(`unknown ${refundId}: there is no such refund\n`);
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
