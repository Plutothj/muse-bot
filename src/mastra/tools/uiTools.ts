import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import {
  createApproval,
  findStandingApproval,
  getGoalRow,
  resolveApprovalIfPending,
  upsertArtifact,
  upsertFeed,
  upsertGoal,
  upsertIdea,
} from '../../storage/spaces.js';
import {
  newApprovalId,
  pendingApprovalCount,
  waitForApproval,
} from '../../services/approvalBroker.js';
import { pushToClients } from '../../services/serverPush.js';
import { getAgentStatus, setPendingApprovalCount } from '../../services/agentStatus.js';
import { isHighRiskApproval } from '../../services/approvalRisk.js';
import { createInteraction } from '../../storage/interactions.js';
import { notifyAll } from '../../storage/events.js';
import { publishParallelPlan, planFromInput } from '../../services/parallelPlan.js';
import { createWorkflowFromProposal, runWorkflow as executeUserWorkflow, workflowOverview } from '../../services/workflowRunner.js';
import { recordAction } from '../../services/rollbackEngine.js';
import { getArtifactRow } from '../../storage/spaces.js';

/**
 * UI delivery tools.
 *
 * These exist so the model can hand the app a structured card instead of
 * embedding JSON in prose. Every tool returns `{ __uiSurface, payload }`; the
 * chat stream translates that into a `data-*` part, and the drawer spaces are
 * written to LibSQL at the same time so they survive a restart.
 */

const surface = <T extends Record<string, unknown>>(kind: string, payload: T) => ({
  __uiSurface: kind,
  payload,
});

/** Every surface-returning tool declares this so Mastra's output typing lines up. */
const surfaceOutput = z.object({
  __uiSurface: z.string(),
  payload: z.record(z.string(), z.unknown()),
});

function threadFrom(context: unknown): string {
  const ctx = context as { requestContext?: { get?: (key: string) => unknown } } | undefined;
  const fromContext = ctx?.requestContext?.get?.('threadId');
  return typeof fromContext === 'string' && fromContext ? fromContext : 'main';
}

/** The chat run that invoked this tool, for the audit trail. */
function runIdFrom(context: unknown): string | undefined {
  const ctx = context as { requestContext?: { get?: (key: string) => unknown } } | undefined;
  const value = ctx?.requestContext?.get?.('runId');
  return typeof value === 'string' && value ? value : undefined;
}

