import { and, desc, eq, lt } from 'drizzle-orm';

import { db } from '../db/index.js';
import { actionAuditLog, feedEditions, goals } from '../db/schema.js';
import type { AuditLogEntry, AuditActionType, RollbackResult } from '../types/audit.js';
import { getArtifactRow, removeArtifact, upsertArtifact } from '../storage/spaces.js';
import { getFact, restoreFact } from '../storage/memory.js';
import { invokeDeviceTool } from '../ws/deviceHub.js';

/**
 * Undo engine.
 *
 * Every reversible write records its "before" state here. Undoing restores that
 * state; irreversible actions (sent mail, payments) are logged but marked so the
 * UI can say so plainly instead of offering a button that cannot work.
 *
 * Default window is 7 days — old snapshots expire rather than pretending to be
 * undoable forever.
 */
const ROLLBACK_WINDOW_MS = Number(process.env.ROLLBACK_WINDOW_DAYS ?? 7) * 864e5;

const REVERSIBLE: Record<AuditActionType, boolean> = {
  calendar_upsert: true,
  memory_update: true,
  artifact_edit: true,
  expense_tag: true,
  goal_step: true,
  feed_write: true,
  external_send: false,
  payment: false,
  // Reaching another person cannot be taken back.
  sms_sent: false,
  call_placed: false,
};

export async function recordAction(input: {
  runId?: string;
  actionType: AuditActionType;
  summary: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  reversible?: boolean;
}): Promise<AuditLogEntry> {
  const id = `audit-${crypto.randomUUID()}`;
  const isReversible = input.reversible ?? REVERSIBLE[input.actionType] ?? false;
  const createdAt = new Date().toISOString();

  await db.insert(actionAuditLog).values({
    id,
    runId: input.runId ?? 'system',
    actionType: input.actionType,
    summary: input.summary,
    isReversible,
    beforeSnapshot: input.before ?? null,
    afterSnapshot: input.after ?? null,
    rollbackStatus: 'none',
    createdAt,
  });

  return {
    id,
    runId: input.runId ?? 'system',
    actionType: input.actionType,
    summary: input.summary,
    isReversible,
    beforeSnapshot: input.before ?? null,
    afterSnapshot: input.after ?? null,
    rollbackStatus: 'none',
    createdAt,
  };
}

export async function listAuditLogs(limit = 50): Promise<AuditLogEntry[]> {
  const rows = await db
    .select()
    .from(actionAuditLog)
    .orderBy(desc(actionAuditLog.createdAt))
    .limit(Math.min(Math.max(limit, 1), 200));

  return rows.map((row) => ({
    id: row.id,
    runId: row.runId,
    actionType: row.actionType as AuditActionType,
    summary: row.summary,
    isReversible: row.isReversible,
    beforeSnapshot: (row.beforeSnapshot ?? null) as Record<string, unknown> | null,
    afterSnapshot: (row.afterSnapshot ?? null) as Record<string, unknown> | null,
    rollbackStatus: row.rollbackStatus as AuditLogEntry['rollbackStatus'],
    createdAt: row.createdAt,
    rolledBackAt: row.rolledBackAt ?? undefined,
  }));
}

export async function getAuditLog(id: string): Promise<AuditLogEntry | null> {
  const rows = await db.select().from(actionAuditLog).where(eq(actionAuditLog.id, id));
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    runId: row.runId,
    actionType: row.actionType as AuditActionType,
    summary: row.summary,
    isReversible: row.isReversible,
    beforeSnapshot: (row.beforeSnapshot ?? null) as Record<string, unknown> | null,
    afterSnapshot: (row.afterSnapshot ?? null) as Record<string, unknown> | null,
    rollbackStatus: row.rollbackStatus as AuditLogEntry['rollbackStatus'],
    createdAt: row.createdAt,
    rolledBackAt: row.rolledBackAt ?? undefined,
  };
}

