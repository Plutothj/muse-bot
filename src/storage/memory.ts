import { and, desc, eq, gt, inArray, isNull, lt, or } from 'drizzle-orm';

import { db } from '../db/index.js';
import { memoryEpisodes, memoryFacts, memoryFiles } from '../db/schema.js';
import type { MemoryEpisode, MemoryFact, MemoryFactCategory } from '../types/memory.js';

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
}> {
  const updatedAt = now();
  const id = `fact-${crypto.randomUUID()}`;
  const confidence = input.confidence ?? 0.8;
  const visibility = input.visibility ?? 'private';

  const superseded = await db.transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(memoryFacts)
      .where(
        and(
          eq(memoryFacts.factKey, input.factKey),
          eq(memoryFacts.status, 'active'),
        ),
      );

    const previous = existing[0] ? toFact(existing[0]) : null;

    // Only overwrite when the incoming fact is at least as trustworthy: a
    // model guess must not clobber something the user said directly.
    if (previous && previous.content === input.content) {
      await tx
        .update(memoryFacts)
        .set({ confidence: Math.max(previous.confidence, confidence), updatedAt })
        .where(eq(memoryFacts.id, previous.id));
      return null;
    }

    if (previous) {
      await tx
        .update(memoryFacts)
        .set({ status: 'superseded', supersededBy: id, updatedAt })
        .where(eq(memoryFacts.id, previous.id));
    }

    await tx.insert(memoryFacts).values({
      id,
      category: input.category,
      factKey: input.factKey,
      content: input.content,
      confidence,
      visibility,
      sourceRef: input.sourceRef ?? null,
      status: 'active',
      updatedAt,
    });

    return previous;
  });

  const fact: MemoryFact = {
    id,
    category: input.category,
    factKey: input.factKey,
    content: input.content,
    confidence,
    visibility,
    sourceRef: input.sourceRef,
    status: 'active',
    updatedAt,
  };

  // Keep the vector index in step with the row without making the write depend
  // on an embedding call: a provider outage must not lose a fact the user just
  // stated. A failed embed is picked up by the backfill pass.
  if (fact.content.trim().length > 0) {
    void import('../services/factRecall.js')
      .then(({ indexFact }) => indexFact(fact))
      .catch((error) => console.warn('[memory] fact index failed', error));
  }
  // The superseded row must stop matching, or a value the user just replaced
  // keeps getting recalled.
  if (superseded) {
    void import('../services/factRecall.js')
      .then(({ unindexFact }) => unindexFact(superseded.id))
      .catch((error) => console.warn('[memory] superseded unindex failed', error));
  }

  return { fact, superseded };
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
  const set: Partial<typeof memoryFacts.$inferInsert> = { updatedAt: now() };
  if (patch.content !== undefined) set.content = patch.content;
  if (patch.category !== undefined) set.category = patch.category;
  if (patch.confidence !== undefined) set.confidence = patch.confidence;
  if (patch.visibility !== undefined) set.visibility = patch.visibility;
  await db.update(memoryFacts).set(set).where(eq(memoryFacts.id, id));
  return getFact(id);
}

/** Soft delete: the record stays for audit, but is never recalled again. */
export async function deleteFact(id: string): Promise<void> {
  await db
    .update(memoryFacts)
    .set({ status: 'deleted', updatedAt: now() })
    .where(eq(memoryFacts.id, id));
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
  await db.delete(memoryEpisodes);
  await db.delete(memoryFacts);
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