export const requestUserApproval = createTool({
  id: 'request_user_approval',
  description:
    'Request explicit user approval before an irreversible or externally visible action (sending messages, deleting shared data, payments). The tool blocks until the user approves or rejects on their phone.',
  inputSchema: z.object({
    actionType: z
      .enum(['send_email', 'calendar_write', 'external_post', 'payment', 'other'])
      .describe('Category used to pick the card styling and risk copy'),
    serviceName: z.string().describe('Which service/app the action touches'),
    title: z.string().describe('One-line summary, e.g. 发送回复给老王'),
    riskLevel: z.enum(['medium', 'high']).default('medium'),
    details: z
      .array(z.object({ label: z.string(), value: z.string() }))
      .default([])
      .describe('Key/value rows shown on the card'),
    allowedScopes: z
      .array(z.enum(['once', 'task', 'always']))
      .default(['once', 'task', 'always']),
  }),
  outputSchema: z.object({
    approved: z.boolean(),
    status: z.enum(['approved', 'rejected', 'expired']),
    scope: z.enum(['once', 'task', 'always']),
    approvalId: z.string(),
  }),
  execute: async (input, context) => {
    const highRisk = isHighRiskApproval({
      actionType: input.actionType,
      payload: { riskLevel: input.riskLevel, details: input.details },
    });
    // No standing grant for high risk: an "always allow" given for one SMS would
    // let the next one — to a different person — go out without a card.
    const scopes = highRisk ? ['once'] : input.allowedScopes;

    // A standing "always" grant turns this into an instant yes: the user already
    // said this category of action does not need a card again today.
    const standing = highRisk
      ? null
      : await findStandingApproval({ actionType: input.actionType });
    if (standing) {
      return {
        approved: true,
        status: 'approved' as const,
        scope: 'always' as const,
        approvalId: standing.id,
      };
    }

    const approvalId = newApprovalId();
    const threadId = threadFrom(context);

    await createApproval({
      id: approvalId,
      threadId,
      actionType: input.actionType,
      payload: {
        title: input.title,
        serviceName: input.serviceName,
        riskLevel: input.riskLevel,
        details: input.details,
        allowedScopes: scopes,
      },
    });

    // Count this card (the broker entry is registered below, after the push).
    setPendingApprovalCount(getAgentStatus().pendingApprovalCount + 1);

    pushToClients({
      type: 'approval_request',
      approvalId,
      threadId,
      payload: {
        approvalId,
        actionType: input.actionType,
        serviceName: input.serviceName,
        title: input.title,
        riskLevel: input.riskLevel,
        details: input.details,
        // Sanitised: a high-risk card must not offer a standing grant.
        allowedScopes: scopes,
        selectedScope: 'once',
        status: 'pending',
      },
    });
    // A nudge for when the user is not looking at the app.
    const detailPreview = input.details
      .slice(0, 2)
      .map((d) => `${d.label}：${d.value}`)
      .join(' · ');
    void notifyAll(
      input.title,
      detailPreview ? `${input.serviceName} · ${detailPreview}` : `${input.serviceName} · 需要你批准`,
      {
        approvalId,
        kind: 'approval',
        riskLevel: highRisk ? 'high' : input.riskLevel,
        threadId,
        serviceName: input.serviceName,
      },
    ).catch(() => undefined);

    // This await is the HITL guarantee: the model cannot proceed past this
    // point until /v1/approvals/:id/resolve fires.
    const decision = await waitForApproval(approvalId);

    if (decision.status === 'expired') {
      await resolveApprovalIfPending({ id: approvalId, status: 'expired', scope: 'once' }).catch(() => undefined);
      pushToClients({ type: 'approval_expired', approvalId });
    }

    const approved = decision.status === 'approved';
    // The broker drops the entry before resolving, so this is the remaining
    // count — another card may still be waiting.
    setPendingApprovalCount(pendingApprovalCount());

    return {
      approved,
      status: decision.status,
      scope: decision.scope,
      approvalId,
    };
  },
});

export const publishArtifact = createTool({
  id: 'publish_artifact',
  description:
    'Publish an interactive artifact (HTML dashboard, report, spreadsheet, document) to the user’s Library and show a card in chat.',
  inputSchema: z.object({
    title: z.string(),
    type: z.enum(['interactive_web', 'spreadsheet', 'document', 'pdf', 'media']).default('interactive_web'),
    summary: z.string().describe('One or two sentences shown on the card'),
    htmlContent: z.string().optional().describe('Self-contained HTML for interactive_web artifacts'),
    fileUrl: z.string().optional().describe('URL when the artifact is a hosted file'),
    goalId: z.string().optional().describe('Attach this artifact to a goal'),
    artifactId: z
      .string()
      .optional()
      .describe('Pass an existing artifact id to update it in place; omit to create a new one'),
  }),
  outputSchema: surfaceOutput,
  execute: async (input, context) => {
    // Updating an existing artifact must snapshot the old HTML, otherwise the
    // overwrite is unrecoverable. The id must be the *artifact* id — this used
    // to look it up by goalId, so the update path could never match.
    if (input.artifactId) {
      const prior = await getArtifactRow(input.artifactId);
      if (prior) {
        await recordAction({
          runId: runIdFrom(context),
          after: { htmlContent: String(input.htmlContent ?? '').slice(0, 2000) },
          actionType: 'artifact_edit',
          summary: `更新 Artifact「${prior.title}」`,
          before: {
            id: prior.id,
            title: prior.title,
            type: prior.type,
            summary: prior.summary,
            htmlContent: prior.htmlContent,
            fileUrl: prior.fileUrl,
            goalId: prior.goalId,
          },
        });
      }
    }

    const artifactId = input.artifactId ?? `artifact-${crypto.randomUUID()}`;
    const updatedAt = new Date().toISOString();
    await upsertArtifact({ id: artifactId, ...input });
    pushToClients({
      type: 'thread_message',
      threadId: 'main',
      messageId: `artifact-${artifactId}`,
      parts: [
        {
          type: 'data-artifact-card',
          data: { id: artifactId, updatedAt, ...input },
        },
      ],
      createdAt: updatedAt,
    });
    return surface('artifact', { id: artifactId, updatedAt, ...input });
  },
});

