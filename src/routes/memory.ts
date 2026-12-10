import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';
import { z } from 'zod';

import {
  MEMORY_FILE_NAMES,
  FactWriteConflict,
  deleteEpisodes,
  getFact,
  listFacts,
  listMemoryFiles,
  listRecentEpisodes,
  readMemoryFile,
  resetMemory,
  updateFact,
  writeMemoryFile,
} from '../storage/memory.js';
import type { MemoryFactCategory } from '../types/memory.js';
import { applyUserEdit, extractMemory, forgetFactById } from '../services/memoryExtractor.js';
import { removePlaceLinkedToFact, syncMemoryFactToPlace } from '../storage/places.js';
import { formatFactContent, humanizeFactKey } from '../services/memoryFiles.js';
import { containsSecret } from '../services/memorySafety.js';
import { MEMORY_CATEGORIES, memoryCategorySchema, normalizeMemoryFact, importantDatePresentation } from '../services/importantDates.js';
import { parseMemoryArchive } from '../services/memoryImport.js';
import { rebuildMemoryMirrors, retrieveMemory } from '../services/memoryRetriever.js';
import {
  buildProfileSummary,
  clearWorkingMemoryBlock,
  forgetProfileField,
  PROFILE_FIELDS,
  syncWorkingMemoryField,
} from '../services/userProfile.js';

const memory = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

const CATEGORIES = MEMORY_CATEGORIES;
const factFields = {
  content: z.string().trim().min(1).max(12000),
  category: memoryCategorySchema,
  visibility: z.enum(['private', 'shareable']),
};
const createFactSchema = z.object({
  ...factFields,
  category: factFields.category.optional(),
  visibility: factFields.visibility.optional(),
  factKey: z.string().trim().min(1).max(200),
  sourceRef: z.string().trim().min(1).max(1000).optional(),
}).strict();
const patchFactSchema = z.object(factFields).partial().strict()
  .refine((body) => Object.keys(body).length > 0, '至少提供一个修改字段');

function presentFact<T extends { factKey: string; category: string; content: string }>(fact: T) {
  const date = importantDatePresentation(fact);
  const label = date.importantDate?.title ?? humanizeFactKey(fact.factKey, date.category);
  const displayContent = formatFactContent(fact.content, label, fact.factKey, date.category) || fact.content.trim();
  return { ...fact, ...date, label, displayContent };
}

/** Facts grouped by category, for the visual card mode. */
memory.get('/facts', async (c) => {
  const category = c.req.query('category') as MemoryFactCategory | undefined;
  if (category && !CATEGORIES.includes(category)) {
    return c.json({ error: `category must be one of ${CATEGORIES.join(', ')}` }, 400);
  }
  const rows = (await listFacts()).filter((fact) => fact.status === 'active' && fact.content.trim().length > 0).map(presentFact);
  return c.json({ items: category ? rows.filter((fact) => fact.category === category) : rows, categories: CATEGORIES });
});

memory.post('/facts', async (c) => {
  const parsed = createFactSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: '记忆字段无效', details: parsed.error.issues }, 400);
  try {
    const fact = normalizeMemoryFact(parsed.data);
    await applyUserEdit({ ...fact, createOnly: fact.category === 'important_date' });
    const label = humanizeFactKey(fact.factKey, fact.category);
    await syncWorkingMemoryField(fact.factKey, formatFactContent(fact.content, label, fact.factKey, fact.category));
    await rebuildMemoryMirrors();
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '保存失败' }, error instanceof FactWriteConflict ? 409 : 400);
  }
  const rows = (await listFacts()).filter((fact) => fact.content.trim().length > 0);
  return c.json({ ok: true, items: rows.map(presentFact) }, 201);
});

