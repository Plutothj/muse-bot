import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['tests/unit/workflow*.test.ts'], environment: 'node', testTimeout: 10000 } });