export const upsertGoalTool = createTool({
  id: 'upsert_goal',
  description: 'Create or update a long-running goal and its step checklist. Use for tracked objectives, not one-off tasks.',
  inputSchema: z.object({
    goalId: z.string().optional().describe('Provide to update an existing goal'),
    title: z.string(),
    progress: z.number().min(0).max(100).optional(),
    status: z.enum(['active', 'needs_input', 'completed']).optional(),
    scheduleLabel: z.string().optional().describe('e.g. 每周三次 · 周二/四/六'),
    steps: z
      .array(z.object({ text: z.string(), done: z.boolean().default(false) }))
      .optional(),
  }),
  outputSchema: z.object({
    id: z.string(),
    title: z.string(),
    progress: z.number(),
    status: z.string(),
  }),
  execute: async (input, context) => {
    const id = input.goalId ?? `goal-${crypto.randomUUID()}`;
    if (input.goalId && input.steps) {
      // Snapshot the *old* checklist: recording the incoming one made undo a
      // no-op (it restored the state that had just been applied).
      const previous = await getGoalRow(id);
      await recordAction({
        runId: runIdFrom(context),
        after: {
          steps: input.steps.map((step, index) => ({ id: `${id}-s${index + 1}`, done: step.done })),
        },
        actionType: 'goal_step',
        summary: `更新目标「${input.title}」的步骤清单`,
        before: {
          goalId: id,
          steps: (previous?.steps ?? []).map((step) => ({ id: step.id, done: step.done })),
        },
      });
    }
    const goal = await upsertGoal({
      id,
      title: input.title,
      progress: input.progress,
      status: input.status,
      scheduleLabel: input.scheduleLabel,
      steps: input.steps?.map((step, index) => ({
        id: `${id}-s${index + 1}`,
        text: step.text,
        done: step.done,
      })),
    });
    return { id: goal.id, title: goal.title, progress: goal.progress, status: goal.status };
  },
});

export const createIdea = createTool({
  id: 'create_idea',
  description: 'Save a suggestion to the Ideas drawer space with a one-tap prompt the user can run later.',
  inputSchema: z.object({
    title: z.string(),
    description: z.string(),
    category: z.enum(['daily', 'productivity', 'finance', 'health', 'shopping']).default('productivity'),
    isDaily: z.boolean().default(false),
    contextHint: z.string().optional().describe('Why now, e.g. 会议间隙 · 咖啡因摄入过多'),
    promptToRun: z.string().describe('The instruction executed if the user taps the card'),
  }),
  outputSchema: z.object({ ideaId: z.string() }),
  execute: async (input) => {
    const ideaId = `idea-${crypto.randomUUID()}`;
    await upsertIdea({ id: ideaId, ...input });
    return { ideaId };
  },
});

export const publishFeed = createTool({
  id: 'publish_feed',
  description: 'Write a briefing edition into the Feed tab instead of spamming the chat (morning plans, evening recaps).',
  inputSchema: z.object({
    title: z.string(),
    editionLabel: z.string().describe('e.g. 早安简报 · 12月8日'),
    summaryBullets: z.array(z.string()).min(1),
  }),
  outputSchema: z.object({ feedId: z.string() }),
  execute: async (input, context) => {
    const feedId = `feed-${crypto.randomUUID()}`;
    await upsertFeed({ id: feedId, ...input });
    const ctx = context as { requestContext?: { get?: (key: string) => unknown } } | undefined;
    const onFeedPublished = ctx?.requestContext?.get?.('onFeedPublished');
    if (typeof onFeedPublished === 'function') {
      (onFeedPublished as (id: string) => void)(feedId);
    }
    return { feedId };
  },
});

/** The 4 sub-agents a plan may fan out to. */
export const planStepAgent = z.enum(['research', 'builder', 'finance', 'android']);

