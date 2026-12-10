import { z } from 'zod';
import type { CloudModelEntry } from './modelConfig.js';
import { readProviderSecret, writeProviderSecret } from './modelProviderVault.js';

const PROVIDERS = [
  { id: 'tencent-tokenhub', label: '腾讯 TokenHub', baseUrl: 'https://tokenhub.tencentmaas.com/v1', envKey: 'TENCENT_TOKENHUB_API_KEY', modelsPath: '/models' },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', envKey: 'DEEPSEEK_API_KEY', modelsPath: '/models' },
  { id: 'moonshot', label: 'Kimi · Moonshot', baseUrl: 'https://api.moonshot.cn/v1', envKey: 'MOONSHOT_API_KEY', modelsPath: '/models' },
  { id: 'siliconflow', label: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', envKey: 'SILICONFLOW_API_KEY', modelsPath: '/models?sub_type=chat' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', envKey: 'OPENAI_API_KEY', modelsPath: '/models' },
] as const;

type Provider = (typeof PROVIDERS)[number];
const remoteModelSchema = z.object({
  id: z.string().trim().min(1).max(256).regex(/^[a-zA-Z0-9._:/-]+$/),
  name: z.string().optional(),
  input_modalities: z.array(z.string()).optional(),
});
const catalogSchema = z.object({ data: z.array(remoteModelSchema).max(10000) });
const storedSchema = z.object({ apiKey: z.string().min(1), catalog: catalogSchema, updatedAt: z.string() });
type StoredProvider = z.infer<typeof storedSchema>;

export interface ModelProviderEntry {
  id: string;
  label: string;
  baseUrl: string;
  configured: boolean;
  models: CloudModelEntry[];
  updatedAt: string | null;
}

export class ModelProviderError extends Error {}

function providerById(id: string): Provider {
  const provider = PROVIDERS.find((entry) => entry.id === id);
  if (!provider) throw new ModelProviderError('请选择支持的预设供应商');
  return provider;
}

async function readStored(provider: Provider): Promise<StoredProvider | null> {
  const raw = await readProviderSecret(provider.id);
  if (raw === null) return null;
  const parsed = storedSchema.safeParse(raw);
  if (!parsed.success) throw new ModelProviderError('供应商配置格式损坏，请重新配置');
  return parsed.data;
}

function toEntry(provider: Provider, stored: StoredProvider | null): ModelProviderEntry {
  const uniqueModels = new Map(stored?.catalog.data.map((model) => [model.id, model]) ?? []);
  const models = [...uniqueModels.values()]
    .filter((model) => !/(embedding|rerank|whisper|tts|dall-e|moderation|realtime|transcri|image|audio|sora|babbage|davinci)/i.test(model.id))
    .map((model): CloudModelEntry => ({
      id: `${provider.id}/${model.id}`,
      label: model.name || model.id,
      description: `${provider.label} · ${model.id}`,
      tier: 'standard',
      supportsThinking: false,
      supportsVision: model.input_modalities?.includes('image') ?? false,
      visionSupport: model.input_modalities ? (model.input_modalities.includes('image') ? 'supported' : 'unsupported') : 'unknown',
      costHint: '按供应商计费',
      isPreset: true,
      providerId: provider.id,
      available: true,
    }));
  return {
    id: provider.id, label: provider.label, baseUrl: provider.baseUrl,
    configured: Boolean(stored?.apiKey || process.env[provider.envKey]),
    models, updatedAt: stored?.updatedAt ?? null,
  };
}

export async function getModelProviders(): Promise<ModelProviderEntry[]> {
  return Promise.all(PROVIDERS.map(async (provider) => toEntry(provider, await readStored(provider))));
}

