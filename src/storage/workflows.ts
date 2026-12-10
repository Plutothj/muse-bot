import { desc, eq, sql } from 'drizzle-orm';

import { db } from '../db/index.js';
import { userWorkflows, workflowRuns } from '../db/schema.js';
import type {
  WorkflowDefinition,
  WorkflowRecord,
  WorkflowRunRecord,
  WorkflowStatus,
} from '../types/spaces.js';

function toWorkflow(row: typeof userWorkflows.$inferSelect): WorkflowRecord {
  const definition = (row.definition ?? {}) as unknown as WorkflowDefinition;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    trigger: definition.trigger ?? { type: 'manual', humanLabel: '手动触发' },
    steps: definition.steps ?? [],
    outputSurface: definition.outputSurface ?? 'feed',
    nextRunAt: row.nextRunAt ?? undefined,
    timezone: row.timezone ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function createWorkflow(input: {
  id: string;
  name: string;
  description?: string;
  definition: WorkflowDefinition;
  enabled?: boolean;
}): Promise<WorkflowRecord> {
  const timestamp = new Date().toISOString();
  await db
    .insert(userWorkflows)
    .values({
      id: input.id,
      name: input.name,
      description: input.description ?? '',
      definition: input.definition as unknown as Record<string, unknown>,
      enabled: Boolean(input.enabled),
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .onConflictDoUpdate({
      target: userWorkflows.id,
      set: {
        name: input.name,
        description: input.description ?? '',
        definition: input.definition as unknown as Record<string, unknown>,
      },
    });
  const created = await getWorkflow(input.id);
  if (!created) throw new Error('workflow insert failed');
  return created;
}

export async function getWorkflow(id: string): Promise<WorkflowRecord | null> {
  const rows = await db.select().from(userWorkflows).where(eq(userWorkflows.id, id));
  return rows[0] ? toWorkflow(rows[0]) : null;
}

export async function listWorkflows(): Promise<WorkflowRecord[]> {
  const rows = await db.select().from(userWorkflows).orderBy(desc(userWorkflows.updatedAt));
  return rows.map(toWorkflow);
}

export async function setWorkflowEnabled(
  id: string,
  enabled: boolean,
): Promise<WorkflowRecord | null> {
  // Re-enabling starts a clean slate: stale failure counts must not auto-disable
  // the workflow again on its first hiccup.
  await db
    .update(userWorkflows)
    .set({ enabled, updatedAt: new Date().toISOString(), ...(enabled ? { consecutiveFailures: 0 } : {}) })
    .where(eq(userWorkflows.id, id));
  return getWorkflow(id);
}

export async function deleteWorkflow(id: string): Promise<void> {
  await db.delete(workflowRuns).where(eq(workflowRuns.workflowId, id));
  await db.delete(userWorkflows).where(eq(userWorkflows.id, id));
}

export async function recordWorkflowRun(input: {
  id: string;
  workflowId: string;
  status: WorkflowStatus;
  logs: WorkflowRunRecord['logs'];
  outputRef?: string;
  /** Engine linkage, present only for runs backed by a native Mastra workflow. */
  mastraRunId?: string | null;
  suspendedStepId?: string | null;
  workflowName?: string | null;
  pendingApprovalId?: string | null;
  startedAt: string;
  finishedAt?: string;
}): Promise<void> {
  await db
    .insert(workflowRuns)
    .values({
      id: input.id,
      workflowId: input.workflowId,
      status: input.status,
      logs: input.logs as unknown as unknown[],
      outputRef: input.outputRef ?? null,
      mastraRunId: input.mastraRunId ?? null,
      suspendedStepId: input.suspendedStepId ?? null,
      workflowName: input.workflowName ?? null,
      pendingApprovalId: input.pendingApprovalId ?? null,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt ?? null,
    })
    .onConflictDoUpdate({
      target: workflowRuns.id,
      set: {
        status: input.status,
        logs: input.logs as unknown as unknown[],
        outputRef: input.outputRef ?? null,
        // Undefined means "leave as is": a later status update must not wipe the
        // linkage that resume() still needs.
        ...(input.mastraRunId !== undefined ? { mastraRunId: input.mastraRunId } : {}),
        ...(input.suspendedStepId !== undefined ? { suspendedStepId: input.suspendedStepId } : {}),
        ...(input.workflowName !== undefined ? { workflowName: input.workflowName } : {}),
        ...(input.pendingApprovalId !== undefined
          ? { pendingApprovalId: input.pendingApprovalId }
          : {}),
        finishedAt: input.finishedAt ?? null,
      },
    });
  await db
    .update(userWorkflows)
    .set({ updatedAt: new Date().toISOString() })
    .where(eq(userWorkflows.id, input.workflowId));
}

/**
 * Finds the run parked on an approval.
 *
 * This is the bridge between "the user tapped approve" and "the engine has a
 * suspended snapshot to wake": the approval row alone does not know which
 * workflow run it belongs to, and the run must be findable after a restart, so
 * the mapping lives in the database rather than in a process map.
 */
export async function findSuspendedRunByApproval(
  approvalId: string,
): Promise<{
  id: string;
  workflowId: string;
  mastraRunId: string | null;
  suspendedStepId: string | null;
  workflowName: string | null;
} | null> {
  const rows = await db
    .select({
      id: workflowRuns.id,
      workflowId: workflowRuns.workflowId,
      mastraRunId: workflowRuns.mastraRunId,
      suspendedStepId: workflowRuns.suspendedStepId,
      workflowName: workflowRuns.workflowName,
    })
    .from(workflowRuns)
    .where(eq(workflowRuns.pendingApprovalId, approvalId))
    .limit(1);
  return rows[0] ?? null;
}

/** Clears the approval linkage once a run has moved past it. */
export async function clearRunApproval(runId: string): Promise<void> {
  await db.update(workflowRuns).set({ pendingApprovalId: null }).where(eq(workflowRuns.id, runId));
}

export async function listWorkflowRuns(
  workflowId: string,
  limit = 10,
): Promise<WorkflowRunRecord[]> {
  const rows = await db
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.workflowId, workflowId))
    .orderBy(desc(workflowRuns.startedAt))
    .limit(limit);
  return rows.map(toRunRecord);
}

/** One run by business id; used when resuming from an approval. */
export async function getWorkflowRun(runId: string): Promise<WorkflowRunRecord | null> {
  const rows = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).limit(1);
  return rows[0] ? toRunRecord(rows[0]) : null;
}