export const dispatchParallelPlan = createTool({
  id: 'dispatch_parallel_plan',
  description:
    'Split a multi-part request into lanes handled by specialized sub-agents (research / builder / finance / android) and stream a live plan card. Independent lanes run in parallel; lanes with dependsOn wait and receive the upstream result as input.',
  inputSchema: z.object({
    goalSummary: z.string().describe('The overall objective in one sentence'),
    tasks: z
      .array(
        z.object({
          title: z.string(),
          assignedAgent: planStepAgent,
          prompt: z.string().describe('Self-contained instruction for that sub-agent'),
          dependsOn: z
            .array(z.number().int().min(1))
            .max(5)
            .optional()
            .describe(
              '1-based indexes of *earlier* tasks in this same array that must finish first (e.g. [1] for the second task depending on the first). The upstream task output is injected into this prompt. Omit for independent lanes.',
            ),
        }),
      )
      .min(1)
      .max(6),
  }),
  outputSchema: surfaceOutput,
  execute: async (input, context) => {
    const plan = await publishParallelPlan(planFromInput(input, threadFrom(context)));
    return surface('parallel_plan', {
      planId: plan.planId,
      threadId: plan.threadId,
      goalSummary: plan.goalSummary,
      tasks: plan.tasks,
      updatedAt: plan.updatedAt,
    });
  },
});

export const proposeUserWorkflow = createTool({
  id: 'propose_user_workflow',
  description:
    'Propose a user-authored automation from a natural-language instruction (e.g. "every morning at 8 check bills and weather"). Returns a preview card; the automation only starts after the user enables it. When outputSurface is "feed", the runner automatically formats and publishes the final output to Feed, so no separate "publish to Feed" step is required.',
  inputSchema: z.object({
    name: z.string(),
    description: z.string(),
    trigger: z.object({
      type: z.enum(['cron', 'context_event', 'manual']),
      cronExpr: z.string().optional(),
      eventType: z.string().optional(),
      condition: z.string().optional(),
      humanLabel: z.string(),
    }),
    steps: z
      .array(
        z.object({
          label: z.string(),
          agentOrTool: z.string(),
          requiresApproval: z.boolean().default(false),
          prompt: z.string().optional(),
        }),
      )
      .min(1),
    outputSurface: z.enum(['feed', 'chat_proactive', 'artifact']).default('feed'),
  }),
  outputSchema: surfaceOutput,
  execute: async (input) => {
    const workflow = await createWorkflowFromProposal(input);
    return surface('workflow_proposal', {
      id: workflow.id,
      name: workflow.name,
      description: workflow.description,
      trigger: workflow.trigger,
      steps: workflow.steps,
      outputSurface: workflow.outputSurface,
      enabled: false,
    });
  },
});

/** Lets the supervisor run a user-crystallized skill on demand. */
export const runUserSkill = createTool({
  id: 'run_user_skill',
  description:
    'Run one of the user’s own crystallized skills by its slash command, following its stored instructions.',
  inputSchema: z.object({
    slashCommand: z.string().describe('e.g. /出差准备'),
    context: z.string().optional().describe('Any extra details the user just gave'),
  }),
  outputSchema: z.object({ found: z.boolean(), name: z.string(), instructions: z.string() }),
  execute: async (input) => {
    const { getSkillByCommand, touchSkillUsage } = await import('../../services/skillCrystallizer.js');
    const skill = await getSkillByCommand(input.slashCommand);
    if (!skill || skill.status !== 'active') {
      return { found: false, name: input.slashCommand, instructions: '该技能不存在或未启用。' };
    }
    await touchSkillUsage(skill.id);
    return {
      found: true,
      name: skill.name,
      instructions: [
        skill.instructionsMd,
        input.context ? '\n本次补充信息：' + input.context : '',
      ].join('\n'),
    };
  },
});

/**
 * Zero-risk disambiguation, as a tappable card instead of a numbered list.
 *
 * Ambiguity used to be settled in prose ("1. 张伟A 2. 张伟B，你选哪一个？"),
 * which forces the user to type a number on a phone. This returns a card the
 * client renders with one tap per option.
 *
 * Deliberately NOT an approval: nothing here writes anything or reaches another
 * person, so it must never carry the approval card's weight — muscle memory for
 * "confirm" is exactly what makes a real approval tap cheap.
 */
