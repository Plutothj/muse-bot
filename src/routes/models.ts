import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';
import { z } from 'zod';

import {
  deleteCloudModel,
  getCloudModelsState,
  saveModelPreference,
  upsertCloudModel,
} from '../services/modelConfig.js';

const models = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

const preferenceSchema = z.object({
  mode: z.enum(['auto', 'manual']).optional(),
  modelId: z.string().nullable().optional(),
  thinkingLevel: z.enum(['off', 'low', 'medium', 'high']).optional(),
});

const upsertModelSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  description: z.string().optional(),
  tier: z.enum(['fast', 'standard', 'heavy', 'vision']).optional(),
  supportsThinking: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
  costHint: z.string().optional(),
  previousId: z.string().optional(),
});

models.get('/models', async (c) => {
  return c.json(await getCloudModelsState());
});

models.patch('/models/preference', async (c) => {
  const raw = await c.req.json().catch(() => null);
  const parsed = preferenceSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: 'Invalid model preference payload' }, 400);
  }
  await saveModelPreference(parsed.data);
  return c.json(await getCloudModelsState());
});

models.post('/models', async (c) => {
  const raw = await c.req.json().catch(() => null);
  const parsed = upsertModelSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: 'Invalid cloud model payload' }, 400);
  }
  try {
    const model = await upsertCloudModel(parsed.data);
    const state = await getCloudModelsState();
    return c.json({ ...state, model });
  } catch (error) {
    return c.json(
      { error: error instanceof Error ? error.message : 'Failed to save cloud model' },
      400,
    );
  }
});

models.post('/models/delete', async (c) => {
  const raw = await c.req.json<{ id?: string }>().catch(() => ({} as { id?: string }));
  const id = String(raw.id ?? '').trim();
  if (!id) return c.json({ error: 'id is required' }, 400);
  await deleteCloudModel(id);
  return c.json(await getCloudModelsState());
});

models.delete('/models', async (c) => {
  const id = String(c.req.query('id') ?? '').trim();
  if (!id) return c.json({ error: 'id query parameter is required' }, 400);
  await deleteCloudModel(id);
  return c.json(await getCloudModelsState());
});

export default models;