/** Restores a goal's checklist to a recorded snapshot and recomputes progress. */
async function restoreGoalSteps(
  goalId: string,
  steps: Array<{ id: string; text?: string; done: boolean }>,
  fullRestore = false,
): Promise<void> {
  const rows = await db.select().from(goals).where(eq(goals.id, goalId));
  const row = rows[0];
  if (!row) throw new Error('目标不存在，可能已被删除');
  const nextSteps =
    fullRestore && steps.every((step) => typeof step.text === 'string')
      ? steps.map((step) => ({ id: step.id, text: step.text!, done: step.done }))
      : row.steps.map((step) => {
          const prev = steps.find((s) => s.id === step.id);
          return { ...step, done: prev ? prev.done : step.done };
        });
  const done = nextSteps.filter((step) => step.done).length;
  const progress = nextSteps.length === 0 ? row.progress : Math.round((done / nextSteps.length) * 100);
  await db
    .update(goals)
    .set({ steps: nextSteps, progress, updatedAt: new Date().toISOString() })
    .where(eq(goals.id, goalId));
}

/**
 * Removes a row written through an append-only audit action.
 *
 * Feed editions have their own table; expense tags are not persisted yet, so the
 * clean failure is honest instead of silently "succeeding".
 */
async function removeTaggedRecord(actionType: AuditActionType, id: string): Promise<void> {
  if (actionType === 'feed_write') {
    await db.delete(feedEditions).where(eq(feedEditions.id, id));
    return;
  }
  throw new Error('该记录尚未持久化，无法撤销');
}

/** Per-action undo implementations. Throwing surfaces a real failure to the UI. */
async function undo(entry: AuditLogEntry): Promise<string> {
  const before = (entry.beforeSnapshot ?? {}) as Record<string, unknown>;

  switch (entry.actionType) {
    case 'calendar_upsert': {
      // New event (no prior snapshot) → delete it; edit → restore old fields.
      const eventId = String(before.eventId ?? '');
      if (!before.existed) {
        if (!eventId) throw new Error('缺少事件 ID，无法撤销');
        const result = await invokeDeviceTool({
          tool: 'device.calendar_delete_event',
          args: { eventId, titleSnapshot: String(before.title ?? '') },
          requiresUserConfirm: true,
          preApproved: true,
        });
        if (!result.ok) throw new Error(result.error ?? '删除日程失败');
        return '已删除新建的日程';
      }
      const result = await invokeDeviceTool({
        tool: 'device.calendar_upsert_event',
        args: {
          eventId,
          title: String(before.title ?? ''),
          startDateIso: String(before.startDateIso ?? ''),
          endDateIso: String(before.endDateIso ?? ''),
          location: before.location,
          notes: before.notes,
        },
        requiresUserConfirm: true,
        preApproved: true,
      });
      if (!result.ok) throw new Error(result.error ?? '恢复日程失败');
      return '已恢复日程原内容';
    }

    case 'artifact_edit': {
      const artifactId = String(before.id ?? '');
      if (!artifactId) throw new Error('缺少 Artifact ID');
      if (before.htmlContent === null || before.htmlContent === undefined) {
        // The artifact did not exist before: remove it.
        await removeArtifact(artifactId);
        return '已移除本次新建的 Artifact';
      }
      await upsertArtifact({
        id: artifactId,
        title: String(before.title ?? 'Artifact'),
        type: (before.type as never) ?? 'document',
        summary: String(before.summary ?? ''),
        htmlContent: String(before.htmlContent),
        fileUrl: before.fileUrl ? String(before.fileUrl) : undefined,
        goalId: before.goalId ? String(before.goalId) : undefined,
      });
      return '已回退到修改前版本';
    }

    case 'memory_update': {
      const supersededId = before.supersededId ? String(before.supersededId) : '';
      const newFactId = before.newFactId ? String(before.newFactId) : '';
      if (!supersededId) {
        if (newFactId) {
          const fact = await getFact(newFactId);
          if (fact) {
            // No prior value existed: deactivate the new one.
            await restoreFact(newFactId, newFactId);
          }
        }
        return '已移除本次新增的记忆';
      }
      await restoreFact(supersededId, newFactId || undefined);
      return '已恢复被覆盖的旧记忆';
    }

    case 'goal_step': {
      // Snapshot carries the step flags (or full step list when added by the Proactive Brain).
      const goalId = String(before.goalId ?? '');
      const steps = Array.isArray(before.steps) ? before.steps : null;
      if (!goalId || !steps) throw new Error('缺少目标步骤快照，无法撤销');
      await restoreGoalSteps(
        goalId,
        steps as Array<{ id: string; text?: string; done: boolean }>,
        Boolean(before.fullRestore),
      );
      return '已还原目标步骤状态';
    }

    case 'feed_write':
    case 'expense_tag': {
      // Both are append-only records tagged to the user: undoing means removing
      // the row that was added, which the snapshot identifies by id.
      const id = String(before.ref ?? before.id ?? '');
      if (!id) throw new Error('缺少记录 ID，无法撤销');
      await removeTaggedRecord(entry.actionType, id);
      return '已移除本次写入的记录';
    }

    default:
      // expense_tag / goal_step roll back by restoring the recorded field; the
      // caller wrote those values through the generic path below.
      throw new Error(`暂不支持撤销该操作：${entry.actionType}`);
  }
}

