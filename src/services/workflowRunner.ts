import { randomUUID } from 'node:crypto';

import {
  createWorkflow,
  getWorkflow,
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
  WorkflowStepDef,
  WorkflowTrigger,
} from '../types/spaces.js';
import { pushToClients } from './serverPush.js';

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
import { beginBackgroundTask, endBackgroundTask } from './agentStatus.js';
import { finishRun, registerRun } from './runRegistry.js';
import { guardFor, releaseGuard } from './loopGuard.js';
import { upsertArtifact, upsertFeed } from '../storage/spaces.js';
import { bumpWorkflowOutcome } from '../storage/workflows.js';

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

function stepInstruction(workflow: WorkflowRecord, step: WorkflowStepDef, stepIndex: number): string {
  const approvalNote = step.requiresApproval
    ? '\n注意：这一步涉及对外或不可逆操作，必须先调用 request_user_approval 获得用户批准；若未获批准，停止后续步骤并说明原因。'
    : '';
  return [
    `你正在执行用户自定义自动化「${workflow.name}」的第 ${stepIndex + 1} 步：${step.label}。`,
    step.prompt ? `具体任务：${step.prompt}` : '',
    `可用能力域：${step.agentOrTool}。`,
    '请只完成这一步，用简洁中文输出结果摘要。',
  ]
    .filter(Boolean)
    .join('\n') + approvalNote;
}

/**
 * Executes one workflow run. Logs every step so the drawer can show a run
 * history; a failure marks the run failed but never leaves it hanging.
 */
export async function runWorkflow(input: {
  workflowId: string;
  reason?: 'cron' | 'event' | 'manual';
}): Promise<WorkflowRunRecord> {
  const workflow = await getWorkflow(input.workflowId);
  if (!workflow) throw new Error('workflow not found');

  const runId = `run-${randomUUID()}`;
  const startedAt = new Date().toISOString();
  const logs: WorkflowRunRecord['logs'] = [
    { at: startedAt, message: `触发方式：${input.reason ?? 'manual'}`, level: 'info' },
  ];
  let status: WorkflowStatus = 'running';

  // Surfaces the automation in the header as 后台任务 · <name> while it runs.
  beginBackgroundTask(runId, `自动化「${workflow.name}」`);

  // Workflows are also real runs: visible in /v1/runs, stoppable from the phone,
  // and subject to the same repeat-call guard as a chat turn.
  const wfRun = registerRun({
    threadId: 'main',
    tier: 'standard',
    label: `自动化：${workflow.name}`,
    runId: `wfrun-${workflow.id}-${Date.now()}`,
  });
  const guard = guardFor(wfRun.runId);

  const emit = () =>
    pushToClients({
      type: 'workflow_run',
      workflowId: workflow.id,
      runId,
      status,
      logs,
    });

  await recordWorkflowRun({ id: runId, workflowId: workflow.id, status, logs, startedAt });
  emit();

  try {
    const { mastra } = await import('../mastra/index.js');
    const agent = mastra.getAgent('museAgent');
    const outputs: string[] = [];

    for (const [index, step] of workflow.steps.entries()) {
      if (guard.beforeToolCall(step.agentOrTool, step.prompt ?? step.label).blocked) {
        throw new Error(`步骤「${step.label}」重复调用被拦截`);
      }
      const at = new Date().toISOString();
      logs.push({ at, stepId: step.stepId, message: `开始：${step.label}`, level: 'info' });
      emit();

      const result = await agent.generate(stepInstruction(workflow, step, index), {
        memory: { thread: `workflow-${workflow.id}`, resource: 'owner' },
      } as never);
      const text = String(result.text ?? '').trim();
      outputs.push(text);
      logs.push({ at: new Date().toISOString(), stepId: step.stepId, message: text.slice(0, 200), level: 'info' });
      emit();
    }

    let outputRef: string | undefined;
    const summary = outputs.filter(Boolean).join('\n\n');

    if (workflow.outputSurface === 'feed') {
      outputRef = `feed-${randomUUID()}`;
      await upsertFeed({
        id: outputRef,
        title: workflow.name,
        editionLabel: new Date().toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
        summaryBullets: outputs.filter(Boolean).map((text) => text.slice(0, 160)),
      });
    } else {
      outputRef = `msg-${randomUUID()}`;
      pushToClients({
        type: 'thread_message',
        threadId: 'main',
        messageId: outputRef,
        parts: [
          { type: 'data-workflow-result', data: { workflowId: workflow.id, name: workflow.name, text: summary } },
          { type: 'text', text: `自动化「${workflow.name}」执行完成：\n\n${summary}` },
        ],
        createdAt: new Date().toISOString(),
      });
    }

    status = 'success';
    logs.push({ at: new Date().toISOString(), message: `完成，输出：${outputRef}`, level: 'info' });
  } catch (error) {
    status = 'failed';
    logs.push({
      at: new Date().toISOString(),
      message: error instanceof Error ? error.message : '执行失败',
      level: 'error',
    });
  }

  // Three consecutive failures auto-disable the automation: a broken nightly job
  // must not keep waking up the user (or burning tokens) forever.
  const outcome = await bumpWorkflowOutcome(workflow.id, status === 'success');
  if (outcome.disabled) {
    status = 'failed';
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

  const finishedAt = new Date().toISOString();
  await recordWorkflowRun({
    id: runId,
    workflowId: workflow.id,
    status,
    logs,
    outputRef: status === 'success' ? logs[logs.length - 1]?.message : undefined,
    startedAt,
    finishedAt,
  });
  emit();
  finishRun(wfRun.runId);
  releaseGuard(wfRun.runId);
  endBackgroundTask(runId);

  return {
    id: runId,
    workflowId: workflow.id,
    status,
    logs,
    startedAt,
    finishedAt,
  };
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
  const workflows = await listWorkflows();
  return Promise.all(
    workflows.map(async (workflow) => {
      const runs = await listWorkflowRuns(workflow.id, 1);
      return { ...workflow, lastRunAt: runs[0]?.startedAt, lastRunStatus: runs[0]?.status };
    }),
  );
}

export async function workflowRuns(workflowId: string): Promise<WorkflowRunRecord[]> {
  return listWorkflowRuns(workflowId, 10);
}
