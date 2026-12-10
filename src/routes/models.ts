import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';
import { z } from 'zod';
import { configureProviderModel, getModelProviders, ModelProviderError, refreshProviderModels, validateProviderModel } from '../services/modelProviders.js';

import {
  deleteCloudModel,
  getCloudModelsState,
  saveModelPreference,
  upsertCloudModel,
} from '../services/modelConfig.js';

const models = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

models.use('*', async (context, next) => {
  const sensitive = context.req.method !== 'GET' || context.req.path.includes('/providers');
  if (sensitive) {
    const token = process.env.BOT_API_TOKEN?.trim();
    if (!token) return context.json({ error: '请先在服务端设置 BOT_API_TOKEN，并在 App 中连接认证后配置供应商' }, 503);
    if (context.req.header('Authorization') !== `Bearer ${token}`) {
      return context.json({ error: '连接认证已失效，请重新连接服务端' }, 401);
    }
  }
  context.header('Cache-Control', 'no-store');
  await next();
});

models.get('/models/providers', async (context) => {
  return context.json({ providers: await getModelProviders() });
});

models.post('/models/providers/:providerId', async (context) => {
  const parsed = z.object({
    apiKey: z.string().trim().min(1).max(4096).optional(),
    modelId: z.string().min(1).max(512).optional(),
  }).safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: '供应商配置格式无效' }, 400);
  try {
    const { apiKey, modelId } = parsed.data;
    const providerId = context.req.param('providerId');
    const provider = modelId
      ? await configureProviderModel(providerId, modelId, apiKey)
      : await refreshProviderModels(providerId, apiKey);
    return context.json({ provider });
  } catch (error) {
    return context.json({ error: error instanceof ModelProviderError ? error.message : '供应商配置失败，请检查服务端密钥存储' }, 400);
  }
});

models.post('/models/validate', async (context) => {
  const parsed = z.object({ modelId: z.string().min(1).max(512) }).safeParse(await context.req.json().catch(() => null));
  if (!parsed.success) return context.json({ error: '请选择模型' }, 400);
  try {
    await validateProviderModel(parsed.data.modelId);
    return context.json({ valid: true });
  } catch (error) {
    return context.json({ error: error instanceof ModelProviderError ? error.message : '模型验证失败，请检查服务端配置' }, 400);
  }
});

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
  try {
    await saveModelPreference(parsed.data);
    return c.json(await getCloudModelsState());
  } catch (error) {
    return c.json({ error: error instanceof ModelProviderError ? error.message : '保存模型偏好失败，原设置未切换' }, 400);
  }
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
