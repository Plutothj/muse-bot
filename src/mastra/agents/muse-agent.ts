import { Agent } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';

import { defaultModel } from '../config.js';
import { personalKnowledge, PERSONAL_SCOPE } from '../knowledge.js';
import { getAioSandboxTools } from '../mcp/aio-sandbox.js';
import { buildMuseSystemPrompt, type MusePromptContext } from '../prompts/systemPrompt.js';
import { retrieveMemory } from '../../services/memoryRetriever.js';
import { deviceTools } from '../tools/deviceTools.js';
import { uiTools } from '../tools/uiTools.js';

/**
 * The supervisor the chat endpoint talks to.
 *
 * It owns intent understanding, the plan, approvals and the final report; heavy
 * work is delegated to sub-agents via `dispatch_parallel_plan` so the main turn
 * stays responsive.
 */
export const museAgent = new Agent({
  id: 'muse-agent',
  name: 'Muse Agent',
  instructions: async ({ requestContext }) => {
    const ctx = requestContext as unknown as { get?: (key: string) => unknown };
    const live = ctx?.get?.('museContext') as Partial<MusePromptContext> | undefined;
    const query = ctx?.get?.('memoryQuery') as string | undefined;

    // L2 core profile + relevance recall replaces the static placeholder. It is
    // awaited here (not per-turn in the route) so sub-agents and workflows get
    // the same memory without duplicating the assembly logic.
    let memorySummary: string | undefined;
    let activeGoals: string | undefined;
    try {
      const recalled = await retrieveMemory({ query });
      memorySummary = recalled.text;
    } catch (error) {
      console.warn('[museAgent] memory recall failed', error);
    }

    return buildMuseSystemPrompt({ ...live, memorySummary, activeGoals });
  },
  model: defaultModel,
  tools: {
    ...(await getAioSandboxTools()),
    ...uiTools,
    ...deviceTools,
  },
  knowledge: personalKnowledge,
  scopes: [PERSONAL_SCOPE],
  memory: new Memory(),
});
