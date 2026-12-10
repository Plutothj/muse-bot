import { and, asc, desc, eq, gt, lte, sql } from 'drizzle-orm';

import { db } from '../db/index.js';
import {
  approvals,
  artifacts,
  chatMessageEvents,
  chatMessages,
  feedEditions,
  goals,
  ideas,
  threads,
} from '../db/schema.js';
import type {
  ApprovalRecord,
  ApprovalScope,
  ApprovalStatus,
  ArtifactRecord,
  ArtifactType,
  ChatMessageRecord,
  ChatMessageStatus,
  ChatRole,
  FeedRecord,
  GoalRecord,
  GoalStatus,
  IdeaRecord,
  IdeaStatus,
  ThreadRecord,
  ThreadStatus,
} from '../types/spaces.js';

function now(): string {
  return new Date().toISOString();
}

const MAIN_THREAD_ID = 'main';

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

export async function ensureMainThread(): Promise<void> {
  const existing = await db
    .select({ id: threads.id })
    .from(threads)
    .where(eq(threads.id, MAIN_THREAD_ID));
  if (existing.length > 0) return;
  await db
    .insert(threads)
    .values({ id: MAIN_THREAD_ID, title: '主对话', isMain: true, status: 'idle', updatedAt: now() })
    .onConflictDoNothing();
}

function toThread(row: typeof threads.$inferSelect): ThreadRecord {
  return {
    id: row.id,
    title: row.title,
    isMain: row.isMain,
    status: row.status as ThreadStatus,
    updatedAt: row.updatedAt,
  };
}

export async function listThreads(): Promise<ThreadRecord[]> {
  const rows = await db
    .select()
    .from(threads)
    .orderBy(desc(threads.isMain), desc(threads.updatedAt));
  return rows.map(toThread);
}

export async function createThread(input: { id?: string; title?: string }): Promise<ThreadRecord> {
  const id = input.id?.trim() || `thread-${crypto.randomUUID()}`;
  const title = input.title?.trim() || '新的侧边对话';
  const updatedAt = now();
  await db
    .insert(threads)
    .values({ id, title, isMain: false, status: 'idle', updatedAt })
    .onConflictDoUpdate({ target: threads.id, set: { title, updatedAt } });
  return { id, title, isMain: false, status: 'idle', updatedAt };
}

export async function updateThread(
  id: string,
  patch: { title?: string; status?: ThreadStatus },
): Promise<ThreadRecord | null> {
  const set: Partial<typeof threads.$inferInsert> = { updatedAt: now() };
  if (patch.title !== undefined) set.title = patch.title;
  if (patch.status !== undefined) set.status = patch.status;
  await db.update(threads).set(set).where(eq(threads.id, id));
  return getThread(id);
}

export async function deleteThread(id: string): Promise<void> {
  if (id === MAIN_THREAD_ID) return;
  await db.delete(chatMessages).where(eq(chatMessages.threadId, id));
  await db.delete(threads).where(eq(threads.id, id));
}

export async function getThread(id: string): Promise<ThreadRecord | null> {
  const rows = await db.select().from(threads).where(eq(threads.id, id));
  return rows[0] ? toThread(rows[0]) : null;
}

export async function touchThread(id: string, status?: ThreadStatus): Promise<void> {
  const set: Partial<typeof threads.$inferInsert> = { updatedAt: now() };
  if (status) set.status = status;
  await db.update(threads).set(set).where(eq(threads.id, id));
}

// ---------------------------------------------------------------------------
// Messages + per-chunk event log (resume protocol)
// ---------------------------------------------------------------------------

function toMessage(row: typeof chatMessages.$inferSelect): ChatMessageRecord {
  return {
    id: row.id,
    threadId: row.threadId,
    role: row.role as ChatRole,
    parts: (row.parts ?? []) as unknown[],
    seq: row.seq,
    status: row.status as ChatMessageStatus,
    createdAt: row.createdAt,
  };
}

