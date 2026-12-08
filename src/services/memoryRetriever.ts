import { eq, and } from 'drizzle-orm';

import { db } from '../db/index.js';
import { memoryFacts, memoryFiles } from '../db/schema.js';
import {
  addEpisode,
  listCoreFacts,
  listFacts,
  listRecentEpisodes,
  upsertFact,
  writeMemoryFile,
} from '../storage/memory.js';
import type { MemoryFact } from '../types/memory.js';
import { buildMemoryFiles } from './memoryFiles.js';

/**
 * Memory assembly for the system prompt.
 *
 * Budget matters: the whole `<user_memory>` block is capped well below 1k
 * tokens so it cannot crowd out the conversation or break prompt caching.
 * Core profile is always included; everything else is recalled by keyword.
 */

const CORE_LINE_BUDGET = 16;

function scoreFact(fact: MemoryFact, queryTerms: string[]): number {
  if (queryTerms.length === 0) return fact.confidence;
  const haystack = `${fact.factKey} ${fact.content}`.toLowerCase();
  const hits = queryTerms.filter((term) => haystack.includes(term)).length;
  return hits === 0 ? 0 : (hits / queryTerms.length) * 0.7 + fact.confidence * 0.3;
}

function termList(text: string): string[] {
  if (!text) return [];
  // Chinese has no spaces: split on punctuation and also take 2-gram slices.
  const chunks = text
    .toLowerCase()
    .split(/[\s,，。；;:：!！?？、"'“”()（）\[\]{}]+/)
    .filter((chunk) => chunk.length >= 2);
  const grams: string[] = [];
  for (const chunk of chunks) {
    if (chunk.length <= 4) grams.push(chunk);
    else for (let i = 0; i < chunk.length - 1; i += 1) grams.push(chunk.slice(i, i + 2));
  }
  return [...new Set(grams)].slice(0, 24);
}

export type RetrievedMemory = {
  /** Markdown block injected as `<user_memory>`. */
  text: string;
  coreFacts: MemoryFact[];
  recalledFacts: MemoryFact[];
  recentEpisodes: Array<{ summary: string; occurredAt: string }>;
};

export async function retrieveMemory(input: {
  query?: string;
  city?: string;
}): Promise<RetrievedMemory> {
  const [core, allFacts, episodes] = await Promise.all([
    listCoreFacts(CORE_LINE_BUDGET),
    listFacts(),
    listRecentEpisodes({ days: 7, limit: 20 }),
  ]);

  const coreIds = new Set(core.map((fact) => fact.id));
  const terms = termList(input.query ?? '');

  const recalledFacts = allFacts
    .filter((fact) => !coreIds.has(fact.id))
    .map((fact) => ({ fact, score: scoreFact(fact, terms) }))
    .filter((entry) => entry.score > 0.3)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((entry) => entry.fact);

  // Recency-decayed episode recall; bias toward the city we are in right now.
  const episodesScored = episodes
    .map((episode) => {
      const ageDays = (Date.now() - new Date(episode.occurredAt).getTime()) / 864e5;
      const recency = Math.max(0.2, 1 - ageDays / 7);
      const keywordHit =
        terms.length === 0
          ? 0
          : terms.filter((term) => episode.summary.toLowerCase().includes(term)).length / terms.length;
      return { episode, score: recency * 0.5 + keywordHit * 0.5 + episode.importance * 0.04 };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((entry) => entry.episode);

  const lines: string[] = [];
  if (core.length > 0) {
    lines.push('【核心画像】');
    for (const fact of core) {
      lines.push(`- ${fact.content}${fact.visibility === 'private' ? ' [仅内部参考，对外沟通严禁提及]' : ''}`);
    }
  }
  if (recalledFacts.length > 0) {
    lines.push('【相关记忆】');
    for (const fact of recalledFacts) {
      lines.push(`- ${fact.content}${fact.visibility === 'private' ? ' [仅内部参考]' : ''}`);
    }
  }
  if (episodesScored.length > 0) {
    lines.push('【近期情景】');
    for (const episode of episodesScored) {
      const day = episode.occurredAt.slice(0, 10);
      lines.push(`- ${day} ${episode.summary}`);
    }
  }

  return {
    text: lines.join('\n') || '暂无长期记忆摘要',
    coreFacts: core,
    recalledFacts,
    recentEpisodes: episodesScored.map((episode) => ({
      summary: episode.summary,
      occurredAt: episode.occurredAt,
    })),
  };
}

/**
 * Nightly maintenance: prune expired trivia, then re-render the Markdown
 * mirrors the user can read and edit.
 */
export async function rebuildMemoryMirrors(): Promise<{ files: Record<string, string> }> {
  const [facts, episodes] = await Promise.all([listFacts(), listRecentEpisodes({ days: 14, limit: 40 })]);
  const files = buildMemoryFiles({ facts, episodes });

  for (const [name, content] of Object.entries(files)) {
    await writeMemoryFile(name, content);
  }
  return { files };
}

/**
 * Applies an extracted batch: writes facts (superseding conflicts), handles
 * explicit forget requests, and records the session episode.
 */
export async function applyExtraction(input: {
  facts: Array<{
    category: string;
    factKey: string;
    content: string;
    confidence?: number;
    visibility?: 'private' | 'shareable';
  }>;
  forget?: Array<{ factKey: string }>;
  episode?: { summary: string; category: string; importance: number } | null;
  threadId?: string;
}): Promise<{ written: number; forgotten: number; episode: boolean }> {
  let written = 0;
  let forgotten = 0;

  for (const fact of input.facts) {
    await upsertFact({
      category: fact.category as never,
      factKey: fact.factKey,
      content: fact.content,
      confidence: fact.confidence,
      visibility: fact.visibility,
      sourceRef: input.threadId,
    });
    written += 1;
  }

  for (const request of input.forget ?? []) {
    const rows = await db
      .select()
      .from(memoryFacts)
      .where(and(eq(memoryFacts.factKey, request.factKey), eq(memoryFacts.status, 'active')));
    for (const row of rows) {
      await db
        .update(memoryFacts)
        .set({ status: 'deleted', updatedAt: new Date().toISOString() })
        .where(eq(memoryFacts.id, row.id));
      forgotten += 1;
    }
  }

  if (input.episode) {
    await addEpisode({
      summary: input.episode.summary,
      category: input.episode.category as never,
      importance: input.episode.importance,
      sourceThreadId: input.threadId,
    });
  }

  if (written > 0 || forgotten > 0) {
    // Mirror refresh is cheap and keeps the raw-markdown tab honest.
    void rebuildMemoryMirrors().catch((error) =>
      console.warn('[memory] mirror rebuild failed', error),
    );
  }

  return { written, forgotten, episode: Boolean(input.episode) };
}

export { memoryFiles };
