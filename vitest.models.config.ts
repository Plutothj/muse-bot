import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/model-providers.test.ts', 'tests/unit/model-config.test.ts', 'tests/unit/local-proactive-receipt.test.ts', 'tests/unit/chat-uploads.test.ts'],
    environment: 'node',
    env: { DATABASE_URL: 'file::memory:' },
  },
});
