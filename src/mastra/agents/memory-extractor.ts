import { Agent } from '@mastra/core/agent';

import { fastModel } from '../config.js';

/**
 * Stateless memory extractor.
 *
 * Deliberately NOT `museAgent`: that agent runs Observational Memory, which
 * requires a threadId in the request context. Extraction happens after the turn
 * with no thread bound, so reusing it threw PROCESSOR_WORKFLOW_FAILED on every
 * call and silently produced zero facts — which is why the profile never filled
 * up even when the user stated their name and height.
 *
 * No memory, no tools: this agent only reads a turn and returns JSON.
 *
 * ## Scope note (what this is and is not for)
 *
 * The *user profile* is now owned by Mastra `WorkingMemory` on `museAgent`
 * (see `muse-agent.ts`), which Mastra keeps up to date on its own. This agent
 * therefore no longer extracts profile fields — it handles the two things
 * WorkingMemory has no concept of:
 *
 *   1. episodes (`memory_episodes`), and
 *   2. free-form facts that the user manages from the memory console, which
 *      need per-fact confidence, supersession and the Markdown mirrors.
 *
 * The extraction prompt itself lives in `services/memoryExtractor.ts` because it
 * is passed per call, not configured here.
 */
export const memoryExtractorAgent = new Agent({
  id: 'memory-extractor-agent',
  name: 'Memory Extractor',
  description: 'Extracts durable facts and episodes from a conversation turn. No memory, no tools.',
  instructions:
    'You extract durable user facts from a conversation turn and reply with JSON only. Never speculate, never store credentials.',
  model: fastModel,
});