async function providerRequest(provider: Provider, apiKey: string, path: string, body?: unknown): Promise<unknown> {
  try {
    const response = await fetch(`${provider.baseUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
    });
    if (!response.ok) {
      if (response.status === 401) throw new ModelProviderError(`${provider.label} API Key 无效，请重新填写`);
      if (response.status === 403) throw new ModelProviderError(`${provider.label} 拒绝访问，请检查 Key 权限和模型开通状态`);
      if (response.status === 429 || response.status === 402) throw new ModelProviderError(`${provider.label} 额度不足或请求过快，请检查余额后重试`);
      if (response.status === 400 || response.status === 404) throw new ModelProviderError(`${provider.label} 模型或服务不可用，或不支持对话工具调用；请刷新模型列表并确认服务已开通`);
      throw new ModelProviderError(`${provider.label} 服务暂时不可用（${response.status}），请稍后重试`);
    }
    return await response.json() as unknown;
  } catch (error) {
    if (error instanceof ModelProviderError) throw error;
    throw new ModelProviderError(`${provider.label} 连接失败或超时，请检查服务端网络后重试`);
  }
}

async function discover(provider: Provider, apiKey?: string): Promise<StoredProvider> {
  const stored = await readStored(provider);
  const key = apiKey?.trim() || stored?.apiKey || process.env[provider.envKey]?.trim();
  if (!key) throw new ModelProviderError(`请先填写 ${provider.label} 的 API Key`);
  const parsed = catalogSchema.safeParse(await providerRequest(provider, key, provider.modelsPath));
  if (!parsed.success) throw new ModelProviderError('供应商返回了无效的模型列表，请稍后重试');
  return { apiKey: key, catalog: parsed.data, updatedAt: new Date().toISOString() };
}

export async function refreshProviderModels(providerId: string, apiKey?: string): Promise<ModelProviderEntry> {
  const provider = providerById(providerId);
  return toEntry(provider, await discover(provider, apiKey));
}

async function probe(provider: Provider, stored: StoredProvider, fullModelId: string): Promise<void> {
  const entry = toEntry(provider, stored).models.find((model) => model.id === fullModelId);
  if (!entry) throw new ModelProviderError('该模型不在此供应商的模型列表中，请刷新后重新选择');
  const result = await providerRequest(provider, stored.apiKey, '/chat/completions', {
    model: fullModelId.slice(provider.id.length + 1),
    messages: [{ role: 'user', content: 'Reply OK.' }],
    tools: [{ type: 'function', function: { name: 'connection_check', description: 'Connection check only', parameters: { type: 'object', properties: {} } } }],
    ...(provider.id === 'openai' ? { max_completion_tokens: 64 } : { max_tokens: 64 }),
    stream: false,
  });
  if (!z.object({ choices: z.array(z.object({ message: z.object({ role: z.literal('assistant') }) })).min(1) }).safeParse(result).success) {
    throw new ModelProviderError('模型未返回有效的对话响应，请选择其他模型');
  }
}

export async function configureProviderModel(providerId: string, modelId: string, apiKey?: string): Promise<ModelProviderEntry> {
  const provider = providerById(providerId);
  const stored = await discover(provider, apiKey);
  await probe(provider, stored, modelId);
  await writeProviderSecret(provider.id, stored);
  return toEntry(provider, stored);
}

export async function validateProviderModel(modelId: string): Promise<void> {
  const provider = providerById(modelId.split('/')[0] ?? '');
  const stored = await readStored(provider);
  if (!stored) throw new ModelProviderError('请先在供应商设置中获取模型列表并验证模型');
  await probe(provider, stored, modelId);
}

export async function resolveProviderModel(modelId: string) {
  const provider = PROVIDERS.find((entry) => modelId.startsWith(`${entry.id}/`));
  if (!provider) return modelId;
  const stored = await readStored(provider);
  if (!stored) return modelId;
  const remoteId = modelId.slice(provider.id.length + 1);
  if (!stored.catalog.data.some((model) => model.id === remoteId)) {
    throw new ModelProviderError('当前模型已不在该供应商的模型列表中，请重新选择');
  }
  return { providerId: provider.id, modelId: remoteId, url: provider.baseUrl, apiKey: stored.apiKey, api: 'chat' as const };
}

export function selectChatModel(input: {
  manual: boolean; modelId?: string | null; entry?: CloudModelEntry;
  hasImages: boolean; autoModel: string; visionModel: string;
}): string {
  if (input.manual && input.modelId) {
    if (input.hasImages && !input.entry?.supportsVision && input.entry?.visionSupport !== 'unknown') {
      throw new ModelProviderError('当前模型不支持图片，请选择支持图片的模型，或移除图片后重试');
    }
    return input.modelId;
  }
  return input.hasImages ? input.visionModel : input.autoModel;
}
