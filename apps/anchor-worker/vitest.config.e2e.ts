import { defineConfig } from 'vitest/config';

// E2E tests: the real worker, the real signer process and the Postgres from
// compose.test.yaml (port 5433, already migrated). They need `openssl` and a
// built signer: `pnpm --filter @ledger/anchor-signer... build`.
export default defineConfig({
  test: {
    globals: true,
    root: './',
    include: ['test/**/*.e2e-spec.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      // TEST_ name on purpose: LEDGER_* points at the dev database, tests must never use it.
      LEDGER_ANCHOR_DATABASE_URL:
        process.env.TEST_LEDGER_ANCHOR_DATABASE_URL ??
        'postgres://ledger_anchor:password@127.0.0.1:5433/ledger',
    },
  },
});
