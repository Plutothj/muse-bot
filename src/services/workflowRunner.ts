import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';

import { defaultModel } from '../mastra/config.js';

import {
  bumpWorkflowOutcome,
  clearRunApproval,
  createWorkflow,
  findSuspendedRunByApproval,
  getWorkflow,
  getWorkflowRun,
  listWorkflowRuns,
  listWorkflows,
  recordWorkflowRun,
  setWorkflowEnabled,
} from '../storage/workflows.js';
import type {
  WorkflowDefinition,
  WorkflowOutputSurface,
  WorkflowRecord,
  WorkflowRunRecord,
  WorkflowStatus,
  WorkflowTrigger,
} from '../types/spaces.js';
import { pushToClients } from './serverPush.js';
import { deliverToUser } from '../ws/deviceHub.js';
import { beginBackgroundTask, endBackgroundTask } from './agentStatus.js';
import { createMessage, getFeedById, upsertFeed } from '../storage/spaces.js';
import { eq } from 'drizzle-orm';

import { db } from '../db/index.js';
import { workflowRuns as workflowRunsTable } from '../db/schema.js';
import { finishRun, getRun, registerRun, type ActiveRun } from './runRegistry.js';
import { AUTOMATION_WORKFLOW_NAME } from '../mastra/workflows/user-automation-workflow.js';

/**
 * User-authored automation runtime.
 *
 * A workflow is a small declarative chain (trigger → steps → output surface).
 * Steps run sequentially through the supervisor agent with the fast model; a
 * step flagged `requiresApproval` is only executed after the agent calls
 * `request_user_approval` and gets a yes — there is no silent write path.
 */

export type WorkflowProposal = {
  name: string;
  description: string;
  trigger: {
    type: 'cron' | 'context_event' | 'manual';
    cronExpr?: string;
    eventType?: string;
    condition?: string;
    humanLabel: string;
  };
  steps: Array<{ label: string; agentOrTool: string; requiresApproval: boolean; prompt?: string }>;
  outputSurface: 'feed' | 'chat_proactive' | 'artifact';
};

function toTrigger(input: WorkflowProposal['trigger']): WorkflowTrigger {
  if (input.type === 'cron' && input.cronExpr) {
    return { type: 'cron', cronExpr: input.cronExpr, humanLabel: input.humanLabel };
  }
  if (input.type === 'context_event' && input.eventType) {
    return {
      type: 'context_event',
      eventType: input.eventType,
      condition: input.condition,
      humanLabel: input.humanLabel,
    };
  }
  return { type: 'manual', humanLabel: input.humanLabel || '手动触发' };
}

/** Persists a proposal as a disabled workflow and returns the preview row. */
export async function createWorkflowFromProposal(input: WorkflowProposal): Promise<WorkflowRecord> {
  const id = `wf-${randomUUID()}`;
  const definition: WorkflowDefinition = {
    trigger: toTrigger(input.trigger),
    steps: input.steps.map((step, index) => ({
      stepId: `step-${index + 1}`,
      label: step.label,
      agentOrTool: step.agentOrTool,
      requiresApproval: step.requiresApproval,
      prompt: step.prompt ?? step.label,
    })),
    outputSurface: input.outputSurface as WorkflowOutputSurface,
  };
  return createWorkflow({
    id,
    name: input.name,
    description: input.description,
    definition,
    enabled: false,
  });
}

/** Staged rollout: set to 'false' to fall back to the sequential in-process loop. */
const USE_NATIVE_AUTOMATION = process.env.MASTRA_WORKFLOW_AUTOMATION !== 'false';

/** Keeps the activity console and stop control attached to the actual execution. */
async function withActiveWorkflow<T>(runId: string, name: string, execute: (run: ActiveRun) => Promise<T>): Promise<T> {
  const active = registerRun({ runId, threadId: 'main', tier: 'heavy', label: `自动化「${name}」` });
  beginBackgroundTask(runId, `自动化「${name}」`);
  try {
    return await execute(active);
  } finally {
    finishRun(runId);
    endBackgroundTask(runId);
  }
}