export const askUserChoice = createTool({
  id: 'ask_user_choice',
  description:
    'Ask the user to pick from 2-5 concrete options, as a tappable card. Use it for contact disambiguation (two people named 张伟), route/restaurant/plan selection, or any "which one" question. Never write a numbered list in prose instead. Do not use it for anything that reaches another person or writes data — that is request_user_approval.',
  inputSchema: z.object({
    title: z.string().max(40).describe('Short, specific question, e.g. 你要联系哪一位张伟？'),
    subtitle: z.string().max(80).optional().describe('Optional one-line clarification'),
    mode: z.enum(['single', 'multi']).default('single'),
    allowFreeText: z.boolean().default(true).describe('Offer a 都不是/直接输入 escape hatch'),
    options: z
      .array(
        z.object({
          id: z.string(),
          label: z.string().max(32),
          description: z.string().max(60).optional(),
          badge: z.string().max(12).optional(),
        }),
      )
      .min(2)
      .max(5),
  }),
  outputSchema: surfaceOutput,
  execute: async (input, context) => {
    const interactionId = `choice-${crypto.randomUUID()}`;
    const threadId = threadFrom(context);
    // Persisted so the answer can be recorded even if the card is tapped after a
    // restart, and so `/interactions/:id/respond` has a row to arbitrate on.
    await createInteraction({ id: interactionId, threadId, kind: 'choice' });

    return surface('choice', {
      interactionId,
      threadId,
      title: input.title,
      subtitle: input.subtitle,
      mode: input.mode,
      allowFreeText: input.allowFreeText,
      options: input.options,
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
  },
});

/**
 * A 1-3 field form, for what a choice card cannot express.
 *
 * "帮我规划周末亲子游" needs a headcount, a budget and a drive-time tolerance —
 * three numbers the user would otherwise type as a sentence. Bounded at three
 * fields on purpose: a long form on a phone is worse than a follow-up question.
 */
export const requestUserInput = createTool({
  id: 'request_user_input',
  description:
    'Ask the user for 1-3 structured values (date, budget, party size, preference) instead of making them type a sentence. Use it only when those values are genuinely needed to proceed; if one plain question would do, just ask in prose.',
  inputSchema: z.object({
    title: z.string().max(40),
    subtitle: z.string().max(80).optional(),
    submitLabel: z.string().max(12).default('提交'),
    fields: z
      .array(
        z.object({
          name: z.string(),
          label: z.string().max(24),
          type: z.enum(['text', 'single_select', 'multi_select', 'slider', 'toggle', 'datetime']),
          required: z.boolean().default(true),
          placeholder: z.string().max(40).optional(),
          defaultValue: z.unknown().optional(),
          options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
          min: z.number().optional(),
          max: z.number().optional(),
          step: z.number().optional(),
        }),
      )
      .min(1)
      .max(3),
  }),
  outputSchema: surfaceOutput,
  execute: async (input, context) => {
    const interactionId = `input-${crypto.randomUUID()}`;
    const threadId = threadFrom(context);
    await createInteraction({ id: interactionId, threadId, kind: 'input' });

    return surface('input', {
      interactionId,
      threadId,
      title: input.title,
      subtitle: input.subtitle,
      submitLabel: input.submitLabel,
      fields: input.fields,
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
  },
});

/**
 * "Stop and take over" — surfaced in the chat, not only on the phone.
 *
 * The automation already raises a takeover inside the accessibility loop; the
 * user watching the conversation should see why it stopped without opening the
 * app's automation log.
 */
export const requestHumanTakeover = createTool({
  id: 'request_human_takeover',
  description:
    'Tell the user that automation must stop and they have to act on the phone themselves (payment password, SMS code, captcha, slider). Use it the moment such a screen appears; never try to get past it.',
  inputSchema: z.object({
    title: z.string().max(40).default('需要你亲自操作一步'),
    reason: z.string().max(120).describe('What was detected, e.g. 检测到支付密码界面'),
    targetApp: z.string().max(32).optional(),
    resumeHint: z.string().max(60).optional().describe('What will continue once they are done'),
  }),
  outputSchema: surfaceOutput,
  execute: async (input, context) => {
    const interactionId = `takeover-${crypto.randomUUID()}`;
    const threadId = threadFrom(context);
    await createInteraction({ id: interactionId, threadId, kind: 'takeover' });

    return surface('takeover', {
      interactionId,
      threadId,
      title: input.title,
      reason: input.reason,
      targetApp: input.targetApp,
      resumeHint: input.resumeHint,
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
  },
});

/** Lets the agent query the live state of all user automation workflows. */
export const listUserWorkflowsTool = createTool({
  id: 'list_user_workflows',
  description:
    'List all user automation workflows with their live enabled/disabled status, trigger schedule/event, output surface, and last run status. Always call this before stating whether an automation is enabled.',
  inputSchema: z.object({
    enabledOnly: z.boolean().optional().describe('Set true to return only enabled workflows'),
  }),
  outputSchema: z.object({
    count: z.number(),
    items: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string(),
        enabled: z.boolean(),
        triggerLabel: z.string(),
        outputSurface: z.string(),
        lastRunStatus: z.string().optional(),
        lastRunAt: z.string().optional(),
      }),
    ),
  }),
  execute: async (input) => {
    const list = await workflowOverview();
    const filtered = input.enabledOnly ? list.filter((item) => item.enabled) : list;
    return {
      count: filtered.length,
      items: filtered.map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description,
        enabled: item.enabled,
        triggerLabel: item.trigger.humanLabel,
        outputSurface: item.outputSurface,
        lastRunStatus: item.lastRunStatus,
        lastRunAt: item.lastRunAt,
      })),
    };
  },
});

