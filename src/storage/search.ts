import { and, desc, like, or, sql } from 'drizzle-orm';

import { db } from '../db/index.js';
import { artifacts, feedEditions, goals, ideas, threads } from '../db/schema.js';

/**
 * Cross-space search.
 *
 * The drawer search box used to filter side-chat titles client-side and nothing
 * else, so a user who typed "预算" never found the budget artifact or the goal
 * that produced it. This searches every space the app displays and returns a
 * uniform shape the drawer can render in one list.
 *
 * Matching is `LIKE '%term%'` on the text columns. That is deliberate for now:
 * the data is small and per-user, and an exact index would be premature. The
 * interface stays stable if this later moves to FTS.
 */

export type SearchHitKind = 'message' | 'idea' | 'goal' | 'feed' | 'artifact' | 'thread';

export type SearchHit = {
  kind: SearchHitKind;
  id: string;
  title: string;
  snippet?: string;
  /** Navigation target for the app. */
  route: string;
  updatedAt: string;
};

function escapeLike(input: string): string {
  // `%` and `_` are wildcards; a literal search should not act like them.
  return input.replace(/[%_]/g, (m) => `\\${m}`);
}

function snippetOf(text: string, term: string, span = 60): string {
  const at = text.toLowerCase().indexOf(term.toLowerCase());
  if (at === -1) return text.slice(0, span);
  const start = Math.max(0, at - Math.floor(span / 3));
  const piece = text.slice(start, start + span);
  return `${start > 0 ? '…' : ''}${piece}${start + span < text.length ? '…' : ''}`;
}

export async function searchAll(input: { query: string; limit?: number }): Promise<SearchHit[]> {
  const query = input.query.trim();
  if (query.length < 1) return [];

  const limit = Math.min(Math.max(input.limit ?? 8, 1), 30);
  const pattern = `%${escapeLike(query)}%`;
  const hits: SearchHit[] = [];

  // --- Ideas ---
  const ideaRows = await db
    .select()
    .from(ideas)
    .where(or(like(ideas.title, pattern), like(ideas.description, pattern)))
    .orderBy(desc(ideas.createdAt))
    .limit(limit);
  for (const row of ideaRows) {
    hits.push({
      kind: 'idea',
      id: row.id,
      title: row.title,
      snippet: snippetOf(row.description || row.title, query),
      route: '/ideas',
      updatedAt: row.createdAt,
    });
  }

  // --- Goals ---
  const goalRows = await db
    .select()
    .from(goals)
    .where(like(goals.title, pattern))
    .orderBy(desc(goals.updatedAt))
    .limit(limit);
  for (const row of goalRows) {
    hits.push({
      kind: 'goal',
      id: row.id,
      title: row.title,
      snippet: `${row.progress}% · ${row.status}`,
      route: '/goals',
      updatedAt: row.updatedAt,
    });
  }

  // --- Feed ---
  const feedRows = await db
    .select()
    .from(feedEditions)
    .where(like(feedEditions.title, pattern))
    .orderBy(desc(feedEditions.createdAt))
    .limit(limit);
  for (const row of feedRows) {
    hits.push({
      kind: 'feed',
      id: row.id,
      title: row.title,
      snippet: row.editionLabel,
      route: '/feed',
      updatedAt: row.createdAt,
    });
  }

  // --- Artifacts ---
  const artifactRows = await db
    .select()
    .from(artifacts)
    .where(or(like(artifacts.title, pattern), like(artifacts.summary, pattern)))
    .orderBy(desc(artifacts.updatedAt))
    .limit(limit);
  for (const row of artifactRows) {
    hits.push({
      kind: 'artifact',
      id: row.id,
      title: row.title,
      snippet: snippetOf(row.summary || row.title, query),
      route: `/artifact/${row.id}`,
      updatedAt: row.updatedAt,
    });
  }

  // --- Threads ---
  const threadRows = await db
    .select()
    .from(threads)
    .where(like(threads.title, pattern))
    .orderBy(desc(threads.updatedAt))
    .limit(limit);
  for (const row of threadRows) {
    hits.push({
      kind: 'thread',
      id: row.id,
      title: row.title,
      snippet: row.isMain ? '主对话' : '侧边对话',
      route: row.isMain ? '/' : `/?thread=${row.id}`,
      updatedAt: row.updatedAt,
    });
  }

  // Disabled until the migrated business DB can be queried by kind reliably;
  // message rows are JSON blobs, so text search needs a json_extract scan.
  return rank(hits, query).slice(0, limit);
}

/** Exact-title matches first, then most recent. */
function rank(hits: SearchHit[], query: string): SearchHit[] {
  const lower = query.toLowerCase();
  return hits.sort((a, b) => {
    const aExact = a.title.toLowerCase().includes(lower) ? 1 : 0;
    const bExact = b.title.toLowerCase().includes(lower) ? 1 : 0;
    if (aExact !== bExact) return bExact - aExact;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export { and, sql };