memory.patch('/facts/:id', async (c) => {
  const parsed = patchFactSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: '记忆字段无效', details: parsed.error.issues }, 400);
  const existing = await getFact(c.req.param('id'));
  if (!existing || existing.status !== 'active') return c.json({ error: 'fact not found' }, 404);
  try {
    const fact = normalizeMemoryFact({ ...existing, ...parsed.data });
    if (containsSecret(fact.content)) return c.json({ error: '内容包含敏感凭证（密码/验证码/卡号），已拒绝写入' }, 400);
    const updated = await updateFact(existing.id, {
      content: fact.content, category: fact.category, visibility: fact.visibility, confidence: 1,
    });
    if (!updated) return c.json({ error: 'fact not found' }, 404);
    if (parsed.data.content !== undefined) {
      const label = humanizeFactKey(updated.factKey, updated.category);
      await syncWorkingMemoryField(updated.factKey, formatFactContent(updated.content, label, updated.factKey, updated.category));
      void syncMemoryFactToPlace(updated.factKey, updated.content).catch(() => undefined);
    }
    await rebuildMemoryMirrors();
    return c.json(presentFact(updated));
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '保存失败' }, 400);
  }
});

memory.delete('/facts/:id', async (c) => {
  const existing = await getFact(c.req.param('id'));
  const removed = await forgetFactById(c.req.param('id'));
  if (!removed) return c.json({ error: 'fact not found' }, 404);
  if (existing) {
    await forgetProfileField(existing.factKey);
  }
  await rebuildMemoryMirrors();
  return c.body(null, 204);
});

/** Recent dated memory episodes so users can inspect and prune remembered events. */
memory.get('/episodes', async (c) => {
  const days = Math.min(90, Math.max(1, Number(c.req.query('days') ?? 30) || 30));
  const limit = Math.min(50, Math.max(1, Number(c.req.query('limit') ?? 25) || 25));
  const items = await listRecentEpisodes({ days, limit });
  return c.json({ items });
});

memory.delete('/episodes/:id', async (c) => {
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'id is required' }, 400);
  await deleteEpisodes([id]);
  void rebuildMemoryMirrors().catch(() => undefined);
  return c.body(null, 204);
});

/** Raw Markdown mirrors (the "geek" tab). */
memory.get('/files', async (c) => {
  const files = await listMemoryFiles();
  if (files.length === 0) {
    const rebuilt = await rebuildMemoryMirrors();
    return c.json({
      files: Object.entries(rebuilt.files).map(([name, content]) => ({ name, content })),
      names: MEMORY_FILE_NAMES,
    });
  }
  return c.json({ files, names: MEMORY_FILE_NAMES });
});

memory.get('/files/:name', async (c) => {
  const name = c.req.param('name');
  if (!MEMORY_FILE_NAMES.includes(name as never)) {
    return c.json({ error: 'unknown memory file' }, 400);
  }
  const content = (await readMemoryFile(name)) ?? '';
  return c.json({ name, content });
});

memory.put('/files/:name', async (c) => {
  const name = c.req.param('name');
  if (!MEMORY_FILE_NAMES.includes(name as never)) {
    return c.json({ error: 'unknown memory file' }, 400);
  }
  const body = await c.req.json<{ content?: string }>().catch(() => ({}) as { content?: string });
  if (typeof body.content !== 'string') return c.json({ error: 'content is required' }, 400);
  // These files feed straight into the prompt, so they get the same secret
  // screen as the fact endpoints.
  if (containsSecret(body.content)) {
    return c.json({ error: '内容包含敏感凭证（密码/验证码/卡号），已拒绝写入' }, 400);
  }
  await writeMemoryFile(name, body.content);
  return c.json({ name, content: body.content });
});

/**
 * Imports an export from another assistant (zip of Markdown/JSON, or one file).
 *
 * The archive is parsed and secret-screened here, then a single extraction pass
 * turns it into structured facts. `dryRun` returns what would be imported so the
 * settings screen can show a preview before writing anything.
 */
