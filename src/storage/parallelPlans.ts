import { eq } from 'drizzle-orm';

import { db } from '../db/index.js';
import { parallelPlanRuns } from '../db/schema.js';
import type { ParallelPlanState } from '../services/parallelPlan.js';

/**
 * Index + latest card snapshot for a plan.
 *
 * Deliberately thin: the engine owns per-lane progress in `mastra.db`. This row
 * exists so (a) a reconnecting client can re-render the card and (b) `resume`
 * can find the engine run after a restart. It is never the source of truth for
 * what has executed — writing a second state machine here is the thing this
 * migration removes.
 */

export type PlanRunStatus = 'running' | 'done' | 'failed' | 'cancelled';

export async function savePlanState(
  state: ParallelPlanState,
  options: { mastraRunId?: string | null; status?: PlanRunStatus } = {},
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .insert(parallelPlanRuns)
    .values({
      planId: state.planId,
      threadId: state.threadId,
      goalSummary: state.goalSummary,
      mastraRunId: options.mastraRunId ?? null,
      status: options.status ?? 'running',
      state: state as unknown as Record<string, unknown>,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: parallelPlanRuns.planId,
      set: {
        status: options.status ?? 'running',
        state: state as unknown as Record<string, unknown>,
        updatedAt: now,
        ...(options.mastraRunId !== undefined ? { mastraRunId: options.mastraRunId } : {}),
      },
    });
}

/**
 * Updates only the linkage columns, leaving `state_json` alone.
 *
 * Writing the whole state here would clobber lane progress: the caller's copy
 * was read before the lanes started, and a lane that reported `running` in the
 * meantime would be silently reset to `pending`.
 */
export async function updatePlanRunMeta(
  planId: string,
  patch: { mastraRunId?: string | null; status?: PlanRunStatus },
): Promise<void> {
  await db
    .update(parallelPlanRuns)
    .set({
      updatedAt: new Date().toISOString(),
      ...(patch.mastraRunId !== undefined ? { mastraRunId: patch.mastraRunId } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
    })
    .where(eq(parallelPlanRuns.planId, planId));
}

export async function loadPlanState(planId: string): Promise<ParallelPlanState | null> {
  const rows = await db
    .select()
    .from(parallelPlanRuns)
    .where(eq(parallelPlanRuns.planId, planId))
    .limit(1);
  return rows[0] ? (rows[0].state as unknown as ParallelPlanState) : null;
}

export async function loadPlanRun(planId: string): Promise<{
  state: ParallelPlanState;
  status: PlanRunStatus;
  mastraRunId: string | null;
} | null> {
  const rows = await db
    .select()
    .from(parallelPlanRuns)
    .where(eq(parallelPlanRuns.planId, planId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    state: row.state as unknown as ParallelPlanState,
    status: row.status as PlanRunStatus,
    mastraRunId: row.mastraRunId,
  };
}