function userCancelled(active: ActiveRun): boolean {
  return active.controller.signal.aborted && active.controller.signal.reason instanceof Error
    && active.controller.signal.reason.message === 'USER_ABORTED';
}

/** Forward the console's abort to the durable engine, which supplies every step's signal. */
function bindCancellation(active: ActiveRun, run: { cancel: () => Promise<void> }): () => void {
  const cancel = () => { void run.cancel().catch((error) => console.warn('[workflow] cancel failed', error)); };
  active.controller.signal.addEventListener('abort', cancel, { once: true });
  if (active.controller.signal.aborted) cancel();
  return () => active.controller.signal.removeEventListener('abort', cancel);
}

/**
 * Pre-migration sequential runner, retained only as an escape hatch.
 *
 * No snapshots, no suspend: a restart loses the run and an approval cannot
 * survive it. That is acceptable for a rollback path and unacceptable as the
 * default, which is why `runWorkflow` only reaches this when
 * `MASTRA_WORKFLOW_AUTOMATION=false`.
 */
async function runWorkflowSequential(
  workflow: WorkflowRecord,
  reason: 'cron' | 'event' | 'manual' = 'manual',
  runId = `run-${randomUUID()}`,
): Promise<WorkflowRunRecord> {
  const startedAt = new Date().toISOString();
  const logs: WorkflowRunRecord['logs'] = [
    { at: startedAt, message: `触发方式：${reason}（回退模式）`, level: 'info' },
  ];
  return withActiveWorkflow(runId, workflow.name, async (active) => {
    try {
      await recordWorkflowRun({ id: runId, workflowId: workflow.id, status: 'running', logs, startedAt });
      emitRun(workflow.id, runId, 'running', logs);
      const { mastra } = (await import('../mastra/index.js')) as unknown as {
        mastra: {
          getAgent: (id: string) => { generate: (input: string, options: unknown) => Promise<{ text?: string }> };
        };
      };
      const agent = mastra.getAgent('museAgent');
      const outputs: string[] = [];
      let publishedFeedId: string | undefined;
      for (const step of workflow.steps) {
        logs.push({
          at: new Date().toISOString(),
          stepId: step.stepId,
          message: `开始：${step.label}`,
          level: 'info',
        });
        active.controller.signal.throwIfAborted();
        const requestContext = new RequestContext();
        requestContext.set('onFeedPublished', (feedId: string) => {
          if (feedId) publishedFeedId = feedId;
        });
        const result = await agent.generate(
          `你正在执行用户自定义自动化「${workflow.name}」的步骤：${step.label}。${step.prompt ?? ''}。只输出最终事实结果，不要输出步骤执行过程旁白。`,
          {
            memory: { thread: `workflow-${workflow.id}-${runId}`, resource: 'owner' },
            requestContext,
            maxSteps: 16,
            abortSignal: active.controller.signal,
          } as never,
        );
        const text = String(result.text ?? '').trim();
        if (text) outputs.push(text);
      }

      active.controller.signal.throwIfAborted();
      const outputRef = await publishOutput(workflow, outputs, { publishedFeedId });
      logs.push({ at: new Date().toISOString(), message: `完成，输出：${outputRef}`, level: 'info' });
      const finishedAt = new Date().toISOString();
      await recordWorkflowRun({
        id: runId,
        workflowId: workflow.id,
        status: 'success',
        logs,
        outputRef,
        startedAt,
        finishedAt,
      });
      await bumpWorkflowOutcome(workflow.id, true);
      emitRun(workflow.id, runId, 'success', logs);
      return {
        id: runId,
        workflowId: workflow.id,
        status: 'success',
        logs,
        outputRef,
        startedAt,
        finishedAt,
      };
    } catch (error) {
      return failRun({ workflow, runId, logs, startedAt, error, countTowardOutcome: !active.controller.signal.aborted, cancelled: userCancelled(active) });
    }
  });
}