export async function createMessage(
  input: {
    id: string;
    threadId: string;
    role: ChatRole;
    parts?: unknown[];
    status?: ChatMessageStatus;
  },
  options?: {
    /** Retried sends can reuse the client id; keep the first row instead of failing. */
    ignoreDuplicate?: boolean;
  },
): Promise<ChatMessageRecord> {
  const createdAt = now();
  const status = input.status ?? 'done';
  const parts = input.parts ?? [];
  const insert = db.insert(chatMessages).values({
    id: input.id,
    threadId: input.threadId,
    role: input.role,
    parts,
    seq: 0,
    status,
    createdAt,
  });
  if (options?.ignoreDuplicate) {
    await insert.onConflictDoNothing();
  } else {
    await insert;
  }
  return {
    id: input.id,
    threadId: input.threadId,
    role: input.role,
    parts,
    seq: 0,
    status,
    createdAt,
  };
}

/** Appends one streamed chunk (with monotonically increasing seq) for replay. */
export async function appendMessageChunk(
  messageId: string,
  seq: number,
  chunk: unknown,
): Promise<void> {
  await db
    .insert(chatMessageEvents)
    .values({ messageId, seq, chunk, createdAt: now() })
    .onConflictDoUpdate({
      target: [chatMessageEvents.messageId, chatMessageEvents.seq],
      set: { chunk },
    });
  await db
    .update(chatMessages)
    .set({ seq: sql`MAX(${chatMessages.seq}, ${seq})` })
    .where(eq(chatMessages.id, messageId));
}

/** Persists the assembled parts + terminal status once the stream settles. */
export async function finalizeMessage(input: {
  id: string;
  parts: unknown[];
  status: ChatMessageStatus;
  seq: number;
}): Promise<void> {
  await db
    .update(chatMessages)
    .set({
      parts: input.parts,
      status: input.status,
      seq: sql`MAX(${chatMessages.seq}, ${input.seq})`,
    })
    .where(eq(chatMessages.id, input.id));
}

export async function listMessages(input: {
  threadId: string;
  before?: string;
  limit?: number;
}): Promise<ChatMessageRecord[]> {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 200);
  const where = input.before
    ? and(eq(chatMessages.threadId, input.threadId), lte(chatMessages.createdAt, input.before))
    : eq(chatMessages.threadId, input.threadId);

  const rows = await db
    .select()
    .from(chatMessages)
    .where(where)
    .orderBy(desc(chatMessages.createdAt))
    .limit(limit);

  // Newest-first for the LIMIT, oldest-first for the caller.
  return rows.map(toMessage).reverse();
}

export async function getMessage(id: string): Promise<ChatMessageRecord | null> {
  const rows = await db.select().from(chatMessages).where(eq(chatMessages.id, id));
  return rows[0] ? toMessage(rows[0]) : null;
}

/** Chunks the client has not seen yet, used by GET /v1/messages/:id/resume. */
export async function listMessageChunksAfter(
  messageId: string,
  afterSeq: number,
): Promise<Array<{ seq: number; chunk: unknown }>> {
  const rows = await db
    .select({ seq: chatMessageEvents.seq, chunk: chatMessageEvents.chunk })
    .from(chatMessageEvents)
    .where(and(eq(chatMessageEvents.messageId, messageId), gt(chatMessageEvents.seq, afterSeq)))
    .orderBy(asc(chatMessageEvents.seq));
  return rows.map((row) => ({ seq: row.seq, chunk: row.chunk }));
}

