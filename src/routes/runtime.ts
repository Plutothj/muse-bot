import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';

import { abortRun, abortThreadRuns, activeRunCount, getRun, listActiveRuns } from '../services/runRegistry.js';
import { isBackgroundBudgetPaused, readUsage, writeDailyBudgetCny } from '../services/tokenBudget.js';
import { listRecentEvents } from '../storage/events.js';
import { listAuditLogs, rollbackAction } from '../services/rollbackEngine.js';
import { createMessage } from '../storage/spaces.js';
import { pushToClients } from '../services/serverPush.js';
import { getAgentStatus } from '../services/agentStatus.js';
import { getSchedulerSnapshot } from '../services/schedulerHarness.js';
import { getLiveSnapshot } from '../services/liveContext.js';
import { listGoals, listApprovals, listFeed, listIdeas } from '../storage/spaces.js';

const runtime = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

// ---------------------------------------------------------------------------
// Desktop widget snapshot
// ---------------------------------------------------------------------------

/**
 * One request that feeds all five Android home-screen widgets.
 *
 * The widgets run in a headless task and may fire while the app is dead. Making
 * each of the five fetch its own endpoint meant five wake-ups per refresh — the
 * battery cost of a "nice to have" widget is not acceptable. This returns the
 * union in a single small JSON, assembled from in-memory state plus two cheap
 * queries.
 *
 * Deliberately no expensive work here: no model calls, no network. The budget is
 * roughly "two indexed selects", so it stays well under 100ms.
 */
runtime.get('/widget/snapshot', async (c) => {
  const [status, snapshot, goals, approvals, feed, ideas] = await Promise.all([
    Promise.resolve(getAgentStatus()),
    Promise.resolve(getLiveSnapshot()),
    listGoals().catch(() => []),
    listApprovals('pending').catch(() => []),
    listFeed(1).catch(() => []),
    listIdeas('active').catch(() => []),
  ]);

  const activeGoals = goals
    .filter((goal) => goal.status === 'active' || goal.status === 'needs_input')
    .slice(0, 4)
    .map((goal) => {
      const steps = (goal.steps ?? []) as Array<{ done: boolean }>;
      return {
        id: goal.id,
        title: goal.title,
        progress: goal.progress,
        done: steps.filter((step) => step.done).length,
        total: steps.length,
      };
    });

  const latestFeed = feed[0];
  const nextEvent = snapshot?.calendarHint?.nextEventTitle
    ? {
        title: snapshot.calendarHint.nextEventTitle,
        at: snapshot.calendarHint.nextEventStartAt ?? new Date().toISOString(),
      }
    : null;

  return c.json({
    status: {
      state: status.state,
      text: status.statusText,
      activeTasks: status.activeTaskCount,
    },
    pendingApprovals: approvals.slice(0, 3).map((approval) => ({
      id: approval.id,
      title: String((approval.payload as { title?: unknown })?.title ?? approval.actionType),
      service: approval.actionType,
      risk: String((approval.payload as { riskLevel?: unknown })?.riskLevel ?? 'medium'),
    })),
    activeRun: (() => {
      const run = listActiveRuns()[0];
      return run ? { label: run.label ?? '处理中', startedAt: new Date(run.startedAt).toISOString() } : null;
    })(),
    nextEvent,
    goals: activeGoals,
    briefing: latestFeed
      ? { title: latestFeed.title, bullets: latestFeed.summaryBullets ?? [] }
      : null,
    suggestionCount: ideas.length,
    // Widgets cannot read the theme context either; the server just tells them
    // whether the user is currently reachable without a buzz.
    quiet: status.state === 'waiting_approval' || snapshot?.calendarHint?.isInMeetingNow === true,
    updatedAt: new Date().toISOString(),
  });
});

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

runtime.get('/scheduler', async (c) => c.json(await getSchedulerSnapshot()));

runtime.get('/usage', async (c) => {
  const usage = await readUsage();
  return c.json({ ...usage, activeRuns: activeRunCount() });
});

async function handleSetBudget(c: { req: { json: <T>() => Promise<T> }; json: (data: unknown, status?: number) => Response }) {
  const body = await c.req.json<{ dailyBudgetCny?: unknown }>().catch(() => ({} as { dailyBudgetCny?: unknown }));
  const raw = Number(body.dailyBudgetCny);
  if (!Number.isFinite(raw) || raw < 0.1 || raw > 100_000) {
    return c.json({ error: '每日推理预算需为 0.1 ~ 100000 之间的数字' }, 400);
  }
  const usage = await writeDailyBudgetCny(raw);
  return c.json({ ...usage, activeRuns: activeRunCount() });
}

runtime.put('/usage/budget', handleSetBudget as never);
runtime.post('/usage/budget', handleSetBudget as never);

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