export async function runWorkflow(input: {
  workflowId: string;
  reason?: 'cron' | 'event' | 'manual';
  runId?: string;
}): Promise<WorkflowRunRecord> {
  const workflow = await getWorkflow(input.workflowId);
  if (!workflow) throw new Error('workflow not found');

  // Rollback path. Kept deliberately small: it exists so a defect in the native
  // engine can be escaped with an env var, not as a second runtime to maintain.
  // Remove it once the native path has run clean for a week.
  if (!USE_NATIVE_AUTOMATION) return runWorkflowSequential(workflow, input.reason, input.runId);

  const runId = input.runId ?? `run-${randomUUID()}`;
  const startedAt = new Date().toISOString();
  const logs: WorkflowRunRecord['logs'] = [
    { at: startedAt, message: `触发方式：${input.reason ?? 'manual'}`, level: 'info' },
  ];

  return withActiveWorkflow(runId, workflow.name, async (active) => {
    let unbindCancellation: (() => void) | undefined;
    try {
      await recordWorkflowRun({
        id: runId,
        workflowId: workflow.id,
        status: 'running',
        logs,
        startedAt,
      });
      emitRun(workflow.id, runId, 'running', logs);

      const { mastra } = await import('../mastra/index.js');
      const engine = mastra.getWorkflow('userAutomationWorkflow');
      const engineRunId = `auto-${runId}`;
      const run = await engine.createRun({ runId: engineRunId });
      active.controller.signal.throwIfAborted();
      unbindCancellation = bindCancellation(active, run);

      const result = await run.start({
        inputData: {
          workflowId: workflow.id,
          businessRunId: runId,
          totalSteps: workflow.steps.length,
          stepIndex: 0,
          outputs: [],
        },
      });

      active.controller.signal.throwIfAborted();
      return await settleRun({
        workflow,
        runId,
        engineRunId,
        result: result as EngineResult,
        logs,
        startedAt,
      });
    } catch (error) {
      return await failRun({
        workflow,
        runId,
        logs,
        startedAt,
        error,
        // A throw here is usually a bad definition (missing agent, empty steps),
        // so it counts toward the auto-disable streak exactly like a failed step.
        countTowardOutcome: !active.controller.signal.aborted,
        cancelled: userCancelled(active),
      });
    } finally {
      unbindCancellation?.();
    }
  });
}

/**
 * Merges one engine result into the business run.
 *
 * All three terminal shapes go through here — a resumed run settles through the
 * same door as a fresh one, which is what keeps the two paths from drifting.
 */