export async function rollbackAction(id: string): Promise<RollbackResult> {
  const entry = await getAuditLog(id);
  if (!entry) return { ok: false, status: 404, error: '记录不存在' };
  if (!entry.isReversible) {
    return {
      ok: false,
      status: 400,
      error: '该操作已在外部生效（如已发出的消息），无法撤销',
    };
  }
  if (entry.rollbackStatus !== 'none') {
    return { ok: false, status: 400, error: '该操作已撤销或已过期' };
  }
  if (Date.now() - new Date(entry.createdAt).getTime() > ROLLBACK_WINDOW_MS) {
    await db
      .update(actionAuditLog)
      .set({ rollbackStatus: 'expired' })
      .where(eq(actionAuditLog.id, id));
    return { ok: false, status: 400, error: '超出可撤销时间窗口' };
  }

  try {
    const message = await undo(entry);
    const rolledBackAt = new Date().toISOString();
    await db
      .update(actionAuditLog)
      .set({ rollbackStatus: 'rolled_back', rolledBackAt })
      .where(and(eq(actionAuditLog.id, id), eq(actionAuditLog.rollbackStatus, 'none')));
    if (entry.runId.startsWith('proactive-brain:')) {
      const dedupTopic = entry.runId.slice('proactive-brain:'.length) || undefined;
      void import('./proactiveState.js')
        .then(({ recordProactiveFeedback }) =>
          recordProactiveFeedback({
            action: 'undone_auto_action',
            eventType: entry.actionType,
            dedupTopic,
            title: entry.summary,
          }),
        )
        .catch(() => undefined);
    }
    return { ok: true, status: 200, message, rolledBackAt };
  } catch (error) {
    return {
      ok: false,
      status: 400,
      error: error instanceof Error ? error.message : '撤销失败',
    };
  }
}

/** Marks stale reversible entries as expired so the UI stops offering undo. */
export async function expireStaleAudits(): Promise<number> {
  const cutoff = new Date(Date.now() - ROLLBACK_WINDOW_MS).toISOString();
  // Filter in SQL by the cutoff; the previous version selected every open
  // entry and compared dates in JS, and its duplicate `rollbackStatus` clause
  // meant the time bound was never applied in the query at all.
  const result = await db
    .update(actionAuditLog)
    .set({ rollbackStatus: 'expired' })
    .where(
      and(
        eq(actionAuditLog.rollbackStatus, 'none'),
        eq(actionAuditLog.isReversible, true),
        lt(actionAuditLog.createdAt, cutoff),
      ),
    )
    .returning({ id: actionAuditLog.id });
  return result.length;
}
