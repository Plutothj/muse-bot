import { Agent } from '@mastra/core/agent';
import { z } from 'zod';

import { routerModel } from '../config.js';

/**
 * Stateless classifier agent.
 *
 * The router must NOT reuse `museAgent`: that agent now runs Observational
 * Memory, which requires a threadId in the request context, so classifying
 * there threw on every call and silently degraded to `standard`. A dedicated
 * agent with no memory and no tools keeps routing cheap and side-effect free.
 *
 * ## Why not Mastra's built-in `ModelSelectionProcessor`?
 *
 * Checked and rejected — don't "simplify" this away without re-checking:
 *
 *   - Its `model` option requires a `DecisionModelV4` / `EvaluationModelV4`.
 *     A `'provider/model'` string is explicitly unsupported, and this deployment
 *     routes third-party OpenAI-compatible models, which don't expose that
 *     interface. Adapting one would be more custom code than this agent.
 *   - It only swaps the model. This router must also return a step/token budget
 *     (`TIER_LIMITS` needs `maxSteps`) and the `suggestPlan` flag the chat route
 *     uses to decide whether to hint at parallel dispatch.
 *
 * If the provider constraint is ever solved upstream, revisit: `choices` +
 * `onDecision` would replace most of `services/intentRouter.ts`.
 */
export const intentRouterSchema = z.object({
  tier: z.enum(['fast', 'standard', 'heavy', 'android']),
  suggestPlan: z.boolean(),
  reason: z.string(),
});

export type IntentRouterOutput = z.infer<typeof intentRouterSchema>;

const ROUTER_INSTRUCTIONS = `你是 Muse 的意图路由器。阅读用户这一句话，判断这一轮该用哪一档算力。只输出 JSON，不要解释、不要调用任何工具。

档位定义：
- "fast"：寒暄、情绪表达、确认与追问、纯常识问答。一句话就能答完，不需要任何工具。
- "standard"：普通请求，需要 1 个工具或一步简单操作（查天气、查快递、改写一段话、解释概念）。
- "heavy"：需要多步推理或多个独立子任务（调研比价、行程规划、写长报告、做预算表、同时处理好几个互不相关的事）。
- "android"：需要操作手机本身（读写日历、设闹钟、查联系人、回复通知、无障碍点按 App）。

suggestPlan：仅当任务能拆成 2 条以上互不依赖的分支时 true，其余 false。单线程任务一律 false。
reason：不超过 20 字的中文理由，说明为何选这一档。`;

export const intentRouterAgent = new Agent({
  id: 'intent-router-agent',
  name: 'Intent Router',
  description: 'Classifies a user turn into a compute tier. No memory, no tools, cheap model.',
  instructions: ROUTER_INSTRUCTIONS,
  model: routerModel,
});
