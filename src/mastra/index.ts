import { Mastra } from '@mastra/core/mastra';
import { PinoLogger } from '@mastra/loggers';
import { LibSQLStore } from '@mastra/libsql';
import { DuckDBStore } from '@mastra/duckdb';
import { MastraCompositeStore } from '@mastra/core/storage';
import {
  Observability,
  MastraStorageExporter,
  MastraPlatformExporter,
  SensitiveDataFilter,
} from '@mastra/observability';

import { intentRouterAgent } from './agents/intent-router.js';
import { museAgent } from './agents/muse-agent.js';
import {
  androidSubAgent,
  builderSubAgent,
  financeSubAgent,
  researchSubAgent,
} from './agents/sub-agents.js';
import { weatherAgent } from './agents/weather-agent.js';
import { weatherWorkflow } from './workflows/weather-workflow.js';

export const mastra = new Mastra({
  workflows: { weatherWorkflow },
  agents: {
    museAgent,
    // Memory-free classifier used by the intent router; see intent-router.ts.
    intentRouterAgent,
    weatherAgent,
    // Specialist lanes used by dispatch_parallel_plan.
    researchSubAgent,
    builderSubAgent,
    financeSubAgent,
    androidSubAgent,
  },
  storage: new MastraCompositeStore({
    id: 'composite-storage',
    default: new LibSQLStore({
      id: 'mastra-storage',
      // Uses a hosted database when deployed (mastra env db create --kind turso),
      // and a local file during development.
      url: process.env.TURSO_DATABASE_URL ?? 'file:./mastra.db',
      authToken: process.env.TURSO_AUTH_TOKEN,
    }),
    domains: {
      // DuckDB takes an exclusive file lock, so a second process (test run,
      // second dev server) must point at its own path.
      observability: await new DuckDBStore({
        path: process.env.MASTRA_DUCKDB_PATH ?? 'mastra.duckdb',
      }).getStore('observability'),
    },
  }),
  logger: new PinoLogger({
    name: 'Mastra',
    level: 'info',
  }),
  observability: new Observability({
    configs: {
      default: {
        serviceName: 'mastra',
        exporters: [
          new MastraStorageExporter(), // Persists observability events to Mastra Storage
          new MastraPlatformExporter(), // Sends observability events to Mastra Platform (if MASTRA_PLATFORM_ACCESS_TOKEN is set)
        ],
        spanOutputProcessors: [
          new SensitiveDataFilter(), // Redacts sensitive data like passwords, tokens, keys
        ],
      },
    },
  }),
});
