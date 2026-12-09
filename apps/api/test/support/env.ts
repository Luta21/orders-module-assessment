import { loadConfig, type Config } from '../../src/config/index.ts';

// A fake secret for tests only (the configuration demands 32 characters or more). It signs nothing
// real: every test that signs a webhook uses this one value.
export const TEST_WEBHOOK_SECRET = 'test-only-webhook-secret-000000000000';

// The configuration a test boots with: the real loader over the given database, so a value a test
// overrides (for example ORDER_EXPIRY_SECONDS) is validated exactly as in production.
export function testConfig(databaseUrl: string, overrides: Record<string, string> = {}): Config {
  return loadConfig({
    DATABASE_URL: databaseUrl,
    PAYMENT_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    ...overrides,
  });
}
