import { and, desc, eq, gte } from 'drizzle-orm';
import { db } from '../db/index.js';
import { contextEvents } from '../db/schema.js';
import { listFacts, startMemorySourceTask } from '../storage/memory.js';
import { getLiveSnapshot } from './liveContext.js';
import { exerciseHabitObservation } from './exerciseHabit.js';
import { startProfileSourceTask, syncWorkingMemoryField } from './userProfile.js';

/** Uses events already accepted by the context channel; never collects data. */
export async function learnProfileFromActivity(): Promise<void> {
  const sourceTask = startProfileSourceTask();
  const memorySourceTask = startMemorySourceTask();
  const [facts, deleted] = await Promise.all([listFacts(), listFacts({ status: 'deleted' })]);
  // A self-reported exercise habit always wins over observed activity.
  if (facts.some((fact) => fact.factKey === 'exercise_habit' && fact.content.trim())) return;
  const lastDeletion = deleted.filter((fact) => fact.factKey === 'exercise_habit')
    .map((fact) => fact.updatedAt).sort().at(-1);
  const cutoff = Math.max(Date.now() - 14 * 864e5, Date.parse(lastDeletion ?? '') || 0);
  const rows = await db.select().from(contextEvents).where(and(
    eq(contextEvents.kind, 'activity.ended'),
    gte(contextEvents.occurredAt, new Date(cutoff).toISOString()),
  )).orderBy(desc(contextEvents.occurredAt)).limit(500);
  const observation = exerciseHabitObservation(rows, new Date(), getLiveSnapshot()?.timezone, lastDeletion);
  if (observation) await syncWorkingMemoryField('exercise_habit', observation.content, {
    onlyIfMissing: true, sourceTask, memorySourceTask,
    provenance: { confidence: observation.confidence, sourceRef: observation.sourceRef },
  });
}