async function settleRun(input: {
  workflow: WorkflowRecord;
  runId: string;
  engineRunId: string;
  result: EngineResult;
  logs: WorkflowRunRecord['logs'];
  startedAt: string;
  userRejected?: boolean;
}): Promise<WorkflowRunRecord> {
  const { workflow, runId, engineRunId, result, logs, startedAt } = input;

  if (result.status === 'suspended') {
    const suspended = result.suspended?.[0];
    const stepId = Array.isArray(suspended) ? String(suspended[0]) : typeof suspended === 'string' ? suspended : undefined;
    const stepPayload = stepId ? (result.steps?.[stepId]?.suspendPayload as Record<string, unknown> | undefined) : undefined;
    const approvalId = stepPayload?.approvalId ? String(stepPayload.approvalId) : null;

    logs.push({
      at: new Date().toISOString(),
      stepId,
      message: `等待审批：${String(stepPayload?.label ?? stepId ?? '步骤')}`,
      level: 'info',
    });

    await recordWorkflowRun({
      id: runId,
      workflowId: workflow.id,
      status: 'waiting_approval',
      logs,
      mastraRunId: engineRunId,
      suspendedStepId: stepId ?? null,
      workflowName: AUTOMATION_WORKFLOW_NAME,
      pendingApprovalId: approvalId,
      startedAt,
    });
    emitRun(workflow.id, runId, 'waiting_approval', logs);

    return { id: runId, workflowId: workflow.id, status: 'waiting_approval', logs, startedAt };
  }

  if (result.status !== 'success') {
    const reason =
      result.status === 'tripwire'
        ? '步骤被安全策略拦截'
        : result.error instanceof Error
          ? result.error.message
          : `执行失败（${result.status}）`;
    return await failRun({
      workflow,
      runId,
      logs,
      startedAt,
      error: new Error(reason),
      countTowardOutcome: !input.userRejected && !['canceled', 'cancelled'].includes(result.status),
      cancelled: input.userRejected || ['canceled', 'cancelled'].includes(result.status),
    });
  }

  const { outputs, publishedFeedId } = collectRunOutcome(result);
  const outputRef = await publishOutput(workflow, outputs, { publishedFeedId });
  logs.push({ at: new Date().toISOString(), message: `完成，输出：${outputRef}`, level: 'info' });

  const finishedAt = new Date().toISOString();
  await recordWorkflowRun({
    id: runId,
    workflowId: workflow.id,
    status: 'success',
    logs,
    outputRef,
    // Clear the linkage: nothing is waiting any more, and a stale approval id
    // would let a later click resume a finished run.
    pendingApprovalId: null,
    startedAt,
    finishedAt,
  });
  await bumpWorkflowOutcome(workflow.id, true);
  emitRun(workflow.id, runId, 'success', logs);

  return { id: runId, workflowId: workflow.id, status: 'success', logs, outputRef, startedAt, finishedAt };
}

/**
 * Wakes a run parked on a zero-risk interaction answer.
 *
 * Same shape as the approval path, different payload: the step's `resumeSchema`
 * receives `{ kind: 'interaction', value, displayLabel }` instead of an approval
 * decision. A workflow only reaches here when it deliberately created the
 * interaction with its own run id attached — nothing infers it.
 */
export async function resumeWorkflowForInteraction(input: {
  interactionId: string;
  value: unknown;
  displayLabel?: string;
}): Promise<WorkflowRunRecord | null> {
  const { getInteraction } = await import('../storage/interactions.js');
  const row = await getInteraction(input.interactionId);
  if (!row?.mastraRunId || !row.workflowName) return null;

  const { mastra } = await import('../mastra/index.js');
  const engine = mastra.getWorkflow(row.workflowName as never) as unknown as {
    createRun: (options: { runId: string }) => Promise<{
      resume: (args: unknown) => Promise<unknown>;
    }>;
  };

  try {
    const run = await engine.createRun({ runId: row.mastraRunId });
    await run.resume({
      step: row.suspendedStepId ?? undefined,
      resumeData: {
        kind: 'interaction',
        value: input.value,
        displayLabel: input.displayLabel,
      },
    } as never);
    // The business run this interaction belongs to is not stored on the
    // interaction row; the engine resume is the observable effect. Report the
    // interaction id so the caller can log it without inventing a run record.
    return { id: input.interactionId } as unknown as WorkflowRunRecord;
  } catch (error) {
    console.warn('[workflow] interaction resume failed', error);
    return null;
  }
}

/**
 * Wakes a run parked on an approval.
 *
 * Called by the approval route after the row is resolved. It looks the engine
 * run up in the database rather than in memory, which is the whole point: the
 * approval may be answered hours later, by a different process.
 */
