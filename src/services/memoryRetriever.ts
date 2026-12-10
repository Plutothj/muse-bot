import { memoryFiles } from '../db/schema.js';
import {
  addEpisode,
  deleteFact,
  MemorySourceInvalidated,
  listCoreFacts,
  listFacts,
  listRecentEpisodes,
  readMemoryFile,
  upsertFact,
  writeMemoryFile,
  type MemorySourceTask,
} from '../storage/memory.js';
import type { MemoryFact } from '../types/memory.js';
import { buildMemoryFiles, formatFactContent } from './memoryFiles.js';
import { classifyMemoryCategory, normalizeMemoryFact, stripImportantDateText } from './importantDates.js';
import { containsSecret } from './memorySafety.js';
import { recallFactIds } from './factRecall.js';

/**
 * The user-authored mirrors that the model should treat as ground truth.
 *
 * MEMORY.md is generated from the fact table, so feeding it back at full weight
 * would duplicate what the extractor already contributes; USER.md and SOUL.md
 * are written by the user and are the two that carry real authority.
 */
const AUTHORITATIVE_MIRRORS = ['USER.md', 'SOUL.md'] as const;
const MIRROR_BUDGET_CHARS = 1800;

async function readMemoryMirrors(): Promise<Array<{ name: string; content: string }>> {
  const files = await Promise.all(
    AUTHORITATIVE_MIRRORS.map(async (name) => ({
      name,
      content: (await readMemoryFile(name)) ?? '',
    })),
  );
  return files.filter((file) => file.content.trim().length > 0);
}

/**
 * Memory assembly for the system prompt.
 *
 * ## Split of responsibilities (do not blur this)
 *
 * - **User profile → Mastra `WorkingMemory`.** `museAgent` is configured with
 *   `workingMemory: { enabled, scope: 'resource', template }`; Mastra keeps the
 *   block and updates it through its own tool. That is the authoritative source
 *   for "who is this user", and this module reads it with `getWorkingMemory()`
 *   instead of re-deriving a profile from a fact table.
 * - **Episodes + free-form recall → `memory_facts` / `memory_episodes`.** These
 *   carry per-fact confidence, supersession and user-editable Markdown mirrors,
 *   which WorkingMemory does not model. User console edits and chat imports land
 *   here.
 *
 * Do NOT add a second copy of the profile into the static prompt: two blocks
 * describing the same person drift apart, and the model then has to guess which
 * one is right.
 *
 * ## Cache split
 *
 * The block is split into a static half (safe in the cached prompt prefix) and a
 * dynamic half (query-dependent, injected next to the user turn).
 *
 * ## Recall strategy
 *
 * `memory_facts` recall is semantic (`factRecall.ts`, LibSQLVector + the shared
 * embedder) with the 2-gram scorer kept as an offline fallback. Mastra's own
 * `SemanticRecall` is enabled separately on `museAgent` and covers a different
 * target — past conversation messages rather than stored facts. Both run; see
 * the header of `factRecall.ts` for why they are not the same feature.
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
  /**
   * Markdown block injected as `<user_memory>`.
   *
   * This is the *combined* view, kept for the settings/memory debug endpoint.
   * The agent itself must use the split halves below: putting `text` in the
   * system prompt would change the cached prefix on every turn.
   */
  text: string;
  /**
   * Stable half: core profile + the user's hand-written mirrors.
   *
   * Only changes when a fact is extracted or the user edits USER.md/SOUL.md —
   * not per question — so it is safe inside the cached system prefix.
   */
  staticText: string;
  /**
   * Per-turn half: keyword-recalled facts and recent episodes.
   *
   * Must be injected as a message next to the user turn. Anything that depends
   * on the current question belongs here, or the KV-cache dies every turn.
   */
  dynamicText: string;
  coreFacts: MemoryFact[];
  recalledFacts: MemoryFact[];
  recentEpisodes: Array<{ summary: string; occurredAt: string }>;
};

const EMPTY_STATIC = '暂无长期记忆摘要';

/**
 * Reads the user profile from Mastra's WorkingMemory.
 *
 * Deliberately lazy-imported: `mastra/agents/muse-agent` imports this module for
 * prompt assembly, so a static import here would create a cycle.
 *
 * Returns null when WorkingMemory is empty or the agent is not reachable; the
 * caller then falls back to whatever facts exist instead of showing an empty
 * profile to the model.
 */
