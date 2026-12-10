import { Agent } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';
import { ModelRouterEmbeddingModel } from '@mastra/core/llm';
import { LibSQLStore, LibSQLVector } from '@mastra/libsql';
import { ToolCallFilter } from '@mastra/core/processors';

import { defaultModel, fastModel } from '../config.js';
import { personalKnowledge, PERSONAL_SCOPE } from '../knowledge.js';
import { getSupervisorSandboxTools } from '../mcp/aio-sandbox.js';
import { buildStaticSystemPrompt, type MusePromptContext } from '../prompts/systemPrompt.js';
import { retrieveMemory } from '../../services/memoryRetriever.js';
import { activeGoalsSummary } from '../../services/goalContext.js';
import { buildProfileStaticPrompt, buildProfileSummary } from '../../services/userProfile.js';
import { PROFILE_TEMPLATE_LABELS } from '../../services/profileMarkdown.js';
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
 * `storage` is NOT optional in practice: without it the conversation history and
 * every observation live in process memory only, so a restart (`tsx watch`, a
 * deploy, a crash) silently erases months of context and the agent re-greets the
 * user as a stranger. The store is the same LibSQL database the rest of the app
 * uses, so this also keeps memory next to `chat_messages` instead of in a
 * second, invisible database.
 *
 * The Observer/Reflector run on the fast tier: summarizing is mechanical work
 * and should never cost frontier prices.
 */
const memoryUrl = process.env.TURSO_DATABASE_URL ?? 'file:./mastra.db';
const memoryAuthToken = process.env.TURSO_AUTH_TOKEN;

/**
 * Embedding model shared by conversation recall and fact recall.
 *
 * Both must use the SAME model: vectors from different models are not
 * comparable, and mixing them silently produces confident nonsense. Defined
 * once here and imported by `memoryRetriever` for that reason.
 */
export const MEMORY_EMBEDDING_MODEL =
  process.env.KNOWLEDGE_EMBEDDING_MODEL ?? 'tencent-tokenhub/kinfra-text-embedding-4b';

export const memoryEmbedder = new ModelRouterEmbeddingModel(MEMORY_EMBEDDING_MODEL);

const memory = new Memory({
  storage: new LibSQLStore({
    id: 'muse-agent-memory',
    url: memoryUrl,
    authToken: memoryAuthToken,
  }),
  /**
   * Vector store for Mastra's own semantic recall.
   *
   * Same file as `storage` so a message and its embedding can never be split
   * across two databases by a partial write.
   */
  vector: new LibSQLVector({
    id: 'muse-agent-vector',
    url: memoryUrl,
    authToken: memoryAuthToken,
  }),
  embedder: memoryEmbedder,
  options: {
    /**
     * Semantic recall over conversation messages — Mastra's built-in, enabled
     * rather than reimplemented.
     *
     * `topK: 4` with `messageRange: 1` keeps the injected block small: the point
     * is to recover "we decided X three weeks ago", not to replay the archive.
     * `scope: 'resource'` searches every thread of this user, which is what makes
     * a detail from a side conversation available in the main one.
     *
     * This is NOT the same thing as `memoryRetriever`: that one scores our
     * `memory_facts` rows, which Mastra has no visibility into. The two are
     * complementary — this recalls what was *said*, that recalls what was
     * *concluded*.
     */
    semanticRecall: {
      topK: 4,
      messageRange: 1,
      scope: 'resource',
    },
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
    /**
     * Persistent user facts, managed by Mastra.
     *
     * This replaces the hand-rolled `memory_facts` extraction pipeline: the
     * agent updates this block itself through a built-in tool, and the template
     * doubles as the extraction schema (Mastra prompts the model with it).
     *
     * `resource` scope is correct here: the profile is about the *user*, not
     * this one thread, so it must survive across conversations.
     */
    workingMemory: {
      enabled: true,
      scope: 'resource',
      template: `# 用户画像
${Object.values(PROFILE_TEMPLATE_LABELS).map((label) => `- **${label}**:`).join('\n')}
- **其他长期偏好**:

# 注意事项
- 记录用户亲口说过的事实；明确标注为设备活动记录的运动规律可保留来源，不推测其他画像。
- 可选画像随自然沟通逐渐了解，未知留空，不连续盘问，不从使用记录推断家庭、疾病或身份。
- 生日、纪念日交给 important_date 事实管理，不从年龄推生日、不把农历当公历，不在画像里复制提醒日期。
- 起床时间与就寝时间是两个独立条目，绝不合并成“作息”。
- 身高、体重、性别、年龄属于敏感信息，不要主动对外提及。
- 不记录密码、验证码、银行卡、身份证、API 密钥。
- 用户说"忘掉"时，把对应条目清空，不要保留痕迹。
`,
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
    // Read-only sandbox views only. The other 25 tools (bash, code exec, file
    // writes, the whole browser driver) stay with the sub-agents — the
    // supervisor delegates instead of doing, which also keeps ~25 tool schemas
    // out of every turn.
    ...(await getSupervisorSandboxTools()),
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
  /**
   * Old tool calls/results are dropped from the prompt, not from storage.
   *
   * This is Mastra's own `ToolCallFilter`: it runs at the prompt stage, so the
   * stored messages and the UI history keep everything, and it always removes a
   * call together with its result (a dangling half-pair is a provider error).
   * `filterAfterToolSteps: 2` keeps the two most recent tool-producing steps —
   * the agent needs those to act on what it just learned.
   */
  inputProcessors: [
    new ToolCallFilter({ filterAfterToolSteps: 2, preserveModelOutput: true }) as never,
  ],
});
