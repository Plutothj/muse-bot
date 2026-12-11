import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'tests/unit/memory-regressions.test.ts',
      'tests/unit/scheduler-harness.test.ts',
      'tests/unit/loop-guard-and-briefing.test.ts',
      'tests/unit/model-config.test.ts',
      'tests/unit/updates-manifest.test.ts',
    ],
    environment: 'node',
  },
});
