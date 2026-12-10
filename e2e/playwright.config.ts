import path from 'node:path';
import { defineConfig } from '@playwright/test';
import { ARTIFACTS_DIR, URLS } from './support/env.ts';

// End-to-end tests E1 to E3 (design section 13): the real API, worker and web app and a real
// browser, against Postgres and Mailpit in Docker. Run with `npm run test:e2e` (not part of
// `npm test`: it starts containers and three processes). `support/stack.ts` explains the harness.
//
// The browser is the system Chrome (`channel: 'chrome'`), so nothing is downloaded. Without it,
// `npx playwright install chromium` and remove the `channel` line.
//
// One worker, no parallelism: every test shares one database and one mailbox. No retries: a test
// that needs one is a flaky test, and it should show.
export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  outputDir: path.join(ARTIFACTS_DIR, 'test-results'),
  globalSetup: './support/globalSetup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  globalTimeout: 20 * 60_000,
  expect: { timeout: 15_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: path.join(ARTIFACTS_DIR, 'report'), open: 'never' }],
  ],
  use: {
    baseURL: URLS.web,
    channel: 'chrome',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
});