/** Lets the agent trigger an enabled user workflow on demand (e.g. "先试跑一次"). */
export const runUserWorkflowTool = createTool({
  id: 'run_user_workflow',
  description:
    'Trigger an existing user automation workflow immediately (for example when the user asks to test-run a newly enabled workflow). Match by workflowId or name.',
  inputSchema: z.object({
    workflowId: z.string().optional().describe('Workflow id if known'),
    nameQuery: z.string().optional().describe('Workflow title substring if id is not specified'),
  }),
  outputSchema: z.object({
    ok: z.boolean(),
    workflowId: z.string().optional(),
    name: z.string().optional(),
    message: z.string(),
  }),
  execute: async (input) => {
    const list = await workflowOverview();
    let target = input.workflowId
      ? list.find((item) => item.id === input.workflowId)
      : input.nameQuery
        ? list.find((item) => item.enabled && item.name.includes(input.nameQuery!)) ??
          list.find((item) => item.name.includes(input.nameQuery!))
        : list.find((item) => item.enabled) ?? list[0];

    // If a stale disabled id was passed from memory while an enabled workflow with the same name exists, prefer the enabled one.
    if (target && !target.enabled && input.workflowId) {
      const enabledTwin = list.find((item) => item.enabled && item.name === target!.name);
      if (enabledTwin) target = enabledTwin;
    }

    if (!target) {
      return { ok: false, message: '没有找到对应的自动化工作流。' };
    }
    if (!target.enabled) {
      return {
        ok: false,
        workflowId: target.id,
        name: target.name,
        message: `工作流「${target.name}」目前处于未启用状态，请先在卡片或自动化列表里开启。`,
      };
    }
    void executeUserWorkflow({ workflowId: target.id, reason: 'manual' }).catch((error) =>
      console.warn(`[uiTools] manual workflow run failed: ${target.id}`, error),
    );
    return {
      ok: true,
      workflowId: target.id,
      name: target.name,
      message: `已启动自动化工作流「${target.name}」试跑，结果完成后会按配置输出。`,
    };
  },
});

export const uiTools = {
  request_user_approval: requestUserApproval,
  // Zero-risk interaction: a tappable choice instead of typed disambiguation.
  ask_user_choice: askUserChoice,
  // Lightweight form for the 1-3 values a choice card cannot express.
  request_user_input: requestUserInput,
  // "Stop, take over" surfaced in the conversation.
  request_human_takeover: requestHumanTakeover,
  publish_artifact: publishArtifact,
  upsert_goal: upsertGoalTool,
  create_idea: createIdea,
  publish_feed: publishFeed,
  dispatch_parallel_plan: dispatchParallelPlan,
  propose_user_workflow: proposeUserWorkflow,
  list_user_workflows: listUserWorkflowsTool,
  run_user_workflow: runUserWorkflowTool,
  run_user_skill: runUserSkill,
};
