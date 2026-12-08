import { defineConfig } from 'vitest/config';

// One root config, one project per area (design section 13). Later tasks add
// api-unit, api-integration and web. Inline projects inherit nothing from this
// file because it only declares `projects`.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'shared-unit',
          include: ['packages/shared/src/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'api-unit',
          include: ['apps/api/src/**/*.test.ts'],
        },
      },
      {
        // Real Postgres (Testcontainers, or TEST_DATABASE_URL). Files run one at a time
        // because they share one database; a test that waits on a lock needs the time.
        test: {
          name: 'api-integration',
          include: ['apps/api/test/integration/**/*.test.ts'],
          globalSetup: ['apps/api/test/support/globalSetup.ts'],
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: 'web',
          environment: 'jsdom',
          include: ['apps/web/src/**/*.test.tsx'],
        },
      },
    ],
  },
});
