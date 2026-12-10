import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';

import { createApproval, getApproval, listApprovals } from '../storage/spaces.js';
import { newApprovalId, waitForApproval, pendingApprovalCount } from '../services/approvalBroker.js';
import { pushToClients } from '../services/serverPush.js';
import { decideProactive } from '../services/proactiveEngine.js';
import { readProactivity } from '../services/proactiveSettings.js';
import { getLiveSnapshot, setLiveSnapshot } from '../services/liveContext.js';
import { isCommsDryRun, setCommsDryRun } from '../ws/deviceHub.js';
import type { ContextEventEnvelope, LiveContextSnapshot } from '../types/context.js';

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

/**
 * Fires one autonomous Proactive Butler tick immediately.
 *
 * Lets a local machine or the server verify the 17:30 commute judgement without
 * waiting for the real cron. `force` skips the quiet-hours / meeting / driving
 * short-circuits (the daily budget still applies).
 */
testing.post('/butler/tick', async (c) => {
  const body = (await c.req
    .json<{ force?: boolean; reason?: string }>()
    .catch(() => ({}))) as { force?: boolean; reason?: string };
  const { runProactiveButlerTick } = await import('../services/proactiveButler.js');
  const outcome = await runProactiveButlerTick({
    force: body.force ?? true,
    reason: body.reason ?? 'manual_test',
  });
  return c.json(outcome);
});

/**
 * Injects a partial live snapshot.
 *
 * The phone normally owns this state; a protocol test needs to say "the user is
 * at these coordinates with this precision" without waiting for a real GPS fix.
 * Nested groups are merged so a patch can carry just `location`.
 */
testing.post('/snapshot', async (c) => {
  const patch = await c.req
    .json<Partial<LiveContextSnapshot>>()
    .catch(() => ({} as Partial<LiveContextSnapshot>));
  const current = getLiveSnapshot();
  const merged = {
    ...(current ?? {}),
    ...patch,
    location: { ...(current?.location ?? {}), ...(patch.location ?? {}) },
    motion: { ...(current?.motion ?? {}), ...(patch.motion ?? {}) },
    health: { ...(current?.health ?? {}), ...(patch.health ?? {}) },
    device: { ...(current?.device ?? {}), ...(patch.device ?? {}) },
    calendarHint: { ...(current?.calendarHint ?? {}), ...(patch.calendarHint ?? {}) },
  } as LiveContextSnapshot;
  setLiveSnapshot(merged);
  return c.json({ ok: true, snapshot: getLiveSnapshot() });
});

/**
 * Turns SMS / call dispatch into a dry run.
 *
 * Approval checks and number screening still run in full; only the final hop to
 * the phone is replaced with a synthetic success, so an E2E run cannot message
 * a real person.
 */
testing.post('/comms-dry-run', async (c) => {
  const body = (await c.req
    .json<{ enabled?: boolean }>()
    .catch(() => ({}))) as { enabled?: boolean };
  setCommsDryRun(Boolean(body.enabled));
  return c.json({ ok: true, commsDryRun: isCommsDryRun() });
});

/** Broadcasts an arbitrary server push, for asserting banner / card UI. */
testing.post('/push', async (c) => {
  const payload = await c.req.json().catch(() => ({}));
  const delivered = pushToClients(payload as never);
  return c.json({ ok: true, delivered });
});

export default testing;
