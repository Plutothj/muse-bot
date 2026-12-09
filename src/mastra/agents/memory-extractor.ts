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
 * Profile candidates are routed back into museAgent's WorkingMemory, so this
 * stateless pass can fill explicit self-reported fields without depending on
 * the supervisor choosing to call its built-in memory tool. General facts and
 * dated episodes retain the existing per-fact storage and audit behavior.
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
