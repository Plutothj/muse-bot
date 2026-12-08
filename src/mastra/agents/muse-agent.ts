import { Agent } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';
import { getAioSandboxTools } from '../mcp/aio-sandbox.js';
import { defaultModel } from '../config.js';
import { personalKnowledge, PERSONAL_SCOPE } from '../knowledge.js';
import { buildMuseSystemPrompt, type MusePromptContext } from '../prompts/systemPrompt.js';

export const museAgent = new Agent({
  id: 'muse-agent',
  name: 'Muse Agent',
  instructions: ({ requestContext }) => {
    const live = (requestContext as unknown as { get?: (key: string) => unknown })?.get?.(
      'museContext',
    ) as Partial<MusePromptContext> | undefined;
    return buildMuseSystemPrompt(live);
  },
  model: defaultModel,
  tools: await getAioSandboxTools(),
  knowledge: personalKnowledge,
  scopes: [PERSONAL_SCOPE],
  memory: new Memory(),
});
