import { Mastra } from '@mastra/core/mastra';
import { PinoLogger } from '@mastra/loggers';
import { LibSQLStore } from '@mastra/libsql';
import { createObservabilityStore } from './observability-store.js';
import { MastraCompositeStore } from '@mastra/core/storage';
import {
  Observability,
  MastraStorageExporter,
  MastraPlatformExporter,
  SensitiveDataFilter,
} from '@mastra/observability';

import { intentRouterAgent } from './agents/intent-router.js';
import { memoryExtractorAgent } from './agents/memory-extractor.js';
import { itineraryAgent } from './agents/itinerary-agent.js';
import { museAgent } from './agents/muse-agent.js';
import { proactiveBrainAgent, proactiveRefinerAgent } from './agents/proactive-brain.js';
import {
  androidSubAgent,
  builderSubAgent,
  financeSubAgent,
  researchSubAgent,
} from './agents/sub-agents.js';
import { userAutomationWorkflow } from './workflows/user-automation-workflow.js';
import { parallelPlanWorkflow } from './workflows/parallel-plan-workflow.js';

export const mastra = new Mastra({
  workflows: {
    // User-automation runtime. Registered as a real workflow so its step
    // snapshots persist in LibSQLStore and an approval posted after a restart
    // can still resume the exact step that was waiting.
    userAutomationWorkflow,
    // Multi-lane plans. Lanes run through `.foreach({ concurrency })` so the
    // per-plan cap holds while the engine still snapshots each lane.
    parallelPlanWorkflow,
  },
  agents: {
    museAgent,
    // Memory-free classifier used by the intent router; see intent-router.ts.
    intentRouterAgent,
    // Memory-free extractor; see memory-extractor.ts (reusing museAgent failed
    // because Observational Memory requires a threadId).
    memoryExtractorAgent,
    // Trip/commute planner; see itinerary-agent.ts.
    itineraryAgent,
    // Proactive Perception Brain (Stage 1 fastModel + Stage 2 defaultModel refiner).
    proactiveBrainAgent,
    proactiveRefinerAgent,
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
      // Falls back to in-memory when another process holds DuckDB's exclusive
      // lock. Telemetry must never be able to fail a chat request.
      observability: (await createObservabilityStore()).store,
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