export async function pruneMessageChunks(messageId: string, keepAfterSeq: number): Promise<void> {
  await db
    .delete(chatMessageEvents)
    .where(
      and(eq(chatMessageEvents.messageId, messageId), lte(chatMessageEvents.seq, keepAfterSeq)),
    );
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

function toApproval(row: typeof approvals.$inferSelect): ApprovalRecord {
  return {
    id: row.id,
    threadId: row.threadId,
    actionType: row.actionType,
    payload: (row.payload ?? {}) as Record<string, unknown>,
    scope: row.scope as ApprovalScope,
    status: row.status as ApprovalStatus,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt ?? null,
  };
}

export async function createApproval(input: {
  id: string;
  threadId: string;
  actionType: string;
  payload: Record<string, unknown>;
  scope?: ApprovalScope;
}): Promise<ApprovalRecord> {
  const createdAt = now();
  await db
    .insert(approvals)
    .values({
      id: input.id,
      threadId: input.threadId,
      actionType: input.actionType,
      payload: input.payload,
      scope: input.scope ?? 'once',
      status: 'pending',
      createdAt,
    })
    .onConflictDoNothing();
  const created = await getApproval(input.id);
  if (!created) throw new Error('approval insert failed');
  return created;
}

export async function getApproval(id: string): Promise<ApprovalRecord | null> {
  const rows = await db.select().from(approvals).where(eq(approvals.id, id));
  return rows[0] ? toApproval(rows[0]) : null;
}

/**
 * Revokes a standing "always" grant.
 *
 * `resolveApproval` only touches pending rows, so an already-approved grant has
 * to be flipped directly. The scope is cleared too: leaving `always` in place
 * would keep it matching even though the status changed.
 */
export async function revokeStandingApproval(id: string): Promise<ApprovalRecord | null> {
  await db
    .update(approvals)
    .set({ status: 'rejected', scope: 'once', resolvedAt: now() })
    .where(and(eq(approvals.id, id), eq(approvals.status, 'approved')));
  return getApproval(id);
}

export async function resolveApproval(input: {
  id: string;
  status: 'approved' | 'rejected';
  scope?: ApprovalScope;
}): Promise<ApprovalRecord | null> {
  const set: Partial<typeof approvals.$inferInsert> = { status: input.status, resolvedAt: now() };
  if (input.scope) set.scope = input.scope;
  await db
    .update(approvals)
    .set(set)
    .where(and(eq(approvals.id, input.id), eq(approvals.status, 'pending')));
  return getApproval(input.id);
}

/**
 * Resolves an approval only if it is still pending.
 *
 * Returns true when this call is the one that flipped the row. Two taps on the
 * same card (app and notification action) can race, and only the conditional
 * UPDATE can arbitrate: a read-then-write would let both observe `pending` and
 * both resume a workflow, executing the gated step twice.
 */
export async function resolveApprovalIfPending(input: {
  id: string;
  status: 'approved' | 'rejected' | 'expired';
  scope?: ApprovalScope;
}): Promise<boolean> {
  const result = await db.run(sql`
    UPDATE approvals
    SET status = ${input.status},
        scope = ${input.scope ?? 'once'},
        resolved_at = ${now()}
    WHERE id = ${input.id} AND status = 'pending'
  `);
  return Number(result.rowsAffected ?? 0) > 0;
}

/**
 * Finds a still-valid "always allow" grant for an action category.
 *
 * This makes the 同类自动允许 scope real instead of cosmetic: once granted,
 * later actions of the same type skip the approval card.
 */
export async function findStandingApproval(input: {
  actionType: string;
  maxAgeMs?: number;
}): Promise<ApprovalRecord | null> {
  const maxAgeMs = input.maxAgeMs ?? 24 * 3600_000;
  const rows = await db
    .select()
    .from(approvals)
    .where(
      and(
        eq(approvals.actionType, input.actionType),
        eq(approvals.status, 'approved'),
        eq(approvals.scope, 'always'),
        gt(approvals.resolvedAt, new Date(Date.now() - maxAgeMs).toISOString()),
      ),
    )
    .orderBy(desc(approvals.resolvedAt))
    .limit(1);
  return rows[0] ? toApproval(rows[0]) : null;
}

export async function listApprovals(status?: ApprovalStatus): Promise<ApprovalRecord[]> {
  const rows = status
    ? await db
        .select()
        .from(approvals)
        .where(eq(approvals.status, status))
        .orderBy(desc(approvals.createdAt))
    : await db.select().from(approvals).orderBy(desc(approvals.createdAt));
  return rows.map(toApproval);
}

// ---------------------------------------------------------------------------
// Ideas
// ---------------------------------------------------------------------------

function toIdea(row: typeof ideas.$inferSelect): IdeaRecord {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    category: row.category as IdeaRecord['category'],
    isDaily: row.isDaily,
    contextHint: row.contextHint ?? undefined,
    promptToRun: row.promptToRun,
    status: row.status as IdeaStatus,
    createdAt: row.createdAt,
  };
}

export async function upsertIdea(
  input: Omit<IdeaRecord, 'createdAt' | 'status'> & { status?: IdeaStatus; createdAt?: string },
): Promise<IdeaRecord> {
  const createdAt = input.createdAt ?? now();
  const status = input.status ?? 'active';
  await db
    .insert(ideas)
    .values({
      id: input.id,
      title: input.title,
      description: input.description,
      category: input.category,
      isDaily: input.isDaily,
      contextHint: input.contextHint ?? null,
      promptToRun: input.promptToRun,
      status,
      createdAt,
    })
    .onConflictDoUpdate({
      target: ideas.id,
      set: {
        title: input.title,
        description: input.description,
        category: input.category,
        isDaily: input.isDaily,
        contextHint: input.contextHint ?? null,
        promptToRun: input.promptToRun,
        status,
      },
    });
  return { ...input, status, createdAt };
}

