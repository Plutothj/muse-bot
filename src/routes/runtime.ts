import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';

import { abortRun, abortThreadRuns, activeRunCount, getRun, listActiveRuns } from '../services/runRegistry.js';
import { isBackgroundBudgetPaused, readUsage } from '../services/tokenBudget.js';
import { listRecentEvents } from '../storage/events.js';
import { listAuditLogs, rollbackAction } from '../services/rollbackEngine.js';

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