async function readWorkingMemoryProfile(): Promise<string | null> {
  try {
    const { mastra } = await import('../mastra/index.js');
    const agent = mastra.getAgent('museAgent');
    const agentMemory = await agent.getMemory();
    if (!agentMemory) return null;
    const block = await agentMemory.getWorkingMemory({
      threadId: 'main',
      resourceId: 'owner',
    });
    const trimmed = block?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : null;
  } catch (error) {
    console.warn('[memory] working memory read failed', error);
    return null;
  }
}

export async function retrieveMemory(input: {
  query?: string;
  city?: string;
  purpose?: 'chat' | 'proactive';
}): Promise<RetrievedMemory> {
  const [core, allFacts, episodes, mirrors, rawWorkingProfile, dateHistory] = await Promise.all([
    listCoreFacts(CORE_LINE_BUDGET),
    listFacts(),
    listRecentEpisodes({ days: 7, limit: 20 }),
    // The Markdown mirrors are the user's own edits and outrank anything the
    // extractor inferred. They used to be written to disk and then never read,
    // so an edit in /settings/memory changed nothing the model could see.
    readMemoryMirrors(),
    readWorkingMemoryProfile(),
    input.purpose === 'proactive'
      ? Promise.all([listFacts({ status: 'deleted' }), listFacts({ status: 'superseded' })]).then((groups) => groups.flat())
      : Promise.resolve([]),
  ]);
  // Dates reach the proactive brain only through the current structured date facts.
  // This also screens legacy dates copied into USER/SOUL/WorkingMemory/episodes.
  const dateFacts = [...allFacts, ...dateHistory];
  const clean = (text: string) => input.purpose === 'proactive' ? stripImportantDateText(text, dateFacts) : text;
  const workingProfile = rawWorkingProfile ? clean(rawWorkingProfile) : null;
  const usable = (fact: MemoryFact) => fact.content.trim().length > 0 && (
    input.purpose !== 'proactive' || (classifyMemoryCategory(fact) !== 'important_date' && clean(fact.content) === fact.content.trim())
  );

  // Blank facts are cleared slots, not knowledge (see memoryFiles.renderFacts).
  // Keeping them here made the model see an empty, "confirmed" home_city and
  // then fill it in from whatever stale city the snapshot still carried.
  const usableCore = core.filter(usable);
  const usableFacts = allFacts.filter(usable);

  const coreIds = new Set(usableCore.map((fact) => fact.id));
  const candidates = usableFacts.filter((fact) => !coreIds.has(fact.id));
  const terms = termList(input.query ?? '');

  /**
   * Semantic first, keywords second.
   *
   * The old scorer was pure 2-gram substring matching, so a paraphrase recalled
   * nothing: asking about "体检报告" could not surface a stored "血常规指标".
   * `recallFactIds` returns null (not []) when the vector path is unavailable,
   * which is the signal to fall back rather than conclude there were no matches.
   */
  const semantic = input.query ? await recallFactIds(input.query, candidates, 5) : null;
  const recalledFacts =
    semantic === null
      ? candidates
          .map((fact) => ({ fact, score: scoreFact(fact, terms) }))
          .filter((entry) => entry.score > 0.3)
          .sort((a, b) => b.score - a.score)
          .slice(0, 5)
          .map((entry) => entry.fact)
      : (() => {
          const byId = new Map(candidates.map((fact) => [fact.id, fact]));
          return semantic
            .map((hit) => byId.get(hit.id))
            .filter((fact): fact is (typeof candidates)[number] => Boolean(fact));
        })();

  // Recency-decayed episode recall; bias toward the city we are in right now.
  const episodesScored = episodes
    .filter((episode) => clean(episode.summary) === episode.summary.trim())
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

  // --- Static half: changes only when memory changes, not when the user asks. ---
  const staticLines: string[] = [];

  // The profile comes from Mastra WorkingMemory when it has been filled; the
  // fact table is only the fallback for a fresh install or a console-edited
  // install that has not gone through a chat turn yet. Never render both — two
  // competing descriptions of the same person make the model pick arbitrarily.
  if (workingProfile) {
    staticLines.push('【用户画像】', workingProfile);
  } else if (usableCore.length > 0) {
    // `usableCore`, not `core`: blank rows are cleared slots, and rendering them
    // here reintroduced the empty "confirmed" facts that the filter above exists
    // to remove.
    staticLines.push('【核心画像】');
    for (const fact of usableCore) {
      staticLines.push(`- ${formatFactContent(fact.content, undefined, fact.factKey)}${fact.visibility === 'private' ? ' [仅内部参考，对外沟通严禁提及]' : ''}`);
    }
  }
  if (mirrors.length > 0) {
    // Placed last and labelled as authoritative: when the user edits these,
    // their wording wins over anything the extractor inferred above.
    staticLines.push('【用户手写的记忆（最高可信度，与上面冲突时以此为准）】');
    let budget = MIRROR_BUDGET_CHARS;
    for (const file of mirrors) {
      if (budget <= 0) break;
      const body = clean(file.content).trim().slice(0, budget);
      budget -= body.length;
      staticLines.push(`--- ${file.name} ---`, body);
    }
  }

  // --- Dynamic half: recalled by this turn's words, so it must not sit in the
  // cached prefix. ---
  const dynamicLines: string[] = [];
  if (recalledFacts.length > 0) {
    dynamicLines.push('【相关记忆】');
    for (const fact of recalledFacts) {
      dynamicLines.push(`- ${formatFactContent(fact.content, undefined, fact.factKey)}${fact.visibility === 'private' ? ' [仅内部参考]' : ''}`);
    }
  }
  if (episodesScored.length > 0) {
    dynamicLines.push('【近期情景】');
    for (const episode of episodesScored) {
      const day = episode.occurredAt.slice(0, 10);
      dynamicLines.push(`- ${day} ${episode.summary}`);
    }
  }

  const staticText = staticLines.join('\n');
  const dynamicText = dynamicLines.join('\n');

  return {
    text: [staticText, dynamicText].filter(Boolean).join('\n') || EMPTY_STATIC,
    staticText: staticText || EMPTY_STATIC,
    dynamicText,
    coreFacts: usableCore,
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
let mirrorWriteQueue: Promise<unknown> = Promise.resolve();
export function rebuildMemoryMirrors(): Promise<{ files: Record<string, string> }> {
  const task = mirrorWriteQueue.then(async () => {
    const [facts, episodes] = await Promise.all([listFacts(), listRecentEpisodes({ days: 14, limit: 40 })]);
    const files = buildMemoryFiles({ facts, episodes });
    for (const [name, content] of Object.entries(files)) await writeMemoryFile(name, content);
    return { files };
  });
  mirrorWriteQueue = task.catch(() => undefined);
  return task;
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
    sourceRef?: string;
  }>;
  forget?: Array<{ factKey: string }>;
  episode?: { summary: string; category: string; importance: number } | null;
  threadId?: string;
  sourceTask?: MemorySourceTask;
  createOnly?: boolean;
}): Promise<{ written: number; forgotten: number; episode: boolean }> {
  let written = 0;
  let forgotten = 0;

  const forgottenKeys = new Set((input.forget ?? []).map((request) => request.factKey));
  for (const candidate of input.facts) {
    if (forgottenKeys.has(candidate.factKey)) continue;
    try {
      const fact = normalizeMemoryFact(candidate);
      if ([fact.content, fact.factKey, fact.sourceRef ?? ''].some(containsSecret)) throw new Error('内容包含敏感凭证，已拒绝写入');
      const result = await upsertFact({
        ...fact,
        confidence: candidate.confidence,
        sourceRef: fact.sourceRef ?? input.threadId,
        sourceTask: input.sourceTask,
        createOnly: input.createOnly && fact.category === 'important_date',
      });
      if (result.written !== false) written += 1;
    } catch (error) {
      if (error instanceof MemorySourceInvalidated) continue;
      if (input.sourceTask) continue; // One malformed model fact must not discard the valid batch.
      throw error;
    }
  }

  for (const request of input.forget ?? []) {
    const rows = (await listFacts()).filter((fact) => fact.factKey === request.factKey);
    for (const row of rows) {
      if (await deleteFact(row.id, input.sourceTask)) forgotten += 1;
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
