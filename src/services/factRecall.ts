import { LibSQLVector } from '@mastra/libsql';

import type { MemoryFact } from '../types/memory.js';

/**
 * Vector recall for `memory_facts`.
 *
 * ## Why this is not Mastra `SemanticRecall`
 *
 * Mastra's semantic recall indexes **conversation messages** — it owns that
 * table and embeds what a user and the agent said. Our recall target is
 * different: `memory_facts` rows, which are *conclusions* the extractor and the
 * user's console wrote down. Mastra has no visibility into that table, so there
 * is nothing to "switch on"; this module is the fact-table counterpart and both
 * run side by side:
 *
 *   - Mastra `SemanticRecall` → what was *said* in past turns
 *   - this module            → what was *concluded and stored* as a fact
 *
 * What it replaces is the old 2-gram substring scorer, which could not match
 * Chinese synonyms at all ("体检报告" never recalled "血常规指标"). It reuses the
 * exact same embedder as conversation recall, which is mandatory: vectors from
 * two different models are not comparable.
 *
 * ## Fallback behaviour
 *
 * Embedding is a network call. If the provider is down, misconfigured, or slow,
 * `recallFacts` returns null and the caller falls back to keyword scoring. A
 * memory recall must never be able to fail a chat turn.
 */

const FACT_INDEX = 'muse_memory_facts';

/** Cosine similarity floor. Below this a "match" is noise dressed as context. */
const MIN_SCORE = 0.5;

/** Cap the query text: fact text is short, a whole document would skew the vector. */
const MAX_QUERY_CHARS = 400;

let vectorStore: LibSQLVector | null = null;
let embedder: { doEmbed(args: { values: string[] }): Promise<{ embeddings: number[][] }> } | null =
  null;
let indexReady = false;
let indexBroken = false;

/**
 * Lazily resolves the store and embedder.
 *
 * Imported from `mastra/agents/muse-agent` on purpose: the embedder there is the
 * single source of truth, and a second `ModelRouterEmbeddingModel` instance
 * would double the connection setup for no benefit.
 */
async function getVector(): Promise<{
  store: LibSQLVector;
  embed: (values: string[]) => Promise<number[][]>;
} | null> {
  if (indexBroken) return null;
  if (vectorStore && embedder) {
    await ensureIndex();
    return indexBroken ? null : { store: vectorStore, embed: (v) => embedder!.doEmbed({ values: v }).then((r) => r.embeddings) };
  }

  try {
    const { memoryEmbedder } = await import('../mastra/agents/muse-agent.js');
    embedder = memoryEmbedder;

    const url = process.env.TURSO_DATABASE_URL ?? 'file:./mastra.db';
    const authToken = process.env.TURSO_AUTH_TOKEN;
    // A dedicated instance rather than reusing the agent's: that one is created
    // inside `Memory`, which does not expose it, and sharing a client across
    // owners led to closed-handle errors during shutdown.
    vectorStore = new LibSQLVector({
      id: 'muse-facts-vector',
      url,
      authToken,
    });

    await ensureIndex();
    return indexBroken ? null : { store: vectorStore, embed: (v) => embedder!.doEmbed({ values: v }).then((r) => r.embeddings) };
  } catch (error) {
    console.warn('[factRecall] vector store unavailable, falling back to keywords', error);
    indexBroken = true;
    return null;
  }
}

/** Creates the index once, sized from the embedder's first real output. */
async function ensureIndex(): Promise<void> {
  if (!vectorStore || indexReady || indexBroken) return;
  try {
    const indexes = await vectorStore.listIndexes();
    if (indexes.includes(FACT_INDEX)) {
      indexReady = true;
      return;
    }
    // Dimension must come from the model, not a constant: the configured model
    // returns 2560 today, but changing KNOWLEDGE_EMBEDDING_MODEL must not
    // require editing code.
    const probe = await embedder!.doEmbed({ values: ['dimension probe'] });
    const dimension = probe.embeddings[0]?.length;
    if (!dimension) throw new Error('embedder returned no vector');
    await vectorStore.createIndex({
      indexName: FACT_INDEX,
      dimension,
      metric: 'cosine',
    });
    indexReady = true;
    console.log(`[factRecall] created index ${FACT_INDEX} (dim=${dimension})`);
  } catch (error) {
    console.warn('[factRecall] index setup failed, falling back to keywords', error);
    indexBroken = true;
  }
}

/** Embedding text for a fact: the key carries most of the signal for short rows. */
function factText(fact: MemoryFact): string {
  return `${fact.factKey}: ${fact.content}`.slice(0, 1000);
}