export async function resumeWorkflowRun(input: {
  approvalId: string;
  approved: boolean;
  reason?: string;
}): Promise<WorkflowRunRecord | null> {
  const linked = await findSuspendedRunByApproval(input.approvalId);
  if (!linked?.mastraRunId) return null;

  const engineRunId = linked.mastraRunId;
  const workflow = await getWorkflow(linked.workflowId);
  if (!workflow) return null;

  const row = await getWorkflowRun(linked.id);
  const logs: WorkflowRunRecord['logs'] = row?.logs ?? [];
  const startedAt = row?.startedAt ?? new Date().toISOString();
  logs.push({
    at: new Date().toISOString(),
    stepId: linked.suspendedStepId ?? undefined,
    message: input.approved ? '用户已批准，继续执行' : '用户已拒绝，停止执行',
    level: 'info',
  });

  return withActiveWorkflow(linked.id, workflow.name, async (active) => {
    let unbindCancellation: (() => void) | undefined;
    try {
      await recordWorkflowRun({ id: linked.id, workflowId: workflow.id, status: 'running', logs, startedAt });
      emitRun(workflow.id, linked.id, 'running', logs);
      const { mastra } = await import('../mastra/index.js');
      // The recorded name is what routes this approval to the right engine: the
      // automation workflow and the parallel-plan workflow share this resume path.
      const engine = mastra.getWorkflow(
        (linked.workflowName ?? AUTOMATION_WORKFLOW_NAME) as never,
      ) as unknown as { createRun: (options: { runId: string }) => Promise<{ resume: (args: unknown) => Promise<unknown>; cancel: () => Promise<void> }> };
      // Reopening by id is what reattaches to the persisted snapshot.
      const run = await engine.createRun({ runId: engineRunId });
      active.controller.signal.throwIfAborted();
      unbindCancellation = bindCancellation(active, run);
      const result = await run.resume({
        step: linked.suspendedStepId ?? undefined,
        resumeData: { approved: input.approved, approvalId: input.approvalId, reason: input.reason },
      } as never);

      active.controller.signal.throwIfAborted();
      // The approval is consumed either way, so a second tap cannot replay it.
      await clearRunApproval(linked.id);

      return await settleRun({
        workflow,
        runId: linked.id,
        engineRunId,
        userRejected: !input.approved,
        result: result as EngineResult,
        logs,
        startedAt,
      });
    } catch (error) {
      await clearRunApproval(linked.id);
      return await failRun({
        workflow,
        runId: linked.id,
        logs,
        startedAt,
        error,
        // A rejected step is a user decision, not a defect: it must not push the
        // automation toward auto-disable.
        countTowardOutcome: input.approved && !active.controller.signal.aborted,
        cancelled: !input.approved || userCancelled(active),
      });
    } finally {
      unbindCancellation?.();
    }
  });
}

type EngineResult = {
  status: string;
  error?: unknown;
  suspended?: Array<[string, unknown] | string>;
  steps?: Record<string, { suspendPayload?: unknown; output?: unknown }>;
  result?: unknown;
};

/** Pulls the collected summaries and optional already-published feed id out of the finished loop state. */
function collectRunOutcome(result: EngineResult): { outputs: string[]; publishedFeedId?: string } {
  const raw = result.result as { outputs?: unknown; publishedFeedId?: unknown } | undefined;
  const outputs = Array.isArray(raw?.outputs) ? raw!.outputs : [];
  const publishedFeedId =
    typeof raw?.publishedFeedId === 'string' && raw.publishedFeedId.trim()
      ? raw.publishedFeedId.trim()
      : undefined;
  return {
    outputs: outputs.map((entry) => String(entry ?? '').trim()).filter(Boolean),
    publishedFeedId,
  };
}

const PROCESS_META_LINE =
  /^(?:第\s*\d+\s*步(?:完成|开始)|我来检索|检索完成|筛选完成|已过滤|以下为|以下是|简报已发布|Feed\s*ID[:：]|本轮检索|注[:：]\s*因\s*Feed|标题[:：]|内容[:：]|篇幅[:：])/i;

