import { Agent } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';

import { defaultModel, fastModel } from '../config.js';
import { personalKnowledge, PERSONAL_SCOPE } from '../knowledge.js';
import { getAioSandboxTools } from '../mcp/aio-sandbox.js';
import { buildStaticSystemPrompt, type MusePromptContext } from '../prompts/systemPrompt.js';
import { retrieveMemory } from '../../services/memoryRetriever.js';
import { activeGoalsSummary } from '../../services/goalContext.js';
import { buildProfileStaticPrompt, buildProfileSummary } from '../../services/userProfile.js';
import { deviceTools } from '../tools/deviceTools.js';
import { webSearchTool } from '../tools/deepseek-search.js';
import { locationTools } from '../tools/locationTools.js';
import { tripTools } from '../tools/tripTools.js';
import { uiTools } from '../tools/uiTools.js';

/**
 * Conversation memory.
 *
 * Observational Memory compresses old turns once the unobserved window crosses
 * 30k tokens, which is what keeps a months-long main thread from either rotting
 * or blowing the context. `messageHistory.maxTokens` bounds what is replayed
 * into the prompt on top of that; together they implement the L0/OM split in
 * the memory spec.
 *
 * The Observer/Reflector run on the fast tier: summarizing is mechanical work
 * and should never cost frontier prices.
 */
const memory = new Memory({
  options: {
    observationalMemory: {
      enabled: true,
      model: fastModel,
      observation: {
        // Spec threshold: compress once the unobserved tail passes 30k tokens.
        messageTokens: 30_000,
      },
      reflection: {
        // Condense observations once they pass 40k so the digest stays small
        // enough to sit in the cached prefix.
        observationTokens: 40_000,
      },
    },
    messageHistory: {
      // Replay budget sits well under the 24k-32k total input target, leaving
      // room for the static prefix, observations and the live context block.
      maxTokens: 12_000,
    },
  },
});

/**
 * The supervisor the chat endpoint talks to.
 *
 * It owns intent understanding, the plan, approvals and the final report; heavy
 * work is delegated to sub-agents via `dispatch_parallel_plan` so the main turn
 * stays responsive.
 *
 * Note the instructions callback returns the *static* prompt only. The volatile
 * device snapshot is injected as a message right before the newest user turn by
 * the chat route, so it cannot break prompt caching.
 */
export const museAgent = new Agent({
  id: 'muse-agent',
  name: 'Muse Agent',
  instructions: async ({ requestContext }) => {
    const ctx = requestContext as unknown as { get?: (key: string) => unknown };
    const live = ctx?.get?.('museContext') as Partial<MusePromptContext> | undefined;
    const query = ctx?.get?.('memoryQuery') as string | undefined;

    // Only the *stable* half of memory enters the system prompt. Recalled facts
    // and recent episodes depend on the current question, so putting them here
    // would change the prefix every turn and silently kill prompt caching — the
    // cache metrics were flat because of exactly this. The dynamic block is
    // built by chatStream and injected next to the user turn instead.
    let memorySummary: string | undefined;
    try {
      const recalled = await retrieveMemory({ query });
      memorySummary = recalled.staticText;
    } catch (error) {
      console.warn('[museAgent] memory recall failed', error);
    }

    // Goals must come from the database: an empty placeholder made the agent
    // believe the user had no commitments and skip progress nudges entirely.
    const activeGoals = await activeGoalsSummary();

    // The filled profile is stable, so it belongs in the prefix. The
    // "may ask one question this turn" nudge is not: `askable[0]` changes with
    // the topic, and a line that flips between turns is enough to invalidate
    // the whole cached prefix. It is rendered into the dynamic block instead.
    let userProfile: string | undefined;
    try {
      const profile = await buildProfileSummary(query);
      userProfile = buildProfileStaticPrompt(profile);
    } catch (error) {
      console.warn('[museAgent] profile summary failed', error);
    }

    // Only stable, non-volatile fields feed the cached prefix.
    return buildStaticSystemPrompt({
      agentName: live?.agentName,
      toneProfile: live?.toneProfile,
      verbosityLevel: live?.verbosityLevel,
      memorySummary,
      activeGoals,
      userProfile,
    });
  },
  model: defaultModel,
  tools: {
    ...(await getAioSandboxTools()),
    ...uiTools,
    ...deviceTools,
    // DeepSeek web search: the only way the agent sees anything newer than its
    // training data. Always mounted; the tool returns an honest
    // "not configured" note when no key is set rather than hallucinating.
    web_search: webSearchTool,
    // Location & local life (Amap): reverse geocode, nearby POI, routes, weather.
    ...locationTools,
    // Trip planning goes to a dedicated agent: it is a multi-step sequence
    // (resolve → per-leg traffic → leave-by → alarm) and should not consume the
    // main conversation's turns.
    ...tripTools,
  },
  knowledge: personalKnowledge,
  scopes: [PERSONAL_SCOPE],
  memory,
});
