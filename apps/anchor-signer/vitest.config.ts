import { defineConfig } from 'vitest/config';

// Unit tests: no network, no files. Run with `pnpm test`.
export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.spec.ts'],
  },
});
