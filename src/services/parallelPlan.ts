import { randomUUID } from 'node:crypto';

import { pushToClients } from './serverPush.js';
import { finishRun, registerRun } from './runRegistry.js';
import { guardFor, releaseGuard, type RunLoopGuard } from './loopGuard.js';

/**
 * Parallel plan orchestration.
 *
 * The supervisor agent hands us independent lanes; we run them concurrently,
 * streaming a `data-parallel-plan` part on every state change so the phone can
 * render one compact card with expandable swimlanes instead of N cards.
 *
 * Android lanes are additionally serialized by the device hub's screen mutex,
 * because two agents driving the same screen would fight.
 *
 * Why not Mastra's native `agents:` delegation (@mastra/core@1.8.0+)?
 * That mechanism is a *sequential* hand-off: the supervisor delegates to one
 * subagent, awaits it, then continues. Two requirements here sit outside it:
 *
 *   1. true concurrency — an Android lane can run while a research lane browses
 *      — with a global lane cap so a fan-out cannot spawn the whole fleet;
 *   2. one aggregated plan card whose per-lane status streams live.
 *
 * If a future flow is a single chain rather than a fan-out, prefer the built-in
 * `agents: { … }` option on the parent agent instead of this module.
 */

export type PlanStepStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'done'
  | 'failed'
  | 'cancelled';

export type PlanAgent = 'research' | 'builder' | 'finance' | 'android';

export type PlanTaskNode = {
  taskId: string;
  title: string;
  assignedAgent: PlanAgent;
  status: PlanStepStatus;
  dependsOn?: string[];
  progressText?: string;
  durationMs?: number;
  artifactId?: string;
  error?: string;
};

export type ParallelPlanState = {
  planId: string;
  threadId: string;
  goalSummary: string;
  tasks: PlanTaskNode[];
  updatedAt: string;
};

export type PlanInput = {
  goalSummary: string;
  tasks: Array<{
    title: string;
    assignedAgent: PlanAgent;
    prompt: string;
    dependsOn?: string[];
  }>;
};

type PlanTaskWithPrompt = PlanTaskNode & { prompt: string };

type PlanEntry = {
  state: ParallelPlanState;
  prompts: Map<string, string>;
  /** Per-task abort handles, so cancel stops the agents instead of relabelling. */
  controllers: Map<string, AbortController>;
  cancelled: boolean;
};

const plans = new Map<string, PlanEntry>();

/** Per-plan lane cap (spec: <= 4) and process-wide cap (spec: <= 5). */
const MAX_LANES_PER_PLAN = 4;
const MAX_GLOBAL_LANES = 5;

/** Staged rollout switch; see the migration notes in the commit log. */
const USE_NATIVE_ENGINE = process.env.MASTRA_WORKFLOW_PARALLEL === 'true';

/**
 * Runs a plan on the native engine.
 *
 * The card protocol is unchanged: lane steps load the latest
 * `ParallelPlanState`, patch their own task, and push the same
 * `data-parallel-plan` part. What changes is who owns progress — the engine
 * snapshots each lane into mastra.db, so an interrupted run resumes instead of
 * restarting every lane.
 */
async function runPlanOnEngine(
  plan: { state: ParallelPlanState; prompts: Map<string, string> },
  emit?: PlanEmitter,
): Promise<ParallelPlanState> {
  const { state, prompts } = plan;
  const { savePlanState } = await import('../storage/parallelPlans.js');
  const { loadPlanState } = await import('../storage/parallelPlans.js');

  // Persist the initial snapshot first: lane steps read it back rather than
  // carrying the whole state through the engine's payload.
  await savePlanState(state);

  const run = registerRun({
    threadId: state.threadId,
    tier: 'heavy',
    label: `计划：${state.goalSummary.slice(0, 40)}`,
  });

  const lanes = state.tasks.map((task) => ({
    planId: state.planId,
    threadId: state.threadId,
    goalSummary: state.goalSummary,
    taskId: task.taskId,
    title: task.title,
    assignedAgent: task.assignedAgent,
    prompt: prompts.get(task.taskId) ?? task.title,
  }));

  try {
    const { mastra } = await import('../mastra/index.js');
    const engine = mastra.getWorkflow('parallelPlanWorkflow') as unknown as {
      createRun: (options: { runId: string }) => Promise<{ start: (args: unknown) => Promise<unknown> }>;
    };
    const engineRunId = `planrun-${state.planId}`;
    const engineRun = await engine.createRun({ runId: engineRunId });
    await engineRun.start({ inputData: lanes });

    await savePlanState(state, { mastraRunId: engineRunId, status: 'done' });
  } catch (error) {
    console.warn('[parallelPlan] native run failed', error);
    await savePlanState(state, { status: 'failed' });
  } finally {
    finishRun(run.runId);
  }

  // Final state comes from the DB, which lane steps have been patching.
  const finalState = await loadPlanState(state.planId);
  const resolved = finalState ?? state;
  if (emit) await emit(resolved);
  return resolved;
}

