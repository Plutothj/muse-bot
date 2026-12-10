export type ActivityEvidence = { eventId: string; occurredAt: string; payload: Record<string, unknown> };

/** Aggregate only completed workouts, never raw sensors or screen-on guesses. */
export function exerciseHabitObservation(
  events: ActivityEvidence[],
  now = new Date(),
  timezone = 'UTC',
  learnedAfter?: string,
): { content: string; confidence: number; sourceRef: string } | null {
  let dateFormatter: Intl.DateTimeFormat;
  try { dateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }); }
  catch { dateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' }); }
  const cutoff = Math.max(now.getTime() - 14 * 864e5, Date.parse(learnedAfter ?? '') || 0);
  const days = new Set<string>();
  const activities = new Set<string>();
  const ids = new Set<string>();
  const evidenceIds: string[] = [];
  for (const event of events) {
    if (ids.has(event.eventId)) continue;
    ids.add(event.eventId);
    const time = new Date(event.occurredAt);
    if (!Number.isFinite(time.getTime()) || time.getTime() <= cutoff || time.getTime() > now.getTime()) continue;
    const { activity, durationMinutes, steps } = event.payload;
    const label = activity === 'running' || activity === '跑步' ? '跑步'
      : activity === 'walking' || activity === '快走' ? '快走' : null;
    if (!label || typeof durationMinutes !== 'number' || !Number.isFinite(durationMinutes) || durationMinutes < 12 || typeof steps !== 'number' || !Number.isFinite(steps) || steps < 1000) continue;
    days.add(dateFormatter.format(time));
    activities.add(label);
    evidenceIds.push(event.eventId);
  }
  if (days.size < 3) return null;
  return {
    content: `设备活动记录，置信度 0.7：近 14 天有 ${days.size} 天完成${[...activities].sort().join('、')}（截至 ${dateFormatter.format(now)}；可修正）`,
    confidence: 0.7,
    sourceRef: `activity.ended:${evidenceIds.slice(0, 12).join(',').slice(0, 800)}`,
  };
}

export function exerciseHabitFromEvents(events: ActivityEvidence[], now = new Date(), timezone = 'UTC', learnedAfter?: string): string | null {
  return exerciseHabitObservation(events, now, timezone, learnedAfter)?.content ?? null;
}
