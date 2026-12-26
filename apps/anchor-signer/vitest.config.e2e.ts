import { defineConfig } from 'vitest/config';

// E2E tests: the real server over mutual TLS. They need the `openssl` command.
export default defineConfig({
  test: {
    globals: true,
    include: ['test/**/*.e2e-spec.ts'],
  },
});