/** Runs `worker` over `items` with at most `limit` in flight. */
async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const size = Math.max(1, Math.min(limit, queue.length));
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (;;) {
        const next = queue.shift();
        if (next === undefined) return;
        await worker(next);
      }
    }),
  );
}

let globalLanesInUse = 0;

const AGENT_IDS: Record<PlanAgent, string> = {
  research: 'researchSubAgent',
  builder: 'builderSubAgent',
  finance: 'financeSubAgent',
  android: 'androidSubAgent',
};

export function planFromInput(input: PlanInput, threadId: string): {
  state: ParallelPlanState;
  prompts: Map<string, string>;
} {
  const planId = `plan-${randomUUID()}`;
  const tasks: PlanTaskNode[] = input.tasks.map((task, index) => ({
    taskId: `task-${index + 1}`,
    title: task.title,
    assignedAgent: task.assignedAgent,
    status: 'pending',
    dependsOn: task.dependsOn,
  }));
  return {
    state: { planId, threadId, goalSummary: input.goalSummary, tasks, updatedAt: new Date().toISOString() },
    prompts: new Map(input.tasks.map((task, index) => [`task-${index + 1}`, task.prompt])),
  };
}

export type PlanEmitter = (state: ParallelPlanState) => Promise<void> | void;

function snapshot(planId: string): ParallelPlanState | null {
  const entry = plans.get(planId);
  if (!entry) return null;
  return { ...entry.state, tasks: entry.state.tasks.map((task) => ({ ...task })) };
}

/**
 * Runs one plan. `emit` streams the current state; when omitted the plan is
 * still pushed over the user channel so a background run stays visible.
 */