memory.post('/import', async (c) => {
  const body = await c.req
    .json<{ base64?: string; text?: string; filename?: string; dryRun?: boolean }>()
    .catch(() => ({}) as Record<string, never>);

  let parsed;
  try {
    parsed = parseMemoryArchive({
      base64: body.base64,
      text: body.text,
      filename: body.filename,
    });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '导入失败' }, 400);
  }

  if (body.dryRun) {
    return c.json({
      ok: true,
      dryRun: true,
      files: parsed.files.map((file) => ({ name: file.name, chars: file.text.length })),
      skipped: parsed.skipped,
      truncated: parsed.truncated,
      preview: parsed.text.slice(0, 800),
    });
  }

  // Reuse the conversation extractor: it already knows how to turn prose into
  // deduplicated facts and refuses credentials a second time.
  const outcome = await extractMemory({
    userText: parsed.text,
    threadId: 'memory-import',
  });

  return c.json({
    ok: true,
    written: outcome?.written ?? 0,
    forgotten: outcome?.forgotten ?? 0,
    files: parsed.files.map((file) => ({ name: file.name, chars: file.text.length })),
    skipped: parsed.skipped,
    truncated: parsed.truncated,
  });
});

/** What the model would currently see, useful for debugging recall quality. */
memory.get('/preview', async (c) => {
  const recalled = await retrieveMemory({ query: c.req.query('q') ?? '' });
  return c.json({
    text: recalled.text,
    core: recalled.coreFacts.length,
    recalled: recalled.recalledFacts.length,
    episodes: recalled.recentEpisodes.length,
  });
});

/**
 * Profile completeness for the settings card.
 *
 * `missing[].ask` is the same wording the agent uses, so the user sees exactly
 * what would be asked rather than a dry field list.
 */
memory.get('/profile', async (c) => {
  const summary = await buildProfileSummary();
  return c.json({
    completeness: summary.completeness,
    settled: summary.settled,
    fields: PROFILE_FIELDS.map((field) => ({
      key: field.key,
      label: field.label,
      ask: field.ask,
      why: field.why,
      group: field.group,
      category: field.category,
      optional: Boolean(field.optional),
    })),
    filled: summary.filled,
    missing: summary.missing.map((field) => ({
      key: field.key,
      label: field.label,
      ask: field.ask,
      why: field.why,
      group: field.group,
      category: field.category,
      optional: Boolean(field.optional),
      contextual: Boolean(field.contextual),
    })),
  });
});

/** Updates a single profile slot across both WorkingMemory and memory_facts. */
memory.patch('/profile/:key', async (c) => {
  const key = c.req.param('key');
  const field = PROFILE_FIELDS.find((item) => item.key === key);
  if (!field) return c.json({ error: 'unknown profile field' }, 400);

  const parsed = z.object({ value: z.string().trim().min(1).max(12000) }).strict()
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'value is required and must be a non-empty string' }, 400);
  const value = parsed.data.value;
  if (containsSecret(value)) {
    return c.json({ error: '内容包含敏感凭证（密码/验证码/卡号），已拒绝写入' }, 400);
  }
  try {
    if (normalizeMemoryFact({ factKey: key, category: field.category, content: value }).category === 'important_date') {
      return c.json({ error: '生日与纪念日请保存为独立的重要日期，勿覆盖画像字段' }, 400);
    }
  } catch {
    return c.json({ error: '画像内容无效' }, 400);
  }

  await applyUserEdit({
    factKey: key,
    content: value,
    category: field.category,
    visibility: 'private',
  });
  await syncWorkingMemoryField(key, value);
  void rebuildMemoryMirrors().catch(() => undefined);
  return c.json({ ok: true, key, value });
});

/** Clears a single profile slot from both WorkingMemory and memory_facts. */
memory.delete('/profile/:key', async (c) => {
  const key = c.req.param('key');
  const field = PROFILE_FIELDS.find((item) => item.key === key);
  if (!field) return c.json({ error: 'unknown profile field' }, 400);

  await forgetProfileField(key);
  void removePlaceLinkedToFact(key).catch(() => undefined);
  void rebuildMemoryMirrors().catch(() => undefined);
  return c.body(null, 204);
});

memory.post('/reset', async (c) => {
  await resetMemory();
  await clearWorkingMemoryBlock();
  // Only evidence collected after reset may establish an exercise habit again.
  await forgetProfileField('exercise_habit');
  await rebuildMemoryMirrors();
  return c.json({ ok: true });
});

export default memory;
