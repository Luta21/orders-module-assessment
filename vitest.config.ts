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
    ],
  },
});
