import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/e2e/**/*.e2e.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 20_000,
    sequence: {
      // The suite shares one local backend instance; running files in parallel
      // would let approval/snapshot state from one test leak into another.
      concurrent: false,
    },
  },
});
