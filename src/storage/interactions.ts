import { and, eq, sql } from 'drizzle-orm';

import { db } from '../db/index.js';
import { interactions } from '../db/schema.js';

/**
 * Storage for zero-risk interaction answers.
 *
 * Two different shapes share one table because they differ only in whether
 * something is waiting for them:
 *   - a chat-turn interaction is answered into the conversation; the row is a
 *     record of what was asked and what came back;
 *   - a workflow-bound interaction has `mastraRunId`/`suspendedStepId` set, and
 *     the answer is what wakes the parked step.
 */

export type InteractionRow = {
  id: string;
  threadId: string;
  kind: 'choice' | 'input' | 'takeover';
  status: 'pending' | 'resolved' | 'expired';
  value: unknown;
  displayLabel: string | null;
  workflowName: string | null;
  mastraRunId: string | null;
  suspendedStepId: string | null;
  createdAt: string;
  resolvedAt: string | null;
};

export async function createInteraction(input: {
  id: string;
  threadId: string;
  kind: InteractionRow['kind'];
  workflowName?: string | null;
  mastraRunId?: string | null;
  suspendedStepId?: string | null;
}): Promise<void> {
  await db.insert(interactions).values({
    id: input.id,
    threadId: input.threadId,
    kind: input.kind,
    status: 'pending',
    workflowName: input.workflowName ?? null,
    mastraRunId: input.mastraRunId ?? null,
    suspendedStepId: input.suspendedStepId ?? null,
    createdAt: new Date().toISOString(),
  });
}

export async function getInteraction(id: string): Promise<InteractionRow | null> {
  const rows = await db.select().from(interactions).where(eq(interactions.id, id)).limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    threadId: row.threadId,
    kind: row.kind as InteractionRow['kind'],
    status: row.status as InteractionRow['status'],
    value: row.value,
    displayLabel: row.displayLabel,
    workflowName: row.workflowName,
    mastraRunId: row.mastraRunId,
    suspendedStepId: row.suspendedStepId,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

/**
 * Records an answer, only if the row is still pending.
 *
 * Returns false when this call lost the race — two taps on the same card must
 * not both answer, for the same reason approvals use a conditional update.
 */
export async function resolveInteractionIfPending(input: {
  id: string;
  value: unknown;
  displayLabel: string;
}): Promise<boolean> {
  const result = await db.run(sql`
    UPDATE interactions
    SET status = 'resolved',
        value_json = ${JSON.stringify(input.value ?? null)},
        display_label = ${input.displayLabel},
        resolved_at = ${new Date().toISOString()}
    WHERE id = ${input.id} AND status = 'pending'
  `);
  return Number(result.rowsAffected ?? 0) > 0;
}

/** Updates interaction state from the client (skipped / expired). */
export async function markInteractionStatus(
  id: string,
  status: 'resolved' | 'expired',
): Promise<void> {
  await db
    .update(interactions)
    .set({ status, resolvedAt: new Date().toISOString() })
    .where(and(eq(interactions.id, id), eq(interactions.status, 'pending')));
}
