import { and, desc, eq, gt, inArray, isNull, lt, or } from 'drizzle-orm';

import { db } from '../db/index.js';
import { memoryEpisodes, memoryFacts, memoryFiles } from '../db/schema.js';
import type { MemoryEpisode, MemoryFact, MemoryFactCategory } from '../types/memory.js';
import { readImportantDate } from '../services/importantDates.js';

let factWriteQueue: Promise<void> = Promise.resolve();
let factRevision = 0;
let resetRevision = 0;
const keyRevisions = new Map<string, number>();
export type MemorySourceTask = { startedAt: number; revision: number };
export function startMemorySourceTask(): MemorySourceTask {
  return { startedAt: Date.now(), revision: factRevision };
}
function serializeFactWrite<T>(write: () => Promise<T>): Promise<T> {
  const task = factWriteQueue.then(write);
  factWriteQueue = task.then(() => undefined, () => undefined);
  return task;
}
function touchKey(key: string): void { keyRevisions.set(key, ++factRevision); }
function sourceIsStale(key: string, source?: MemorySourceTask): boolean {
  return Boolean(source && (source.revision < resetRevision || source.revision < (keyRevisions.get(key) ?? 0)));
}
export class FactWriteConflict extends Error {}
export class MemorySourceInvalidated extends Error {}

/**
 * L1/L2 memory repository.
 *
 * The invariant that keeps the assistant coherent: at most one `active` fact per
 * `fact_key`. Writing a new fact therefore has to supersede the old one in the
 * same transaction — otherwise "lives in Beijing" and "lives in Shanghai" would
 * both be recalled and the model would contradict itself.
 */

