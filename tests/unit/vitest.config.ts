import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['tests/unit/memory-regressions.test.ts'], environment: 'node' },
});
