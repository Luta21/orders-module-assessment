import { LOG_DIR, ORDER_EXPIRY_SECONDS, SEED, URLS } from './support/env.ts';
import { startStack } from './support/stack.ts';

// `npm run e2e:stack`: the same stack the end-to-end tests use (Postgres and Mailpit in the Compose
// project `orders-e2e`, migrated and seeded, then the real API, worker and web app), started on its
// own and kept running until Ctrl-C or SIGTERM, for work by hand: a Lighthouse run, a check at 320 px.
// It refuses to start when a port it needs is busy (and says which); it never stops anything that it
// did not start. On the way out it stops its processes by pid and removes the `orders-e2e` project.
//
// Run it from a terminal of its own. It does not take the suite lock: it holds Docker and five
// ports, so do not run it at the same time as `npm run test:e2e` or the full suite.

let signalled = false;
let wake: () => void = () => undefined;
const interrupted = new Promise<void>((resolve) => {
  wake = resolve;
});

function onSignal(signal: string): void {
  if (signalled) {
    // A second signal while stopping: give up waiting. What is left is cleaned by the next start.
    process.stdout.write(`[e2e] ${signal} again, leaving now (the next start cleans up)\n`);
    process.exit(130);
  }
  signalled = true;
  process.stdout.write(`[e2e] ${signal} received, stopping the stack\n`);
  wake();
}

// Installed before the start, so Ctrl-C during the start still ends in a clean stop.
process.on('SIGINT', () => {
  onSignal('SIGINT');
});
process.on('SIGTERM', () => {
  onSignal('SIGTERM');
});

let stop: () => Promise<void>;
try {
  stop = await startStack();
} catch (error) {
  process.stderr.write(
    `[e2e] the stack did not start:\n${error instanceof Error ? error.message : 'unknown error'}\n`,
  );
  process.exit(1);
}

if (signalled) {
  await stop();
  process.exit(0);
}

process.stdout.write(
  [
    '',
    'The end-to-end stack is running (the same one the tests use):',
    `  web      ${URLS.web}`,
    `  API      ${URLS.api}   (health: ${URLS.api}/api/health/ready)`,
    `  Mailpit  ${URLS.mailpit}`,
    `  logs     ${LOG_DIR}`,
    `Seeded customers: for example ${SEED.alice.email} (${SEED.alice.currency}); the others are in apps/api/seed/.`,
    `The payment simulator is on, and an order expires ${String(ORDER_EXPIRY_SECONDS)} s after it is placed.`,
    'Press Ctrl-C to stop everything and remove the orders-e2e containers and volume.',
    '',
  ].join('\n'),
);

await interrupted;
await stop();
process.stdout.write('[e2e] stopped; the orders-e2e project is removed\n');
process.exit(0);
