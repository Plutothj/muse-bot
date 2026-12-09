import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';

import { loadPlanState, savePlanState } from '../../storage/parallelPlans.js';
import { pushToClients } from '../../services/serverPush.js';
import { guardFor } from '../../services/loopGuard.js';
import { withSubAgentContext } from '../../services/subAgentContext.js';
import { LANE_MAX_STEPS, type ParallelPlanState, type PlanAgent } from '../../services/parallelPlan.js';

/**
 * Multi-lane plan runtime.
 *
 * ## What stays where
 *
 * - **Engine (mastra.db)**: per-lane step state, so a run interrupted by a
 *   deploy resumes instead of restarting every lane.
 * - **Business DB (`parallel_plan_runs`)**: the index and the latest
 *   `ParallelPlanState`, which is what a reconnecting phone re-renders.
 * - **`deviceHub` screen mutex**: unchanged and mandatory. `android` lanes drive
 *   a real screen; `device.android_phone_use` is already serialized inside the
 *   hub, so two lanes can never tap the same UI at once. The lane step calls the
 *   sub-agent, and the sub-agent's device calls queue there — no second lock is
 *   introduced here, because a lock at this layer would not cover a device call
 *   made by any other path.
 *
 * ## Wire compatibility
 *
 * Lane transitions push the same `data-parallel-plan` part the client already
 * renders. Nothing about the card protocol changes, so this is a drop-in swap.
 */

export const PARALLEL_PLAN_WORKFLOW_NAME = 'parallelPlanWorkflow';

/** Per-plan lane cap from the spec: at most 4 lanes at once. */
export const MAX_LANES_PER_PLAN = 4;

const laneSchema = z.object({
  planId: z.string(),
  threadId: z.string(),
  goalSummary: z.string(),
  taskId: z.string(),
  title: z.string(),
  assignedAgent: z.enum(['research', 'builder', 'finance', 'android']),
  prompt: z.string(),
});

const laneResultSchema = z.object({
  taskId: z.string(),
  ok: z.boolean(),
  text: z.string(),
  error: z.string().optional(),
});

const AGENT_IDS: Record<PlanAgent, string> = {
  research: 'researchSubAgent',
  builder: 'builderSubAgent',
  finance: 'financeSubAgent',
  android: 'androidSubAgent',
};

/** Applies one lane's status change and re-emits the card. */
async function emitTaskUpdate(
  planId: string,
  taskId: string,
  patch: Partial<ParallelPlanState['tasks'][number]>,
): Promise<void> {
  const state = await loadPlanState(planId);
  if (!state) return;

  const tasks = state.tasks.map((task) => {
    if (task.taskId !== taskId) return task;

    // Cancellation is terminal. Without this guard a lane that was aborted a
    // moment ago still writes `failed` (or a late `done`) and the card flips
    // back to "running/finished" after the user pressed stop.
    if (task.status === 'cancelled') return task;

    return { ...task, ...patch };
  });
  const next: ParallelPlanState = { ...state, tasks, updatedAt: new Date().toISOString() };
  await savePlanState(next);

  pushToClients({
    type: 'thread_message',
    threadId: next.threadId,
    messageId: `${next.planId}-update`,
    parts: [{ type: 'data-parallel-plan', id: next.planId, data: next }],
    createdAt: next.updatedAt,
  });
}

const runLane = createStep({
  id: 'run-plan-lane',
  inputSchema: laneSchema,
  outputSchema: laneResultSchema,
  execute: async ({ inputData, abortSignal }) => {
    const startedAt = Date.now();
    // A cancel that landed while this lane was queued must not start it: the
    // user already said stop, so spending tokens now is pure waste.
    if (abortSignal?.aborted) {
      await emitTaskUpdate(inputData.planId, inputData.taskId, {
        status: 'cancelled',
        progressText: '已被用户终止',
      });
      return { taskId: inputData.taskId, ok: false, text: '', error: 'PLAN_CANCELLED' };
    }

    await emitTaskUpdate(inputData.planId, inputData.taskId, {
      status: 'running',
      progressText: '开始处理…',
    });

    try {
      const { mastra } = (await import('../index.js')) as unknown as {
        mastra: {
          getAgent: (id: string) => {
            generate: (input: string, options: unknown) => Promise<{ text?: string }>;
          };
        };
      };
      const agent = mastra.getAgent(AGENT_IDS[inputData.assignedAgent]);

      // Independent lanes only: a plan with `dependsOn` is routed to the legacy
      // scheduler in `runPlan`, because `.foreach` has no dependency edges.
      const lanePrompt = withSubAgentContext(inputData.prompt);

      // Same guard as a chat turn: an identical repeated call is blocked before
      // it executes, so a spinning lane cannot burn the whole budget.
      const guard = guardFor(`${inputData.planId}:${inputData.taskId}`);
      if (guard.beforeToolCall(inputData.assignedAgent, lanePrompt).blocked) {
        throw new Error('重复调用被拦截');
      }

      const result = await agent.generate(lanePrompt, {
        // Sub-agents have no Memory instance; thread/resource only warned.
        maxSteps: LANE_MAX_STEPS[inputData.assignedAgent],
        // Wiring the engine's signal through is what makes cancel real: without
        // it the workflow reports `canceled` while the model keeps generating.
        abortSignal,
      } as never);

      const text = String(result.text ?? '').trim();
      await emitTaskUpdate(inputData.planId, inputData.taskId, {
        status: 'done',
        progressText: text.slice(0, 120) || '已完成',
        durationMs: Date.now() - startedAt,
      });
      return { taskId: inputData.taskId, ok: true, text };
    } catch (error) {
      const aborted = Boolean(abortSignal?.aborted);
      const message = aborted
        ? '已被用户终止'
        : error instanceof Error
          ? error.message
          : '子任务失败';
      await emitTaskUpdate(inputData.planId, inputData.taskId, {
        status: aborted ? 'cancelled' : 'failed',
        progressText: message,
        error: aborted ? undefined : message,
        durationMs: Date.now() - startedAt,
      });
      return { taskId: inputData.taskId, ok: false, text: '', error: aborted ? 'PLAN_CANCELLED' : message };
    }
  },
});

export const parallelPlanWorkflow = createWorkflow({
  id: 'parallel-plan-workflow',
  // The workflow input *is* the lane array: `foreach` needs the previous value
  // to be an array, and starting with it avoids a pointless one-to-many step.
  inputSchema: z.array(laneSchema),
  outputSchema: z.array(laneResultSchema),
})
  // `foreach` with a concurrency cap is the native form of "fan out across
  // lanes, at most N at a time". `parallel()` would ignore the cap.
  .foreach(runLane, { concurrency: MAX_LANES_PER_PLAN })
  .commit();
