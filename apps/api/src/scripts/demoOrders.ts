import { loadConfigOrExit } from '../config/index.ts';
import { createDb } from '../db/client.ts';
import { DemoError, runDemoOrders } from '../demo/demoOrders.ts';

// `npm run demo:orders`: creates one order in each state worth looking at (design section 12.1),
// through the running API. Start the stack first (`npm run dev`) on a database that was just
// seeded; the command refuses to run when orders exist. Mailpit's address is `MAILPIT_URL`
// (default http://localhost:8025); it is read here and is not part of the validated configuration.

const config = loadConfigOrExit();
const db = createDb(config.databaseUrl, { max: 2 });
const write = (line: string) => process.stdout.write(`${line}\n`);

let exitCode = 0;
try {
  const orders = await runDemoOrders({
    apiUrl: `http://127.0.0.1:${String(config.apiPort)}`,
    db,
    mailpitUrl: (process.env.MAILPIT_URL ?? 'http://localhost:8025').replace(/\/+$/, ''),
    log: write,
  });
  write('');
  write(
    `${String(orders.length)} orders created. Open the Orders screen at http://localhost:5173/orders`,
  );
  write(
    `The pending ones expire ${String(Math.round(config.orderExpirySeconds / 60))} minutes after they were made; the worker does that on its own.`,
  );
  write(
    'The two refund states that need the worker restarted are in the README ("Operating the simulated parts").',
  );
} catch (error) {
  process.stderr.write(
    `${error instanceof DemoError ? 'demo orders refused' : 'demo orders failed'}: ${error instanceof Error ? error.message : 'unknown error'}\n`,
  );
  exitCode = 1;
} finally {
  await db.destroy();
}
process.exit(exitCode);