export async function runPlan(
  plan: { state: ParallelPlanState; prompts: Map<string, string> },
  emit?: PlanEmitter,
): Promise<ParallelPlanState> {
  // Staged rollout: the native engine is opt-in so a regression in lane
  // orchestration can be rolled back by flipping one env var, without a deploy.
  if (USE_NATIVE_ENGINE) {
    return runPlanOnEngine(plan, emit);
  }

  const entry: PlanEntry = {
    state: plan.state,
    prompts: plan.prompts,
    controllers: new Map(),
    cancelled: false,
  };
  plans.set(plan.state.planId, entry);

  // A plan is a real run: it must appear in /v1/runs (so the phone's activity
  // console can stop it) and it must obey the same loop guard as a chat turn.
  // Without this, `/v1/runs` only ever listed chat turns and the emergency stop
  // could not reach sub-agents.
  const planTier = 'heavy' as const;
  const run = registerRun({
    threadId: plan.state.threadId,
    tier: planTier,
    label: `计划：${plan.state.goalSummary.slice(0, 40)}`,
  });
  const guard: RunLoopGuard = guardFor(run.runId);

  const publish = async () => {
    entry.state.updatedAt = new Date().toISOString();
    const current = snapshot(entry.state.planId);
    if (!current) return;
    if (emit) await emit(current);
    pushToClients({
      type: 'thread_message',
      threadId: current.threadId,
      messageId: `${current.planId}-update`,
      parts: [{ type: 'data-parallel-plan', id: current.planId, data: current }],
      createdAt: current.updatedAt,
    });
  };

  const { mastra } = await import('../mastra/index.js');

  const byId = new Map(entry.state.tasks.map((task) => [task.taskId, task]));
  const remaining = new Set(byId.keys());

  const runTask = async (task: PlanTaskNode): Promise<void> => {
    // A cancel that landed while this task was queued must not start it.
    if (entry.cancelled) {
      task.status = 'cancelled';
      task.progressText = '已被用户终止';
      return;
    }

    const startedAt = Date.now();
    task.status = 'running';
    task.progressText = '开始处理…';
    const controller = new AbortController();
    entry.controllers.set(task.taskId, controller);
    await publish();

    try {
      // Same guard as chat: an identical repeated tool call is blocked before it
      // executes, so a spinning lane cannot burn the whole step budget.
      if (guard.beforeToolCall(task.assignedAgent, entry.prompts.get(task.taskId) ?? '').blocked) {
        task.status = 'failed';
        task.progressText = '重复调用被拦截';
        return;
      }
      const agent = (
        mastra as unknown as { getAgent: (id: string) => { generate: (input: string, options: unknown) => Promise<{ text?: string }> } }
      ).getAgent(AGENT_IDS[task.assignedAgent]);
      globalLanesInUse += 1;
      try {
        const result = await agent.generate(entry.prompts.get(task.taskId) ?? task.title, {
          memory: { thread: entry.state.threadId, resource: 'owner' },
          abortSignal: controller.signal,
        } as never);
        // The agent may resolve normally right as the abort lands.
        if (controller.signal.aborted) throw new Error('CANCELLED');
        task.status = 'done';
        task.progressText = String(result.text ?? '').slice(0, 120) || '已完成';
      } finally {
        globalLanesInUse = Math.max(0, globalLanesInUse - 1);
      }
      task.durationMs = Date.now() - startedAt;
    } catch (error) {
      const aborted = controller.signal.aborted || entry.cancelled;
      task.status = aborted ? 'cancelled' : 'failed';
      task.progressText = aborted
        ? '已被用户终止'
        : error instanceof Error
          ? error.message
          : '子任务失败';
      if (!aborted) task.error = task.progressText;
      task.durationMs = Date.now() - startedAt;
    } finally {
      entry.controllers.delete(task.taskId);
    }
    await publish();
  };

  while (remaining.size > 0) {
    // A cancel can land between waves; stop before scheduling more work.
    if (entry.cancelled) {
      for (const id of remaining) {
        const task = byId.get(id)!;
        task.status = 'cancelled';
        task.progressText = '已被用户终止';
      }
      remaining.clear();
      break;
    }

    // Only start tasks whose dependencies are all done.
    const ready = [...remaining]
      .map((id) => byId.get(id)!)
      .filter((task) => (task.dependsOn ?? []).every((dep) => byId.get(dep)?.status === 'done'));
    const blocked = [...remaining]
      .map((id) => byId.get(id)!)
      .filter((task) => (task.dependsOn ?? []).some((dep) => byId.get(dep)?.status === 'failed'));

    if (ready.length === 0) {
      for (const task of blocked) {
        task.status = 'cancelled';
        task.progressText = '前置任务失败，已跳过';
        remaining.delete(task.taskId);
      }
      if (blocked.length === 0 && remaining.size > 0) {
        // Defensive: cyclic dependency would otherwise loop forever.
        for (const id of remaining) {
          const task = byId.get(id)!;
          task.status = 'cancelled';
          task.progressText = '依赖关系无法满足';
        }
        remaining.clear();
      }
      await publish();
      continue;
    }

    // Lane caps: at most MAX_LANES_PER_PLAN start per wave, and never more than
    // MAX_GLOBAL_LANES sub-agents in flight across every plan in the process.
    const laneLimit = Math.max(
      1,
      Math.min(MAX_LANES_PER_PLAN, MAX_GLOBAL_LANES - globalLanesInUse),
    );
    const wave = ready.slice(0, laneLimit);
    for (const task of wave) remaining.delete(task.taskId);

    await mapWithConcurrency(wave, laneLimit, runTask);
  }

  await publish();
  finishRun(run.runId);
  releaseGuard(run.runId);
  return snapshot(entry.state.planId) ?? entry.state;
}

export function getPlan(planId: string): ParallelPlanState | null {
  return snapshot(planId);
}

/**
 * Starts a plan in the background and returns its initial state immediately so
 * the tool can render the card without blocking the chat stream. Progress
 * arrives as `data-parallel-plan` updates on the same channel.
 */
export function publishParallelPlan(plan: {
  state: ParallelPlanState;
  prompts: Map<string, string>;
}): ParallelPlanState {
  void runPlan(plan).catch((error) => console.warn('[parallelPlan] run failed', error));
  return plan.state;
}

export function cancelPlan(planId: string): ParallelPlanState | null {
  const entry = plans.get(planId);
  if (!entry) return null;
  entry.cancelled = true;
  // Abort the in-flight sub-agents; relabelling alone let them keep running and
  // then overwrite their status back to `done` when they finished.
  for (const controller of entry.controllers.values()) {
    controller.abort(new Error('PLAN_CANCELLED'));
  }
  entry.controllers.clear();
  for (const task of entry.state.tasks) {
    if (task.status === 'pending' || task.status === 'running') {
      task.status = 'cancelled';
      task.progressText = '已被用户终止';
    }
  }
  entry.state.updatedAt = new Date().toISOString();
  const next = snapshot(planId);
  if (next) {
    pushToClients({
      type: 'thread_message',
      threadId: next.threadId,
      messageId: `${next.planId}-update`,
      parts: [{ type: 'data-parallel-plan', id: next.planId, data: next }],
      createdAt: next.updatedAt,
    });
  }
  return next;
}
