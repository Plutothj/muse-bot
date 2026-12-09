import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';
import { randomUUID } from 'node:crypto';

import { deleteWorkflow, getWorkflow } from '../storage/workflows.js';
import { createMessage } from '../storage/spaces.js';
import { runWorkflow, toggleWorkflow, workflowOverview, workflowRuns } from '../services/workflowRunner.js';
import { getPlanState, cancelPlan } from '../services/parallelPlan.js';
import { pushToClients } from '../services/serverPush.js';
import {
  inspectCronExpression,
  MIN_WORKFLOW_INTERVAL_MINUTES,
  syncWorkflowSchedules,
} from '../services/cronScheduler.js';
import { handleDeviceFrame, invokeDeviceTool } from '../ws/deviceHub.js';
import type { WorkflowRecord } from '../types/spaces.js';

const workflows = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

function formatNextRunZh(iso?: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const tz = process.env.MUSE_TIMEZONE ?? 'Asia/Shanghai';
  const dayFmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  });
  const timeFmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const now = new Date();
  const tomorrow = new Date(now.getTime() + 86_400_000);
  const targetDay = dayFmt.format(date);
  const time = timeFmt.format(date);
  if (targetDay === dayFmt.format(now)) return `今天 ${time}`;
  if (targetDay === dayFmt.format(tomorrow)) return `明天 ${time}`;
  const md = new Intl.DateTimeFormat('zh-CN', {
    timeZone: tz,
    month: 'numeric',
    day: 'numeric',
  }).format(date);
  return `${md} ${time}`;
}

function buildWorkflowEnabledReply(workflow: WorkflowRecord, nextRunAt?: string): string {
  const surfaceDesc =
    workflow.outputSurface === 'feed'
      ? '静默写入「今日简报」'
      : workflow.outputSurface === 'artifact'
        ? '生成交互卡片并归档到「个人资料库」'
        : '在主对话里主动提醒你';

  if (workflow.trigger.type === 'cron') {
    const nextLabel = formatNextRunZh(nextRunAt);
    const whenText = nextLabel
      ? `下次将在 **${nextLabel}** 自动运行`
      : `将按「${workflow.trigger.humanLabel}」定时自动运行`;
    return `已为你启用「${workflow.name}」，${whenText}，结果会${surfaceDesc}。\n\n需要我现在先帮你试跑一次看看效果，还是等定时触发直接收第一份？`;
  }
  if (workflow.trigger.type === 'context_event') {
    return `已为你启用「${workflow.name}」，当触发「${workflow.trigger.humanLabel}」时会自动执行，结果会${surfaceDesc}。\n\n要我现在先手动试跑一次验证下流程吗？`;
  }
  return `已为你启用「${workflow.name}」，你可以随时在「自动化工作流」里一键运行，或者直接告诉我执行。要现在先试跑一次吗？`;
}

// ---------------------------------------------------------------------------
// User automations
// ---------------------------------------------------------------------------

workflows.get('/workflows', async (c) => c.json({ items: await workflowOverview() }));

workflows.get('/workflows/:id', async (c) => {
  const workflow = await getWorkflow(c.req.param('id'));
  if (!workflow) return c.json({ error: 'workflow not found' }, 404);
  return c.json({ workflow, runs: await workflowRuns(workflow.id) });
});

workflows.delete('/workflows/:id', async (c) => {
  const id = c.req.param('id');
  const existing = await getWorkflow(id);
  if (!existing) return c.json({ error: 'workflow not found' }, 404);
  await deleteWorkflow(id);
  await syncWorkflowSchedules();
  return c.body(null, 204);
});