/** Deterministic fallback that strips step-by-step agent narration before publishing to Feed. */
export function sanitizeBriefingBullets(rawBullets: string[]): string[] {
  const cleaned: string[] = [];
  for (const block of rawBullets) {
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !PROCESS_META_LINE.test(line.replace(/^[•\-*]\s*/, '')));
    const joined = lines.join('\n').trim();
    if (joined) cleaned.push(joined);
  }
  return cleaned;
}

const briefingFormatterOutputSchema = z.object({
  title: z.string().optional(),
  summaryBullets: z.array(z.string()).min(1).max(12),
});

const briefingFormatterAgent = new Agent({
  id: 'muse-workflow-briefing-formatter',
  name: 'Muse Workflow Briefing Formatter',
  description: 'Distills multi-step automation outputs into clean reader-facing Feed briefing bullets.',
  instructions: `你是 Muse 的简报主编。你的任务是把自动化工作流各步骤产出的原始素材，提炼成直接给用户阅读的干净 Feed 简报。
铁律：
1. 彻底剔除所有内部执行过程和元叙述（例如“我来检索…”、“检索完成”、“筛选完成”、“已过滤营销通稿”、“第 3 步完成，简报已发布到 Feed”、“Feed ID: ...”、“因 Feed 读取接口限制…”等）。
2. 只保留真正给读者看的资讯要点、事实结论和来源链接（Markdown 格式）。
3. 每条 bullet 代表 1 条独立资讯或 1 个精炼分节，3–10 条为宜，条理清晰、可读性强，严禁重复相同条目。
4. 绝不编造原始素材里没有的事实或链接。`,
  model: defaultModel,
});

async function formatFeedBriefing(
  workflowName: string,
  outputs: string[],
): Promise<{ title: string; summaryBullets: string[] }> {
  const rawMaterial = outputs
    .map((entry, idx) => `--- 素材 ${idx + 1} ---\n${entry}`)
    .join('\n\n')
    .slice(0, 12_000);

  try {
    const response = await briefingFormatterAgent.generate(
      `简报名称：${workflowName}\n\n请从以下工作流运行素材中提炼出干净的读者版简报要点：\n\n${rawMaterial}`,
      {
        structuredOutput: { schema: briefingFormatterOutputSchema },
      } as never,
    );
    const parsed = response.object as z.infer<typeof briefingFormatterOutputSchema> | undefined;
    if (parsed && Array.isArray(parsed.summaryBullets) && parsed.summaryBullets.length > 0) {
      const sanitized = sanitizeBriefingBullets(parsed.summaryBullets);
      if (sanitized.length > 0) {
        return {
          title: parsed.title?.trim() || workflowName,
          summaryBullets: sanitized,
        };
      }
    }
  } catch (error) {
    console.warn('[workflow] briefing formatter failed, falling back to sanitizer', error);
  }

  const fallbackBullets = sanitizeBriefingBullets(outputs);
  return {
    title: workflowName,
    summaryBullets: fallbackBullets.length > 0 ? fallbackBullets : outputs.slice(-1),
  };
}