function now(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// L1 episodes
// ---------------------------------------------------------------------------

function toEpisode(row: typeof memoryEpisodes.$inferSelect): MemoryEpisode {
  return {
    id: row.id,
    summary: row.summary,
    category: row.category as MemoryEpisode['category'],
    sourceThreadId: row.sourceThreadId ?? undefined,
    importance: row.importance,
    occurredAt: row.occurredAt,
    expiresAt: row.expiresAt ?? undefined,
  };
}

export async function addEpisode(input: {
  summary: string;
  category: MemoryEpisode['category'];
  sourceThreadId?: string;
  importance?: number;
  occurredAt?: string;
  ttlDays?: number;
}): Promise<MemoryEpisode> {
  const id = `ep-${crypto.randomUUID()}`;
  const occurredAt = input.occurredAt ?? now();
  // Only low-importance trivia expires; milestones stay forever. The previous
  // expression evaluated to `undefined` for importance <= 2 — falsy — so trivia
  // was stored with `expiresAt = null` and never expired at all.
  const importance = input.importance ?? 2;
  const ttlDays = input.ttlDays ?? (importance <= 2 ? 7 : null);
  const expiresAt =
    ttlDays === null ? null : new Date(Date.now() + ttlDays * 864e5).toISOString();

  await db.insert(memoryEpisodes).values({
    id,
    summary: input.summary,
    category: input.category,
    sourceThreadId: input.sourceThreadId ?? null,
    importance,
    occurredAt,
    expiresAt,
  });

  return {
    id,
    summary: input.summary,
    category: input.category,
    sourceThreadId: input.sourceThreadId,
    importance,
    occurredAt,
    expiresAt: expiresAt ?? undefined,
  };
}

/** Recent episodes for dynamic recall; expired trivia is filtered out. */
export async function listRecentEpisodes(input: {
  days?: number;
  limit?: number;
}): Promise<MemoryEpisode[]> {
  const days = input.days ?? 7;
  const limit = input.limit ?? 20;
  const cutoff = new Date(Date.now() - days * 864e5).toISOString();
  const timestamp = now();

  const rows = await db
    .select()
    .from(memoryEpisodes)
    .where(
      and(
        gt(memoryEpisodes.occurredAt, cutoff),
        or(isNull(memoryEpisodes.expiresAt), gt(memoryEpisodes.expiresAt, timestamp)),
      ),
    )
    .orderBy(desc(memoryEpisodes.occurredAt))
    .limit(limit);

  return rows.map(toEpisode);
}

export async function deleteEpisodes(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.delete(memoryEpisodes).where(inArray(memoryEpisodes.id, ids));
}

/** Drops expired trivial episodes; returns how many rows went away. */
export async function purgeExpiredEpisodes(): Promise<number> {
  const timestamp = now();
  const before = await db
    .select({ id: memoryEpisodes.id })
    .from(memoryEpisodes)
    .where(and(lt(memoryEpisodes.expiresAt, timestamp), lt(memoryEpisodes.importance, 3)));
  if (before.length === 0) return 0;
  await db
    .delete(memoryEpisodes)
    .where(inArray(memoryEpisodes.id, before.map((row) => row.id)));
  return before.length;
}

// ---------------------------------------------------------------------------
// L2 facts
// ---------------------------------------------------------------------------

function toFact(row: typeof memoryFacts.$inferSelect): MemoryFact {
  return {
    id: row.id,
    category: row.category as MemoryFactCategory,
    factKey: row.factKey,
    content: row.content,
    confidence: row.confidence,
    visibility: row.visibility as MemoryFact['visibility'],
    sourceRef: row.sourceRef ?? undefined,
    status: row.status as MemoryFact['status'],
    supersededBy: row.supersededBy ?? undefined,
    updatedAt: row.updatedAt,
  };
}

export type FactUpsertInput = {
  category: MemoryFactCategory;
  factKey: string;
  content: string;
  confidence?: number;
  visibility?: MemoryFact['visibility'];
  sourceRef?: string;
  sourceTask?: MemorySourceTask;
  createOnly?: boolean;
};

/**
 * Writes a fact while enforcing "one active value per key".
 *
 * Returns `superseded` so callers can log the change and the rollback engine can
 * restore the previous value if the user asks to undo.
 */
export async function upsertFact(input: FactUpsertInput): Promise<{
  fact: MemoryFact;
  superseded: MemoryFact | null;
  written: boolean;
}> {
  return serializeFactWrite(async () => {
    if (sourceIsStale(input.factKey, input.sourceTask)) throw new MemorySourceInvalidated('记忆已被用户修改或遗忘');
    const updatedAt = now();
    const result = await db.transaction(async (tx) => {
      const rows = await tx.select().from(memoryFacts).where(eq(memoryFacts.factKey, input.factKey));
      const previous = rows.find((row) => row.status === 'active');
      const deleted = rows.filter((row) => row.status === 'deleted');
      if (input.createOnly && ((!previous && deleted.length > 0) || (previous && previous.content !== input.content))) {
        throw new FactWriteConflict('此日期已被修改或删除，请刷新后显式编辑，重复导入不会覆盖');
      }
      if (input.sourceTask && deleted.some((row) => Date.parse(row.updatedAt) > input.sourceTask!.startedAt)) {
        throw new MemorySourceInvalidated('抽取开始后此记忆已被遗忘');
      }
      if (previous && input.createOnly) return { fact: toFact(previous), superseded: null, written: false };
      const confidence = input.confidence ?? 0.8;
      if (previous && input.sourceTask) {
        const before = readImportantDate(previous.content);
        const after = readImportantDate(input.content);
        if (before?.person && after?.person && before.person !== after.person) {
          throw new MemorySourceInvalidated('不同人物的日期不可合并到同一事实键');
        }
      }
      if (previous && input.sourceTask && previous.confidence >= 1 && previous.content !== input.content) {
        // A fresh explicit opt-out may narrow consent, never re-enable a manual opt-out.
        const before = readImportantDate(previous.content);
        const after = readImportantDate(input.content);
        const isOptOut = before && after && before.remind && !after.remind &&
          JSON.stringify({ ...before, remind: false }) === JSON.stringify(after);
        if (!isOptOut) throw new MemorySourceInvalidated('已确认的手动记忆不可被模型覆盖');
      }
      if (previous && input.sourceTask && previous.confidence > confidence && previous.content !== input.content) {
        throw new MemorySourceInvalidated('低置信度抽取不可覆盖已确认事实');
      }
      const visibility = input.sourceTask && previous?.confidence === 1
        ? previous.visibility as MemoryFact['visibility']
        : input.visibility ?? previous?.visibility as MemoryFact['visibility'] | undefined ?? 'private';
      const sourceRef = input.sourceRef ?? previous?.sourceRef ?? undefined;
      if (previous && previous.content === input.content) {
        const patch = {
          confidence: Math.max(previous.confidence, confidence),
          category: input.category,
          visibility,
          sourceRef: previous.sourceRef ?? sourceRef ?? null,
          updatedAt,
        };
        await tx.update(memoryFacts).set(patch).where(eq(memoryFacts.id, previous.id));
        return { fact: toFact({ ...previous, ...patch }), superseded: null, written: true };
      }
      const id = `fact-${crypto.randomUUID()}`;
      if (previous) {
        await tx.update(memoryFacts).set({ status: 'superseded', supersededBy: id, updatedAt }).where(eq(memoryFacts.id, previous.id));
      }
      const row = {
        id, category: input.category, factKey: input.factKey, content: input.content,
        confidence, visibility, sourceRef: sourceRef ?? null, status: 'active', supersededBy: null, updatedAt,
      };
      await tx.insert(memoryFacts).values(row);
      return { fact: toFact(row), superseded: previous ? toFact(previous) : null, written: true };
    });
    if (result.written) {
      touchKey(input.factKey);
      if (result.fact.content.trim()) {
        void import('../services/factRecall.js').then(({ indexFact }) => indexFact(result.fact))
          .catch((error) => console.warn('[memory] fact index failed', error));
      }
      if (result.superseded) {
        void import('../services/factRecall.js').then(({ unindexFact }) => unindexFact(result.superseded!.id))
          .catch((error) => console.warn('[memory] superseded unindex failed', error));
      }
    }
    return result;
  });
}

export async function listFacts(input?: {
  category?: MemoryFactCategory;
  status?: MemoryFact['status'];
}): Promise<MemoryFact[]> {
  const filters = [eq(memoryFacts.status, input?.status ?? 'active')];
  if (input?.category) filters.push(eq(memoryFacts.category, input.category));

  const rows = await db
    .select()
    .from(memoryFacts)
    .where(and(...filters))
    .orderBy(desc(memoryFacts.updatedAt));
  return rows.map(toFact);
}

/** Core profile facts are the ones stable enough to always inject. */
export async function listCoreFacts(limit = 12): Promise<MemoryFact[]> {
  const rows = await db
    .select()
    .from(memoryFacts)
    .where(and(eq(memoryFacts.status, 'active'), gt(memoryFacts.confidence, 0.84)))
    .orderBy(desc(memoryFacts.confidence), desc(memoryFacts.updatedAt))
    .limit(limit);
  return rows.map(toFact);
}

export async function getFact(id: string): Promise<MemoryFact | null> {
  const rows = await db.select().from(memoryFacts).where(eq(memoryFacts.id, id));
  return rows[0] ? toFact(rows[0]) : null;
}

export async function updateFact(
  id: string,
  patch: Partial<Pick<MemoryFact, 'content' | 'category' | 'confidence' | 'visibility'>>,
): Promise<MemoryFact | null> {
  return serializeFactWrite(async () => {
    const existing = await getFact(id);
    if (!existing || existing.status !== 'active') return null;
    const set: Partial<typeof memoryFacts.$inferInsert> = { updatedAt: now(), sourceRef: existing.sourceRef ?? 'user:memory-console' };
    if (patch.content !== undefined) set.content = patch.content;
    if (patch.category !== undefined) set.category = patch.category;
    if (patch.confidence !== undefined) set.confidence = patch.confidence;
    if (patch.visibility !== undefined) set.visibility = patch.visibility;
    await db.update(memoryFacts).set(set).where(eq(memoryFacts.id, id));
    touchKey(existing.factKey);
    const updated = await getFact(id);
    if (updated) {
      void import('../services/factRecall.js').then(({ indexFact }) => indexFact(updated))
        .catch((error) => console.warn('[memory] edited fact index failed', error));
    }
    return updated;
  });
}

/** Soft delete: the record stays for audit, but is never recalled again. */
export async function deleteFact(id: string, sourceTask?: MemorySourceTask): Promise<boolean> {
  return serializeFactWrite(async () => {
    const existing = await getFact(id);
    if (!existing || existing.status !== 'active' || sourceIsStale(existing.factKey, sourceTask)) return false;
    if (sourceTask && Date.parse(existing.updatedAt) > sourceTask.startedAt) return false;
    await db.update(memoryFacts).set({ status: 'deleted', updatedAt: now() }).where(eq(memoryFacts.id, id));
    touchKey(existing.factKey);
    void import('../services/factRecall.js').then(({ unindexFact }) => unindexFact(id))
      .catch((error) => console.warn('[memory] deleted fact unindex failed', error));
    return true;
  });
}

/** Used by the rollback engine to revive a superseded fact. */
export async function restoreFact(id: string, alsoDeactivate?: string): Promise<void> {
  const updatedAt = now();
  await db.transaction(async (tx) => {
    if (alsoDeactivate) {
      await tx
        .update(memoryFacts)
        .set({ status: 'deleted', updatedAt })
        .where(eq(memoryFacts.id, alsoDeactivate));
    }
    await tx
      .update(memoryFacts)
      .set({ status: 'active', supersededBy: null, updatedAt })
      .where(eq(memoryFacts.id, id));
  });
}

export async function resetMemory(): Promise<void> {
  return serializeFactWrite(async () => {
    resetRevision = ++factRevision;
    await db.delete(memoryEpisodes);
    await db.delete(memoryFacts);
  });
}

/** Bumps the profile's `updatedAt` footprint without changing content. */
export async function touchFacts(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(memoryFacts)
    .set({ updatedAt: now() })
    .where(inArray(memoryFacts.id, ids));
}

// ---------------------------------------------------------------------------
// Editable Markdown mirrors (USER.md / MEMORY.md / SOUL.md)
// ---------------------------------------------------------------------------

export const MEMORY_FILE_NAMES = ['USER.md', 'MEMORY.md', 'SOUL.md'] as const;
export type MemoryFileName = (typeof MEMORY_FILE_NAMES)[number];

export async function readMemoryFile(name: string): Promise<string | null> {
  const rows = await db.select().from(memoryFiles).where(eq(memoryFiles.name, name));
  return rows[0]?.content ?? null;
}

export async function writeMemoryFile(name: string, content: string): Promise<void> {
  const updatedAt = now();
  await db
    .insert(memoryFiles)
    .values({ name, content, updatedAt })
    .onConflictDoUpdate({ target: memoryFiles.name, set: { content, updatedAt } });
}

export async function listMemoryFiles(): Promise<
  Array<{ name: string; content: string; updatedAt: string }>
> {
  const rows = await db.select().from(memoryFiles);
  return rows.map((row) => ({ name: row.name, content: row.content, updatedAt: row.updatedAt }));
}
