import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

// Flat config (design section 13, task 2.8). Type-aware rules come from typescript-eslint's
// recommendedTypeChecked set; the project rules below turn the engineering invariants of
// AGENTS.md section 6 into lint errors. Prettier is checked separately by `npm run lint`.

const NO_BUSINESS_TIMERS =
  'No timers as a business mechanism: decide time in the database and use jobs (AGENTS.md section 6).';

// Where a timer is legitimate: the browser, tests and test support, and the two process-level
// pieces of the API entrypoint (the shutdown drain and the readiness probe timeout).
const TIMER_ALLOWED = [
  'apps/web/**',
  '**/*.test.ts',
  '**/*.test.tsx',
  'apps/api/test/**',
  'apps/api/src/lifecycle.ts',
  'apps/api/src/server.ts',
];

export default defineConfig(
  { ignores: ['**/dist', '**/node_modules', 'docs'] },

  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        // Each workspace has its own tsconfig.json; the root config file has none.
        projectService: { allowDefaultProject: ['vitest.config.ts'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      // `async` is how a function is given a Promise-returning signature (Fastify handlers
      // and plugins, injected ports, test doubles), whether or not it awaits anything.
      '@typescript-eslint/require-await': 'off',
    },
  },

  // Tests read JSON bodies (`response.json()` is `any`) and assert on them; the `any` stops
  // at the assertion. Production code keeps the strict rules.
  {
    files: ['**/*.test.{ts,tsx}', 'apps/api/test/**'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },

  // Plain JavaScript (this file) has no tsconfig, so it gets no type-aware rules.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },

  {
    files: ['**/*.{js,ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TSEnumDeclaration',
          message:
            'Erasable TypeScript only (native type stripping): use a const object or a union type, not an enum.',
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'setTimeout', message: NO_BUSINESS_TIMERS },
        { name: 'setInterval', message: NO_BUSINESS_TIMERS },
      ],
    },
  },

  {
    files: TIMER_ALLOWED,
    rules: { 'no-restricted-globals': 'off' },
  },
);
