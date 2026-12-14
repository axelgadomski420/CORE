import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/dist/**'],
    // Integration suites in this package share one PostgreSQL database
    // and one job queue — test files must not run in parallel (they
    // would claim each other's jobs).
    fileParallelism: false,
  },
});