function toRunRecord(row: typeof workflowRuns.$inferSelect): WorkflowRunRecord {
  return {
    id: row.id,
    workflowId: row.workflowId,
    status: row.status as WorkflowStatus,
    logs: (row.logs ?? []) as WorkflowRunRecord['logs'],
    outputRef: row.outputRef ?? undefined,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt ?? undefined,
  };
}

/**
 * Tracks the failure streak and auto-disables a workflow after 3 consecutive
 * failures, so a broken automation cannot wake the user up every night.
 */
export async function bumpWorkflowOutcome(
  workflowId: string,
  ok: boolean,
): Promise<{ disabled: boolean; consecutiveFailures: number }> {
  if (ok) {
    await db
      .update(userWorkflows)
      .set({ consecutiveFailures: 0 })
      .where(eq(userWorkflows.id, workflowId));
    return { disabled: false, consecutiveFailures: 0 };
  }

  await db
    .update(userWorkflows)
    .set({ consecutiveFailures: sql`${userWorkflows.consecutiveFailures} + 1` })
    .where(eq(userWorkflows.id, workflowId));

  const rows = await db
    .select({ failures: userWorkflows.consecutiveFailures })
    .from(userWorkflows)
    .where(eq(userWorkflows.id, workflowId));
  const failures = rows[0]?.failures ?? 0;

  if (failures >= 3) {
    await db
      .update(userWorkflows)
      .set({ enabled: false })
      .where(eq(userWorkflows.id, workflowId));
    return { disabled: true, consecutiveFailures: failures };
  }
  return { disabled: false, consecutiveFailures: failures };
}

export type WorkflowWithLastRun = WorkflowRecord & {
  lastRunAt?: string;
  lastRunStatus?: WorkflowStatus;
};

/** Workflows annotated with their most recent run, for the drawer list. */
export async function listWorkflowsWithLastRun(): Promise<WorkflowWithLastRun[]> {
  const workflows = await listWorkflows();
  return Promise.all(
    workflows.map(async (workflow) => {
      const runs = await listWorkflowRuns(workflow.id, 1);
      return {
        ...workflow,
        lastRunAt: runs[0]?.startedAt,
        lastRunStatus: runs[0]?.status,
      };
    }),
  );
}
