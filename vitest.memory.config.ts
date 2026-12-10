import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/unit/important-dates.test.ts', 'tests/unit/memory-regressions.test.ts', 'tests/unit/memory-important-dates.test.ts'],
    env: { DATABASE_URL: 'file::memory:' },
  },
});