/** Upserts one fact's vector. Best-effort: failure must not block the write. */
export async function indexFact(fact: MemoryFact): Promise<void> {
  const ctx = await getVector();
  if (!ctx) return;
  try {
    const [vector] = await ctx.embed([factText(fact)]);
    if (!vector) return;
    await ctx.store.upsert({
      indexName: FACT_INDEX,
      vectors: [vector],
      metadata: [{ factId: fact.id, factKey: fact.factKey }],
      ids: [fact.id],
    });
  } catch (error) {
    console.warn('[factRecall] indexFact failed', error);
  }
}

/** Removes a fact's vector. Called when a fact is deleted or superseded. */
export async function unindexFact(factId: string): Promise<void> {
  const ctx = await getVector();
  if (!ctx) return;
  try {
    await ctx.store.deleteVector({ indexName: FACT_INDEX, id: factId });
  } catch (error) {
    console.warn('[factRecall] unindexFact failed', error);
  }
}

/**
 * Returns fact IDs ranked by semantic similarity, or null when unavailable.
 *
 * `null` (not an empty array) is the signal to fall back to keyword scoring:
 * an empty array means "we asked and nothing matched", which is a real answer.
 */
export async function recallFactIds(
  query: string,
  candidates: MemoryFact[],
  topK = 5,
): Promise<Array<{ id: string; score: number }> | null> {
  const trimmed = query.trim().slice(0, MAX_QUERY_CHARS);
  if (!trimmed || candidates.length === 0) return [];

  const ctx = await getVector();
  if (!ctx) return null;

  try {
    const [queryVector] = await ctx.embed([trimmed]);
    if (!queryVector) return null;

    const results = await ctx.store.query({
      indexName: FACT_INDEX,
      queryVector,
      topK: Math.max(topK * 3, 10),
      minScore: MIN_SCORE,
    });

    // The index can contain vectors for facts that were deleted or superseded
    // since they were written. Filter against the live candidate set so a stale
    // vector can never resurrect a forgotten fact.
    const allowed = new Set(candidates.map((fact) => fact.id));
    return results
      .filter((row) => allowed.has(String(row.id)))
      .slice(0, topK)
      .map((row) => ({ id: String(row.id), score: Number(row.score ?? 0) }));
  } catch (error) {
    console.warn('[factRecall] query failed, falling back to keywords', error);
    return null;
  }
}

/** Test/diagnostic hook: current index status without exposing internals. */
export function factRecallStatus(): { ready: boolean; broken: boolean } {
  return { ready: indexReady, broken: indexBroken };
}

/**
 * Embeds every active fact that has no vector yet.
 *
 * Needed once on an existing install: facts written before this module existed
 * have rows but no vectors, so semantic recall would silently miss all of the
 * user's history. Also runs from the nightly tidy to repair anything whose
 * embedding failed when it was written.
 *
 * Batched to keep the embedding provider from being hammered one request per
 * fact. Idempotent — re-upserting an existing id is harmless.
 */
export async function backfillFactVectors(batchSize = 32): Promise<{
  indexed: number;
  skipped: boolean;
}> {
  const ctx = await getVector();
  if (!ctx) return { indexed: 0, skipped: true };

  const { listFacts } = await import('../storage/memory.js');
  const facts = (await listFacts()).filter((fact) => fact.content.trim().length > 0);
  if (facts.length === 0) return { indexed: 0, skipped: false };

  let indexed = 0;
  for (let start = 0; start < facts.length; start += batchSize) {
    const batch = facts.slice(start, start + batchSize);
    try {
      const vectors = await ctx.embed(batch.map(factText));
      const usable = batch
        .map((fact, position) => ({ fact, vector: vectors[position] }))
        .filter((entry): entry is { fact: MemoryFact; vector: number[] } => Boolean(entry.vector));
      if (usable.length === 0) continue;

      await ctx.store.upsert({
        indexName: FACT_INDEX,
        vectors: usable.map((entry) => entry.vector),
        metadata: usable.map((entry) => ({
          factId: entry.fact.id,
          factKey: entry.fact.factKey,
        })),
        ids: usable.map((entry) => entry.fact.id),
      });
      indexed += usable.length;
    } catch (error) {
      console.warn('[factRecall] backfill batch failed', error);
    }
  }

  if (indexed > 0) console.log(`[factRecall] backfilled ${indexed} fact vectors`);
  return { indexed, skipped: false };
}
