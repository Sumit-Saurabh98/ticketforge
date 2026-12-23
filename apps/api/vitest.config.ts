import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['./test/global-setup.ts'],
    // All test files share ONE Postgres and ONE Redis, and they TRUNCATE tables.
    // Running files in parallel would let one file wipe another's data mid-test.
    fileParallelism: false,
  },
});
