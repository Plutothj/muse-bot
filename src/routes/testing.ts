import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';

import { createApproval, getApproval, listApprovals } from '../storage/spaces.js';
import { newApprovalId, waitForApproval, pendingApprovalCount } from '../services/approvalBroker.js';
import { pushToClients } from '../services/serverPush.js';
import { decideProactive } from '../services/proactiveEngine.js';
import { readProactivity } from '../services/proactiveSettings.js';
import { getLiveSnapshot } from '../services/liveContext.js';
import type { ContextEventEnvelope } from '../types/context.js';

/**
 * Diagnostics for end-to-end verification.
 *
 * Mounted only when `MUSE_TEST_ENDPOINTS=1`, never in production. They let a
 * test drive the same code paths the agent uses without spending model tokens.
 */
const testing = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

testing.post('/approval', async (c) => {
  const body = await c.req
    .json<{ title?: string; serviceName?: string; actionType?: string; timeoutMs?: number }>()
    .catch(
      () =>
        ({}) as { title?: string; serviceName?: string; actionType?: string; timeoutMs?: number },
    );

  const approvalId = newApprovalId();
  await createApproval({
    id: approvalId,
    threadId: 'main',
    actionType: body.actionType ?? 'other',
    payload: { title: body.title ?? '测试审批', serviceName: body.serviceName ?? 'Muse' },
  });
  pushToClients({
    type: 'approval_request',
    approvalId,
    threadId: 'main',
    payload: { approvalId, title: body.title ?? '测试审批' },
  });

  // Park a waiter in this process so the HTTP resolve has something to wake.
  const decision = await waitForApproval(approvalId, body.timeoutMs ?? 20_000);
  return c.json({ approvalId, decision, pending: pendingApprovalCount() });
});

testing.get('/approvals', async (c) => c.json({ approvals: await listApprovals(), pending: pendingApprovalCount() }));

testing.get('/approvals/:id', async (c) => {
  const approval = await getApproval(c.req.param('id'));
  if (!approval) return c.json({ error: 'not found' }, 404);
  return c.json(approval);
});

/** Runs the proactive gate without delivering, to assert tier decisions. */
testing.post('/proactive/decide', async (c) => {
  const body = await c.req.json<{
    event: ContextEventEnvelope;
    lastDelivered?: Record<string, number>;
    nowIso?: string;
  }>();
  const settings = await readProactivity();
  const live = getLiveSnapshot();
  // Fold the event's own delta in so the gate sees what it would after ingest.
  const delta = body.event?.snapshotDelta ?? {};
  const snapshot = live
    ? {
        ...live,
        ...delta,
        location: { ...live.location, ...delta.location },
        motion: { ...live.motion, ...delta.motion },
        device: { ...live.device, ...delta.device },
        calendarHint: { ...live.calendarHint, ...delta.calendarHint },
      }
    : delta;
  const decision = decideProactive({
    event: body.event,
    snapshot,
    settings,
    lastDelivered: body.lastDelivered ?? {},
    now: body.nowIso ? new Date(body.nowIso) : undefined,
  });
  return c.json({ decision, settings });
});

export default testing;
