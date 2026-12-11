import { defineConfig } from 'vitest/config';

// Integration tests need from compose.test.yaml:
// -- Postgres (port 5433, already migrated)
// -- Kafka (port 9094)

// Run with `pnpm test:integration`. The `-spec` suffix keeps the unit config from picking these up.
export default defineConfig({
  test: {
    globals: true,
    root: './',
    include: ['src/**/*.integration-spec.ts'],
    env: {
      // TEST_ name on purpose: LEDGER_* points at the dev database, tests must never use it.
      LEDGER_RELAY_DATABASE_URL:
        process.env.TEST_LEDGER_RELAY_DATABASE_URL ??
        'postgres://ledger_relay:password@127.0.0.1:5433/ledger',
      KAFKA_BROKERS: process.env.TEST_KAFKA_BROKERS ?? '127.0.0.1:9094',
    },
  },
});