/** Writes the run's result to whichever surface the workflow chose. */
async function publishOutput(
  workflow: WorkflowRecord,
  outputs: string[],
  options: { publishedFeedId?: string } = {},
): Promise<string> {
  if (outputs.length === 0 && !options.publishedFeedId) {
    throw new Error('自动化没有生成可发布的结果，请检查步骤配置');
  }
  const summary = outputs.join('\n\n');

  if (workflow.outputSurface === 'feed') {
    if (options.publishedFeedId) {
      const existing = await getFeedById(options.publishedFeedId).catch(() => null);
      if (existing && existing.summaryBullets.length > 0) {
        const sanitized = sanitizeBriefingBullets(existing.summaryBullets);
        const bullets = sanitized.length > 0 ? sanitized : existing.summaryBullets;
        if (sanitized.length > 0 && sanitized.length !== existing.summaryBullets.length) {
          await upsertFeed({
            id: existing.id,
            title: existing.title,
            editionLabel: existing.editionLabel,
            summaryBullets: bullets,
            isRead: existing.isRead,
            createdAt: existing.createdAt,
          });
        }
        const preview = bullets.join(' · ').replace(/\s+/g, ' ').slice(0, 140);
        await deliverToUser(
          {
            type: 'thread_message',
            threadId: 'main',
            messageId: existing.id,
            parts: [
              {
                type: 'data-feed-updated',
                data: {
                  feedId: existing.id,
                  kind: 'workflow_feed',
                  title: existing.title,
                  body: preview,
                  notify: true,
                },
              },
            ],
            createdAt: new Date().toISOString(),
          },
          {
            title: `${existing.title} 已生成`,
            body: preview,
            data: { kind: 'briefing', feedId: existing.id },
            identifier: `briefing-${existing.id}`,
          },
        );
        return existing.id;
      }
    }

    const id = `feed-${randomUUID()}`;
    const formatted = await formatFeedBriefing(workflow.name, outputs);
    const summaryBullets = formatted.summaryBullets;
    await upsertFeed({
      id,
      title: formatted.title,
      editionLabel: new Date().toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
      summaryBullets,
    });
    const preview = summaryBullets.join(' · ').replace(/\s+/g, ' ').slice(0, 140);
    await deliverToUser(
      {
        type: 'thread_message',
        threadId: 'main',
        messageId: id,
        parts: [
          {
            type: 'data-feed-updated',
            data: {
              feedId: id,
              kind: 'workflow_feed',
              title: formatted.title,
              body: preview,
              notify: true,
            },
          },
        ],
        createdAt: new Date().toISOString(),
      },
      {
        title: `${formatted.title} 已生成`,
        body: preview,
        data: { kind: 'briefing', feedId: id },
        identifier: `briefing-${id}`,
      },
    );
    return id;
  }

  const id = `msg-${randomUUID()}`;
  const parts = [
      {
        type: 'data-workflow-result',
        data: { workflowId: workflow.id, name: workflow.name, text: summary },
      },
      { type: 'text', text: `自动化「${workflow.name}」执行完成：\n\n${summary}` },
    ];
  const message = await createMessage({ id, threadId: 'main', role: 'assistant', parts, status: 'done' });
  await deliverToUser(
    { type: 'thread_message', threadId: 'main', messageId: id, parts, createdAt: message.createdAt },
    {
      title: `${workflow.name} 已完成`,
      body: summary.replace(/\s+/g, ' ').slice(0, 140),
      data: { kind: 'chat_reply', threadId: 'main', messageId: id, workflowId: workflow.id },
      identifier: `wf-reply-${workflow.id}`,
    },
  );
  return id;
}

async function failRun(input: {
  workflow: WorkflowRecord;
  runId: string;
  logs: WorkflowRunRecord['logs'];
  startedAt: string;
  error: unknown;
  countTowardOutcome: boolean;
  cancelled?: boolean;
}): Promise<WorkflowRunRecord> {
  const { workflow, runId, logs, startedAt } = input;
  const status: WorkflowStatus = input.cancelled ? 'cancelled' : 'failed';
  logs.push({
    at: new Date().toISOString(),
    message: input.error instanceof Error ? input.error.message : '执行失败',
    level: 'error',
  });

  // Three consecutive failures auto-disable the automation: a broken nightly job
  // must not keep waking the user (or burning tokens) forever.
  if (input.countTowardOutcome && !input.cancelled) {
    const outcome = await bumpWorkflowOutcome(workflow.id, false);
    if (outcome.disabled) {
      logs.push({
        at: new Date().toISOString(),
        message: `已连续失败 ${outcome.consecutiveFailures} 次，自动化已自动关闭。`,
        level: 'error',
      });
      void pushToClients({
        type: 'thread_message',
        threadId: 'main',
        messageId: `workflow-disabled-${workflow.id}`,
        parts: [
          {
            type: 'data-proactive-notice',
            data: {
              title: '自动化已自动关闭',
              text: `「${workflow.name}」连续失败 ${outcome.consecutiveFailures} 次，已停止定时运行。请检查配置后再手动开启。`,
              source: 'workflow_guard',
            },
          },
        ],
        createdAt: new Date().toISOString(),
      });
    }
  }

  const finishedAt = new Date().toISOString();
  await recordWorkflowRun({
    id: runId,
    workflowId: workflow.id,
    status,
    logs,
    pendingApprovalId: null,
    startedAt,
    finishedAt,
  });
  emitRun(workflow.id, runId, status, logs);

  return { id: runId, workflowId: workflow.id, status, logs, startedAt, finishedAt };
}

