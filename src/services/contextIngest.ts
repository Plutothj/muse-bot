import { db } from '../db/index.js';
import { contextEvents } from '../db/schema.js';
import type { ContextEventEnvelope, LiveContextSnapshot } from '../types/context.js';
import { recordEvent } from '../storage/events.js';
import { getLiveSnapshot, setLiveSnapshot } from './liveContext.js';
import { evaluateAndDeliver } from './proactiveDelivery.js';
import { pushToClients } from './serverPush.js';
import { acceptLocalProactiveReceipt } from './localProactiveReceipt.js';

function merge(current: LiveContextSnapshot | null, delta: LiveContextSnapshot): LiveContextSnapshot {
  return {
    ...current,
    ...delta,
    updatedAt: new Date().toISOString(),
    location: { ...current?.location, ...delta.location },
    motion: { ...current?.motion, ...delta.motion },
    health: { ...current?.health, ...delta.health },
    device: { ...current?.device, ...delta.device },
    calendarHint: { ...current?.calendarHint, ...delta.calendarHint },
    permissions: { ...current?.permissions, ...delta.permissions },
    localSignals: delta.localSignals
      ? { ...current?.localSignals, ...delta.localSignals }
      : current?.localSignals,
  };
}

const seen = new Set<string>();

export type IngestResult = {
  accepted: number;
  deduped: number;
  deliveries: Array<{ eventId: string; delivered: string; tier: number; reason?: string }>;
};

/**
 * Accepts a batch of device context events: persists them, merges the snapshot
 * delta, and runs each through the proactive gate.
 *
 * Deduplication is in-memory by eventId; the device retries on reconnect, so
 * the same event arriving twice must not double-trigger a notification.
 */
export async function ingestContextEvents(events: ContextEventEnvelope[]): Promise<IngestResult> {
  let accepted = 0;
  let deduped = 0;
  const deliveries: IngestResult['deliveries'] = [];

  for (const event of events) {
    if (!event?.eventId || seen.has(event.eventId)) {
      deduped += 1;
      continue;
    }
    seen.add(event.eventId);
    if (seen.size > 2000) seen.clear();

    if (event.snapshotDelta && Object.keys(event.snapshotDelta).length > 0) {
      setLiveSnapshot(merge(getLiveSnapshot(), event.snapshotDelta));
      pushToClients({ type: 'context_snapshot', snapshot: event.snapshotDelta });
    }

    await recordEvent({
      kind: event.type,
      reference: event.eventId,
      title: event.type,
      body: JSON.stringify(event.payload ?? {}),
    });
    await db
      .insert(contextEvents)
      .values({
        eventId: event.eventId,
        kind: event.type,
        payload: event.payload ?? {},
        occurredAt: event.occurredAt || new Date().toISOString(),
      })
      .onConflictDoNothing()
      .catch(() => undefined);
    accepted += 1;

    let deviceHandled: boolean;
    try {
      deviceHandled = await acceptLocalProactiveReceipt(event.payload?.__localProactive);
    } catch (error) {
      seen.delete(event.eventId);
      throw error;
    }
    try {
      if (deviceHandled) {
        deliveries.push({ eventId: event.eventId, delivered: 'device', tier: 0, reason: '端侧已判断，云端不重复发声' });
        continue;
      }
      const outcome = await evaluateAndDeliver(event);
      deliveries.push({
        eventId: event.eventId,
        delivered: outcome.delivered,
        tier: outcome.decision.tier,
        reason: outcome.decision.reason,
      });
    } catch (error) {
      console.warn(`[contextIngest] proactive delivery failed for ${event.type}`, error);
    }
  }

  if (events.some((event) => event?.type === 'activity.ended')) {
    void import('./contextProfileLearning.js')
      .then(({ learnProfileFromActivity }) => learnProfileFromActivity())
      .catch((error) => console.warn('[contextIngest] profile learning failed', error));
  }

  return { accepted, deduped, deliveries };
}
