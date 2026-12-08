import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';

import { abortRun, abortThreadRuns, activeRunCount, getRun, listActiveRuns } from '../services/runRegistry.js';
import { isBackgroundBudgetPaused, readUsage } from '../services/tokenBudget.js';
import { listRecentEvents } from '../storage/events.js';
import { listAuditLogs, rollbackAction } from '../services/rollbackEngine.js';
import { createMessage } from '../storage/spaces.js';
import { pushToClients } from '../services/serverPush.js';

const runtime = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

// ---------------------------------------------------------------------------
// Run control (stop button / panic bar)
// ---------------------------------------------------------------------------

runtime.get('/runs', (c) => c.json({ runs: listActiveRuns(), active: activeRunCount() }));

runtime.get('/runs/:runId', (c) => {
  const run = getRun(c.req.param('runId'));
  if (!run) return c.json({ error: 'run not found' }, 404);
  return c.json({
    runId: run.runId,
    threadId: run.threadId,
    tier: run.tier,
    tokensUsed: run.tokensUsed,
    maxTokens: run.maxTokens,
    startedAt: run.startedAt,
  });
});

runtime.post('/runs/:runId/abort', (c) => {
  const runId = c.req.param('runId');
  const aborted = abortRun(runId, 'USER_ABORTED');
  return c.json({ aborted, runId });
});

runtime.post('/threads/:threadId/abort', (c) => {
  const aborted = abortThreadRuns(c.req.param('threadId'), 'USER_ABORTED');
  return c.json({ aborted });
});

/**
 * A2UI action callback.
 *
 * An interactive card (expense tracker, checklist) posts the button/surface
 * action here. The interaction is written into the thread as a user turn so the
 * agent sees what happened and can respond in the same conversation, and it is
 * echoed to every client so the card re-renders with the new state.
 */
runtime.post('/a2ui/actions', async (c) => {
  const body = await c.req
    .json<{
      threadId?: string;
      surfaceId?: string;
      actionName?: string;
      context?: Record<string, unknown>;
    }>()
    .catch(() => ({}) as Record<string, never>);

  const actionName = String(body.actionName ?? '').trim();
  if (!actionName) return c.json({ error: 'actionName is required' }, 400);

  const threadId = String(body.threadId ?? 'main');
  const surfaceId = body.surfaceId ? String(body.surfaceId) : undefined;
  const context = (body.context ?? {}) as Record<string, unknown>;

  // The agent reads this as the newest user message; spelling out the action and
  // its payload means the model does not have to guess what was tapped.
  const summary = [`[卡片操作] ${actionName}`, surfaceId ? `surface: ${surfaceId}` : '', JSON.stringify(context)]
    .filter(Boolean)
    .join('\n');

  const messageId = `a2ui-action-${crypto.randomUUID()}`;
  await createMessage({
    id: messageId,
    threadId,
    role: 'user',
    parts: [{ type: 'text', text: summary }],
    status: 'done',
  });

  pushToClients({
    type: 'thread_message',
    threadId,
    messageId,
    parts: [{ type: 'data-a2ui-action', data: { surfaceId, actionName, context } }],
    createdAt: new Date().toISOString(),
  });

  return c.json({ ok: true, messageId, threadId, surfaceId, actionName });
});

// ---------------------------------------------------------------------------
// Budget & activity console data
// ---------------------------------------------------------------------------

runtime.get('/usage', async (c) => {
  const usage = await readUsage();
  return c.json({ ...usage, activeRuns: activeRunCount() });
});

runtime.get('/usage/paused', async (c) => c.json({ paused: await isBackgroundBudgetPaused() }));

runtime.get('/activity', async (c) => {
  const limit = Number(c.req.query('limit') ?? 50);
  const [events, audit] = await Promise.all([listRecentEvents(limit), listAuditLogs(limit)]);
  return c.json({ events, audit });
});

// ---------------------------------------------------------------------------
// Undo / rollback
// ---------------------------------------------------------------------------

runtime.get('/audit/logs', async (c) => {
  const limit = Number(c.req.query('limit') ?? 50);
  return c.json({ items: await listAuditLogs(limit) });
});

runtime.post('/audit/:id/rollback', async (c) => {
  const result = await rollbackAction(c.req.param('id'));
  if (!result.ok) return c.json({ error: result.error }, result.status as 400);
  return c.json(result);
});

export default runtime;