function emitRun(
  workflowId: string,
  runId: string,
  status: WorkflowStatus,
  logs: WorkflowRunRecord['logs'],
): void {
  pushToClients({ type: 'workflow_run', workflowId, runId, status, logs });
}

export async function toggleWorkflow(id: string, enabled: boolean): Promise<WorkflowRecord | null> {
  const workflow = await setWorkflowEnabled(id, enabled);
  if (workflow) {
    const { syncWorkflowSchedules } = await import('./cronScheduler.js');
    await syncWorkflowSchedules();
  }
  return workflow;
}

export async function workflowOverview(): Promise<
  Array<WorkflowRecord & { lastRunAt?: string; lastRunStatus?: WorkflowStatus }>
> {
  const [{ computeNextRunAt, resolveSchedulerTimezone }, workflows] = await Promise.all([
    import('./schedulerHarness.js'),
    listWorkflows(),
  ]);
  const defaultTz = resolveSchedulerTimezone();
  return Promise.all(
    workflows.map(async (workflow) => {
      const runs = await listWorkflowRuns(workflow.id, 1);
      const nextRunAt =
        workflow.enabled && workflow.trigger.type === 'cron' && workflow.trigger.cronExpr
          ? workflow.nextRunAt ?? computeNextRunAt(workflow.trigger.cronExpr, workflow.timezone ?? defaultTz) ?? undefined
          : undefined;
      return {
        ...workflow,
        nextRunAt,
        timezone: workflow.timezone ?? defaultTz,
        lastRunAt: runs[0]?.startedAt,
        lastRunStatus: runs[0]?.status,
      };
    }),
  );
}

/**
 * Reaps orphaned `running` workflow_runs whose in-process execution no longer exists
 * (e.g. after a server crash or container restart) so they don't spin forever.
 */
export async function reapStuckWorkflowRuns(maxAgeMs = 10 * 60_000): Promise<number> {
  const rows = await db
    .select()
    .from(workflowRunsTable)
    .where(eq(workflowRunsTable.status, 'running'));
  const now = Date.now();
  let reaped = 0;

  for (const row of rows) {
    if (getRun(row.id)) continue;
    const startedMs = Date.parse(row.startedAt);
    if (Number.isFinite(startedMs) && now - startedMs < maxAgeMs) continue;

    const existingLogs = (row.logs ?? []) as WorkflowRunRecord['logs'];
    const finishedAt = new Date().toISOString();
    const logs: WorkflowRunRecord['logs'] = [
      ...existingLogs,
      { at: finishedAt, message: '执行因服务重启或超时中断，已自动回收。', level: 'error' },
    ];
    await recordWorkflowRun({
      id: row.id,
      workflowId: row.workflowId,
      status: 'failed',
      logs,
      startedAt: row.startedAt,
      finishedAt,
    });
    emitRun(row.workflowId, row.id, 'failed', logs);
    reaped += 1;
  }

  return reaped;
}

export async function workflowRuns(workflowId: string): Promise<WorkflowRunRecord[]> {
  return listWorkflowRuns(workflowId, 10);
}