export async function listIdeas(status?: IdeaStatus): Promise<IdeaRecord[]> {
  const rows = status
    ? await db.select().from(ideas).where(eq(ideas.status, status)).orderBy(desc(ideas.createdAt))
    : await db.select().from(ideas).orderBy(desc(ideas.createdAt));
  return rows.map(toIdea);
}

export async function patchIdea(
  id: string,
  patch: Partial<
    Pick<
      IdeaRecord,
      'title' | 'description' | 'category' | 'isDaily' | 'contextHint' | 'promptToRun' | 'status'
    >
  >,
): Promise<IdeaRecord | null> {
  const set: Partial<typeof ideas.$inferInsert> = {};
  for (const key of [
    'title',
    'description',
    'category',
    'isDaily',
    'contextHint',
    'promptToRun',
    'status',
  ] as const) {
    if (key in patch) (set as Record<string, unknown>)[key] = patch[key];
  }
  if (Object.keys(set).length === 0) return null;
  await db.update(ideas).set(set).where(eq(ideas.id, id));
  const rows = await db.select().from(ideas).where(eq(ideas.id, id));
  return rows[0] ? toIdea(rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

function toGoal(row: typeof goals.$inferSelect): GoalRecord {
  return {
    id: row.id,
    title: row.title,
    progress: row.progress,
    status: row.status as GoalStatus,
    scheduleLabel: row.scheduleLabel ?? undefined,
    steps: (row.steps ?? []) as GoalRecord['steps'],
    updatedAt: row.updatedAt,
  };
}

export async function upsertGoal(input: {
  id: string;
  title: string;
  progress?: number;
  status?: GoalStatus;
  scheduleLabel?: string;
  steps?: GoalRecord['steps'];
}): Promise<GoalRecord> {
  const updatedAt = now();
  const existing = await db.select().from(goals).where(eq(goals.id, input.id));
  const steps = input.steps ?? ((existing[0]?.steps ?? []) as GoalRecord['steps']);

  await db
    .insert(goals)
    .values({
      id: input.id,
      title: input.title,
      progress: input.progress ?? 0,
      status: input.status ?? 'active',
      scheduleLabel: input.scheduleLabel ?? null,
      steps,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: goals.id,
      set: {
        title: input.title,
        // Undefined fields must keep their stored value on update.
        ...(input.progress !== undefined ? { progress: input.progress } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.scheduleLabel !== undefined ? { scheduleLabel: input.scheduleLabel } : {}),
        steps,
        updatedAt,
      },
    });

  const rows = await db.select().from(goals).where(eq(goals.id, input.id));
  return toGoal(rows[0]);
}

export async function listGoals(): Promise<GoalRecord[]> {
  const rows = await db.select().from(goals).orderBy(desc(goals.updatedAt));
  return rows.map(toGoal);
}

/** Single goal row, used when an edit needs the pre-change snapshot. */
export async function getGoalRow(id: string): Promise<GoalRecord | null> {
  const rows = await db.select().from(goals).where(eq(goals.id, id));
  return rows[0] ? toGoal(rows[0]) : null;
}

export async function patchGoal(
  id: string,
  patch: Partial<Pick<GoalRecord, 'title' | 'progress' | 'status' | 'scheduleLabel' | 'steps'>>,
): Promise<GoalRecord | null> {
  const set: Partial<typeof goals.$inferInsert> = { updatedAt: now() };
  if (patch.title !== undefined) set.title = patch.title;
  if (patch.progress !== undefined) {
    set.progress = Math.max(0, Math.min(100, Math.round(patch.progress)));
  }
  if (patch.status !== undefined) set.status = patch.status;
  if (patch.scheduleLabel !== undefined) set.scheduleLabel = patch.scheduleLabel;
  if (patch.steps !== undefined) set.steps = patch.steps;
  if (Object.keys(set).length === 1) return null;

  await db.update(goals).set(set).where(eq(goals.id, id));
  const rows = await db.select().from(goals).where(eq(goals.id, id));
  return rows[0] ? toGoal(rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Feed
// ---------------------------------------------------------------------------

function toFeed(row: typeof feedEditions.$inferSelect): FeedRecord {
  return {
    id: row.id,
    title: row.title,
    editionLabel: row.editionLabel,
    summaryBullets: (row.bullets ?? []) as string[],
    isRead: row.isRead,
    createdAt: row.createdAt,
  };
}

export async function upsertFeed(input: {
  id: string;
  title: string;
  editionLabel: string;
  summaryBullets: string[];
  isRead?: boolean;
  createdAt?: string;
}): Promise<FeedRecord> {
  const createdAt = input.createdAt ?? now();
  const isRead = Boolean(input.isRead);
  await db
    .insert(feedEditions)
    .values({
      id: input.id,
      title: input.title,
      editionLabel: input.editionLabel,
      bullets: input.summaryBullets,
      isRead,
      createdAt,
    })
    .onConflictDoUpdate({
      target: feedEditions.id,
      set: {
        title: input.title,
        editionLabel: input.editionLabel,
        bullets: input.summaryBullets,
      },
    });
  return {
    id: input.id,
    title: input.title,
    editionLabel: input.editionLabel,
    summaryBullets: input.summaryBullets,
    isRead,
    createdAt,
  };
}

export async function getFeedById(id: string): Promise<FeedRecord | null> {
  const rows = await db
    .select()
    .from(feedEditions)
    .where(eq(feedEditions.id, id))
    .limit(1);
  return rows[0] ? toFeed(rows[0]) : null;
}

export async function listFeed(limit = 30): Promise<FeedRecord[]> {
  const rows = await db
    .select()
    .from(feedEditions)
    .orderBy(desc(feedEditions.createdAt))
    .limit(limit);
  return rows.map(toFeed);
}

export async function markFeedRead(id: string, isRead = true): Promise<void> {
  await db.update(feedEditions).set({ isRead }).where(eq(feedEditions.id, id));
}

// ---------------------------------------------------------------------------
// Artifacts
// ---------------------------------------------------------------------------

function toArtifact(row: typeof artifacts.$inferSelect): ArtifactRecord {
  return {
    id: row.id,
    title: row.title,
    type: row.type as ArtifactType,
    summary: row.summary,
    htmlContent: row.htmlContent ?? undefined,
    fileUrl: row.fileUrl ?? undefined,
    goalId: row.goalId ?? undefined,
    updatedAt: row.updatedAt,
  };
}

export async function upsertArtifact(input: {
  id: string;
  title: string;
  type: ArtifactType;
  summary: string;
  htmlContent?: string;
  fileUrl?: string;
  goalId?: string;
}): Promise<ArtifactRecord> {
  const updatedAt = now();
  // Bump the version on every write so the audit log can point at a revision.
  const existing = await db
    .select({ version: artifacts.version })
    .from(artifacts)
    .where(eq(artifacts.id, input.id));
  const version = (existing[0]?.version ?? 0) + 1;

  await db
    .insert(artifacts)
    .values({
      id: input.id,
      title: input.title,
      type: input.type,
      summary: input.summary,
      htmlContent: input.htmlContent ?? null,
      fileUrl: input.fileUrl ?? null,
      goalId: input.goalId ?? null,
      version,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: artifacts.id,
      set: {
        title: input.title,
        type: input.type,
        summary: input.summary,
        htmlContent: input.htmlContent ?? null,
        fileUrl: input.fileUrl ?? null,
        goalId: input.goalId ?? null,
        version,
        updatedAt,
      },
    });
  return { ...input, updatedAt };
}

export async function listArtifacts(goalId?: string): Promise<ArtifactRecord[]> {
  const rows = goalId
    ? await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.goalId, goalId))
        .orderBy(desc(artifacts.updatedAt))
    : await db.select().from(artifacts).orderBy(desc(artifacts.updatedAt));
  return rows.map(toArtifact);
}

export async function getArtifact(id: string): Promise<ArtifactRecord | null> {
  const rows = await db.select().from(artifacts).where(eq(artifacts.id, id));
  return rows[0] ? toArtifact(rows[0]) : null;
}

/** Raw row fetch used by the rollback engine (needs version + html). */
export async function getArtifactRow(id: string) {
  const rows = await db.select().from(artifacts).where(eq(artifacts.id, id));
  return rows[0] ?? null;
}

export async function removeArtifact(id: string): Promise<void> {
  await db.delete(artifacts).where(eq(artifacts.id, id));
}
