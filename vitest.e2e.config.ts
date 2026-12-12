import { defineConfig } from 'vitest/config';

// End-to-end suite: runs the worker with `wrangler dev` instead of stubbing
// bindings, so it lives apart from the fast unit tests (`npm run test:e2e`).
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['test/e2e/**/*.e2e.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 180_000,
    fileParallelism: false,
  },
});
