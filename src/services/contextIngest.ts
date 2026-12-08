import type { ContextEventEnvelope, LiveContextSnapshot } from '../types/context.js';
import { recordEvent } from '../storage/events.js';
import { setLiveSnapshot } from './liveContext.js';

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
  };
}

const seen = new Set<string>();

export async function ingestContextEvents(
  events: ContextEventEnvelope[],
): Promise<{ accepted: number; deduped: number }> {
  let accepted = 0;
  let deduped = 0;

  for (const event of events) {
    if (!event?.eventId || seen.has(event.eventId)) {
      deduped += 1;
      continue;
    }
    seen.add(event.eventId);
    if (seen.size > 2000) seen.clear();

    const merged = merge(null, event.snapshotDelta ?? {});
    const { getLiveSnapshot } = await import('./liveContext.js');
    setLiveSnapshot(merge(getLiveSnapshot(), merged));

    await recordEvent({
      kind: event.type,
      reference: event.eventId,
      title: event.type,
      body: JSON.stringify(event.payload ?? {}),
    });
    accepted += 1;
  }

  return { accepted, deduped };
}