workflows.post('/workflows/:id/toggle', async (c) => {
  const body = await c.req
    .json<{ enabled?: boolean; threadId?: string; notifyChat?: boolean }>()
    .catch(() => ({}) as { enabled?: boolean; threadId?: string; notifyChat?: boolean });
  if (typeof body.enabled !== 'boolean') return c.json({ error: 'enabled is required' }, 400);

  const workflow = await getWorkflow(c.req.param('id'));
  if (!workflow) return c.json({ error: 'workflow not found' }, 404);

  let nextRunAt: string | undefined;

  // Enabling a cron workflow validates the schedule *before* persisting, so an
  // unparseable expression or a once-a-minute loop is a 400 rather than a
  // silent no-op that leaves the UI showing "enabled".
  if (body.enabled && workflow.trigger.type === 'cron') {
    const expr = workflow.trigger.cronExpr;
    const info = inspectCronExpression(expr);
    if (!info) {
      return c.json({ error: `cron 表达式无法解析：${expr}` }, 400);
    }
    if (info.intervalMinutes < MIN_WORKFLOW_INTERVAL_MINUTES) {
      return c.json(
        {
          error: `触发间隔太短（约 ${Math.round(info.intervalMinutes)} 分钟），最短 ${MIN_WORKFLOW_INTERVAL_MINUTES} 分钟`,
        },
        400,
      );
    }
    nextRunAt = info.nextRunAt;
  }

  const updated = await toggleWorkflow(workflow.id, body.enabled);
  if (!updated) return c.json({ error: 'workflow not found' }, 404);

  // When enabled from the chat proposal card, persist and push a concrete
  // assistant confirmation so the conversation closes naturally with a follow-up.
  let confirmationMessage:
    | { id: string; threadId: string; text: string; createdAt: string }
    | undefined;
  if (body.enabled && body.notifyChat) {
    const threadId = body.threadId?.trim() || 'main';
    const messageId = `wf-enabled-${updated.id}-${randomUUID().slice(0, 8)}`;
    const text = buildWorkflowEnabledReply(updated, nextRunAt);
    const createdAt = new Date().toISOString();
    await createMessage(
      {
        id: messageId,
        threadId,
        role: 'assistant',
        parts: [{ type: 'text', text }],
        status: 'done',
      },
      { ignoreDuplicate: true },
    ).catch((error) => console.warn('[workflows] persist confirmation failed', error));

    pushToClients({
      type: 'thread_message',
      threadId,
      messageId,
      parts: [{ type: 'text', text }],
      createdAt,
    });
    confirmationMessage = { id: messageId, threadId, text, createdAt };
  }

  return c.json({ ...updated, nextRunAt, confirmationMessage });
});

workflows.post('/workflows/:id/run', async (c) => {
  const workflow = await getWorkflow(c.req.param('id'));
  if (!workflow) return c.json({ error: 'workflow not found' }, 404);
  if (!workflow.enabled) {
    return c.json({ error: 'workflow 未启用，请先开启' }, 409);
  }
  if (workflow.steps.length === 0) {
    return c.json({ error: 'workflow 没有可执行的步骤' }, 400);
  }
  // Long automations stream their progress over the WS channel; the HTTP call
  // returns as soon as the run is accepted. The run id lets the client poll
  // /workflows/:id/runs for the real outcome.
  const runId = `run-${randomUUID()}`;
  void runWorkflow({ workflowId: workflow.id, reason: 'manual', runId }).catch((error) =>
    console.warn(`[workflows] manual run failed: ${workflow.id}`, error),
  );
  return c.json({ accepted: true, workflowId: workflow.id, runId });
});

workflows.get('/workflows/:id/runs', async (c) => c.json({ runs: await workflowRuns(c.req.param('id')) }));

// ---------------------------------------------------------------------------
// Parallel plans
// ---------------------------------------------------------------------------

workflows.get('/plans/:id', async (c) => {
  // Reads through to the persisted snapshot: after a restart the in-process
  // cache is empty while the plan may still be running on the engine.
  const plan = await getPlanState(c.req.param('id'));
  if (!plan) return c.json({ error: 'plan not found' }, 404);
  return c.json(plan);
});

workflows.post('/plans/:id/cancel', async (c) => {
  const plan = await cancelPlan(c.req.param('id'));
  if (!plan) return c.json({ error: 'plan not found' }, 404);
  return c.json(plan);
});

// ---------------------------------------------------------------------------
// Device tool bridge (HTTP fallback when WS is unavailable)
// ---------------------------------------------------------------------------

workflows.post('/device-tools/invoke', async (c) => {
  const body = await c.req.json<{
    tool?: string;
    args?: Record<string, unknown>;
    requiresUserConfirm?: boolean;
  }>();
  if (!body.tool) return c.json({ error: 'tool is required' }, 400);
  try {
    const result = await invokeDeviceTool({
      tool: body.tool,
      args: body.args ?? {},
      requiresUserConfirm: body.requiresUserConfirm ?? false,
    });
    return c.json(result);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'device call failed' }, 502);
  }
});

/**
 * Test hook: lets a WS client replay a frame through the same handler.
 * Gated on MUSE_TEST_ENDPOINTS: this can impersonate a phone's tool_result, so
 * an authenticated user must not be able to call it in production.
 */
if (process.env.MUSE_TEST_ENDPOINTS === '1') {
  workflows.post('/device-tools/frame', async (c) => {
    const body = await c.req.json<{ deviceId?: string; frame?: string }>();
    if (!body.deviceId || !body.frame) return c.json({ error: 'deviceId and frame are required' }, 400);
    handleDeviceFrame(body.deviceId, body.frame);
    return c.json({ ok: true });
  });
}

export default workflows;
