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
      startedAt: input.startedAt,
      finishedAt: input.finishedAt ?? null,
    })
    .onConflictDoUpdate({
      target: workflowRuns.id,
      set: {
        status: input.status,
        logs: input.logs as unknown as unknown[],
        outputRef: input.outputRef ?? null,
        finishedAt: input.finishedAt ?? null,
      },
    });
  await db
    .update(userWorkflows)
    .set({ updatedAt: new Date().toISOString() })
    .where(eq(userWorkflows.id, input.workflowId));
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
  return rows.map((row) => ({
    id: row.id,
    workflowId: row.workflowId,
    status: row.status as WorkflowStatus,
    logs: (row.logs ?? []) as WorkflowRunRecord['logs'],
    outputRef: row.outputRef ?? undefined,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt ?? undefined,
  }));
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
