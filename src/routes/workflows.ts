import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';

import { getWorkflow } from '../storage/workflows.js';
import { runWorkflow, toggleWorkflow, workflowOverview, workflowRuns } from '../services/workflowRunner.js';
import { getPlanState, cancelPlan } from '../services/parallelPlan.js';
import {
  inspectCronExpression,
  MIN_WORKFLOW_INTERVAL_MINUTES,
} from '../services/cronScheduler.js';
import { handleDeviceFrame, invokeDeviceTool } from '../ws/deviceHub.js';

const workflows = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

// ---------------------------------------------------------------------------
// User automations
// ---------------------------------------------------------------------------

workflows.get('/workflows', async (c) => c.json({ items: await workflowOverview() }));

workflows.get('/workflows/:id', async (c) => {
  const workflow = await getWorkflow(c.req.param('id'));
  if (!workflow) return c.json({ error: 'workflow not found' }, 404);
  return c.json({ workflow, runs: await workflowRuns(workflow.id) });
});

workflows.post('/workflows/:id/toggle', async (c) => {
  const body = await c.req.json<{ enabled?: boolean }>().catch(() => ({}) as { enabled?: boolean });
  if (typeof body.enabled !== 'boolean') return c.json({ error: 'enabled is required' }, 400);

  const workflow = await getWorkflow(c.req.param('id'));
  if (!workflow) return c.json({ error: 'workflow not found' }, 404);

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
  }

  const updated = await toggleWorkflow(workflow.id, body.enabled);
  if (!updated) return c.json({ error: 'workflow not found' }, 404);
  return c.json(updated);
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
  const runId = `run-${Date.now()}`;
  void runWorkflow({ workflowId: workflow.id, reason: 'manual' }).catch((error) =>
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
