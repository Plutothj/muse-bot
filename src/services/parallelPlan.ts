import { randomUUID } from 'node:crypto';

import { pushToClients } from './serverPush.js';

/**
 * Parallel plan orchestration.
 *
 * The supervisor agent hands us independent lanes; we run them concurrently,
 * streaming a `data-parallel-plan` part on every state change so the phone can
 * render one compact card with expandable swimlanes instead of N cards.
 *
 * Android lanes are additionally serialized by the device hub's screen mutex,
 * because two agents driving the same screen would fight.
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

const plans = new Map<string, { state: ParallelPlanState; prompts: Map<string, string> }>();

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
  const entry = { state: plan.state, prompts: plan.prompts };
  plans.set(plan.state.planId, entry);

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
    const startedAt = Date.now();
    task.status = 'running';
    task.progressText = '开始处理…';
    await publish();

    try {
      const agent = (
        mastra as unknown as { getAgent: (id: string) => { generate: (input: string, options: unknown) => Promise<{ text?: string }> } }
      ).getAgent(AGENT_IDS[task.assignedAgent]);
      const result = await agent.generate(entry.prompts.get(task.taskId) ?? task.title, {
        memory: { thread: entry.state.threadId, resource: 'owner' },
      } as never);
      task.status = 'done';
      task.progressText = String(result.text ?? '').slice(0, 120) || '已完成';
      task.durationMs = Date.now() - startedAt;
    } catch (error) {
      task.status = 'failed';
      task.error = error instanceof Error ? error.message : '子任务失败';
      task.progressText = task.error;
      task.durationMs = Date.now() - startedAt;
    }
    await publish();
  };

  while (remaining.size > 0) {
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

    await Promise.all(
      ready.map(async (task) => {
        remaining.delete(task.taskId);
        await runTask(task);
      }),
    );
  }

  await publish();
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
  for (const task of entry.state.tasks) {
    if (task.status === 'pending' || task.status === 'running') {
      task.status = 'cancelled';
      task.progressText = '已被用户终止';
    }
  }
  entry.state.updatedAt = new Date().toISOString();
  return snapshot(planId);
}
