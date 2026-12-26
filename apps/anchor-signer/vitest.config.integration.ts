import { defineConfig } from 'vitest/config';

// Integration tests: real key and certificate files. They need the `openssl` command.
export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.integration-spec.ts'],
  },
});
