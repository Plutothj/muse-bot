import { eq } from 'drizzle-orm';

import { db } from '../db/index.js';
import { cloudModels, userSettings } from '../db/schema.js';
import { defaultModel, fastModel, heavyModel, visionModel } from '../mastra/config.js';
import { getModelProviders, validateProviderModel } from './modelProviders.js';

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';
export type ModelTierTag = 'fast' | 'standard' | 'heavy' | 'vision';

export type CloudModelEntry = {
  id: string;
  label: string;
  description: string;
  tier: ModelTierTag;
  supportsThinking: boolean;
  supportsVision: boolean;
  visionSupport?: 'supported' | 'unsupported' | 'unknown';
  costHint: string;
  isPreset: boolean;
  providerId?: string;
  available?: boolean;
};

export type ModelPreference = {
  mode: 'auto' | 'manual';
  modelId: string | null;
  thinkingLevel: ThinkingLevel;
};

export type CloudModelsState = {
  models: CloudModelEntry[];
  preference: ModelPreference;
  defaults: {
    defaultModel: string;
    fastModel: string;
    heavyModel: string;
    visionModel: string;
  };
};

const OWNER_ID = 'owner';

const DEFAULT_PREFERENCE: ModelPreference = {
  mode: 'auto',
  modelId: null,
  thinkingLevel: 'medium',
};

const CURATED_PRESETS: CloudModelEntry[] = [
  {
    id: 'tencent-tokenhub/hy4-flash',
    label: 'HY4 Flash',
    description: '日常对话、工具调用与低延迟响应',
    tier: 'fast',
    supportsThinking: true,
    supportsVision: true,
    costHint: '¥4/M',
    isPreset: true,
  },
  {
    id: 'tencent-tokenhub/hy4-pro',
    label: 'HY4 Pro',
    description: '复杂规划、多步推理与长文生成',
    tier: 'heavy',
    supportsThinking: true,
    supportsVision: true,
    costHint: '¥16/M',
    isPreset: true,
  },
  {
    id: 'tencent-tokenhub/deepseek-v3.2',
    label: 'DeepSeek V3.2',
    description: '通用编码、分析与高性价比主力',
    tier: 'standard',
    supportsThinking: true,
    supportsVision: false,
    costHint: '¥8/M',
    isPreset: true,
  },
  {
    id: 'tencent-tokenhub/deepseek-r1',
    label: 'DeepSeek R1',
    description: '高强度逻辑推理与数学/方案拆解',
    tier: 'heavy',
    supportsThinking: true,
    supportsVision: false,
    costHint: '¥16/M',
    isPreset: true,
  },
  {
    id: 'deepseek/deepseek-chat',
    label: 'DeepSeek Chat (直连)',
    description: 'DeepSeek 官方标准对话模型',
    tier: 'standard',
    supportsThinking: true,
    supportsVision: false,
    costHint: '¥4/M',
    isPreset: true,
  },
  {
    id: 'deepseek/deepseek-reasoner',
    label: 'DeepSeek Reasoner (直连)',
    description: 'DeepSeek 官方深度思考模型',
    tier: 'heavy',
    supportsThinking: true,
    supportsVision: false,
    costHint: '¥8/M',
    isPreset: true,
  },
];

function deriveModelLabel(modelId: string): string {
  const tail = modelId.split('/').pop() ?? modelId;
  return tail
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 3 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)))
    .join(' ');
}

function buildBuiltinPresets(): CloudModelEntry[] {
  const map = new Map<string, CloudModelEntry>();
  for (const preset of CURATED_PRESETS) {
    map.set(preset.id, preset);
  }
  const envConfigured: Array<{ id: string; tier: ModelTierTag; description: string }> = [
    { id: fastModel, tier: 'fast', description: '当前环境快速路由默认模型' },
    { id: defaultModel, tier: 'standard', description: '当前环境主力默认模型' },
    { id: heavyModel, tier: 'heavy', description: '当前环境重度规划默认模型' },
    { id: visionModel, tier: 'vision', description: '当前环境视觉理解默认模型' },
  ];
  for (const item of envConfigured) {
    const id = item.id?.trim();
    if (!id || map.has(id)) continue;
    map.set(id, {
      id,
      label: deriveModelLabel(id),
      description: item.description,
      tier: item.tier,
      supportsThinking: true,
      supportsVision: item.tier === 'vision',
      costHint: '',
      isPreset: true,
    });
  }
  return [...map.values()];
}

function normalizeTier(raw: unknown): ModelTierTag {
  if (raw === 'fast' || raw === 'standard' || raw === 'heavy' || raw === 'vision') return raw;
  return 'standard';
}

function normalizeThinkingLevel(raw: unknown): ThinkingLevel {
  if (raw === 'off' || raw === 'low' || raw === 'medium' || raw === 'high') return raw;
  return 'medium';
}

let cachedPreference: ModelPreference = { ...DEFAULT_PREFERENCE };

export function getCachedModelPreference(): ModelPreference {
  return { ...cachedPreference };
}

async function readSavedPreference(): Promise<ModelPreference> {
  const rows = await db
    .select({ modelPreference: userSettings.modelPreference })
    .from(userSettings)
    .where(eq(userSettings.userId, OWNER_ID))
    .limit(1);
  const raw = rows[0]?.modelPreference;
  const resolved: ModelPreference = {
    mode: raw?.mode === 'manual' && raw.modelId ? 'manual' : 'auto',
    modelId: typeof raw?.modelId === 'string' && raw.modelId.trim() ? raw.modelId.trim() : null,
    thinkingLevel: normalizeThinkingLevel(raw?.thinkingLevel),
  };
  cachedPreference = resolved;
  return resolved;
}

export async function listMergedCloudModels(): Promise<CloudModelEntry[]> {
  const presets = buildBuiltinPresets();
  const presetIds = new Set(presets.map((p) => p.id));
  const rows = await db.select().from(cloudModels);
  const rowMap = new Map(rows.map((row) => [row.id, row]));

  const out: CloudModelEntry[] = [];
  for (const preset of presets) {
    const override = rowMap.get(preset.id);
    if (override?.hidden) continue;
    if (override) {
      out.push({
        id: override.id,
        label: override.label || preset.label,
        description: override.description || preset.description,
        tier: normalizeTier(override.tier),
        supportsThinking: Boolean(override.supportsThinking),
        supportsVision: Boolean(override.supportsVision),
        costHint: override.costHint ?? preset.costHint,
        isPreset: true,
      });
    } else {
      out.push(preset);
    }
  }

  // Append custom user-added models (sorted most recently updated first? keep insertion/update order).
  for (const row of rows) {
    if (presetIds.has(row.id) || row.hidden) continue;
    out.push({
      id: row.id,
      label: row.label || deriveModelLabel(row.id),
      description: row.description ?? '',
      tier: normalizeTier(row.tier),
      supportsThinking: Boolean(row.supportsThinking),
      supportsVision: Boolean(row.supportsVision),
      costHint: row.costHint ?? '',
      isPreset: false,
    });
  }

  const discovered = (await getModelProviders()).flatMap((provider) => provider.models);
  const discoveredIds = new Set(discovered.map((model) => model.id));
  return [
    ...discovered.filter((model) => !rowMap.get(model.id)?.hidden),
    ...out.filter((model) => !discoveredIds.has(model.id)).map((model) => ({
      ...model, providerId: model.id.split('/')[0], available: false,
    })),
  ];
}

export async function getCloudModelsState(): Promise<CloudModelsState> {
  const [models, preference] = await Promise.all([
    listMergedCloudModels(),
    readSavedPreference(),
  ]);
  return {
    models,
    preference,
    defaults: { defaultModel, fastModel, heavyModel, visionModel },
  };
}

export async function saveModelPreference(
  patch: Partial<ModelPreference>,
): Promise<ModelPreference> {
  const current = await readSavedPreference();
  const nextMode = patch.mode ?? current.mode;
  const nextModelId =
    patch.modelId !== undefined
      ? typeof patch.modelId === 'string' && patch.modelId.trim()
        ? patch.modelId.trim()
        : null
      : current.modelId;
  const next: ModelPreference = {
    mode: nextMode === 'manual' && nextModelId ? 'manual' : 'auto',
    modelId: nextMode === 'auto' ? null : nextModelId,
    thinkingLevel:
      patch.thinkingLevel !== undefined
        ? normalizeThinkingLevel(patch.thinkingLevel)
        : current.thinkingLevel,
  };

  if (next.mode === 'manual' && next.modelId) {
    await validateProviderModel(next.modelId);
  }

  const now = new Date().toISOString();
  const existing = await db
    .select({ userId: userSettings.userId })
    .from(userSettings)
    .where(eq(userSettings.userId, OWNER_ID))
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(userSettings)
      .set({ modelPreference: next, updatedAt: now })
      .where(eq(userSettings.userId, OWNER_ID));
  } else {
    await db.insert(userSettings).values({
      userId: OWNER_ID,
      proactivity: 'balanced',
      quietHours: { enabled: true, start: '23:00', end: '07:00' },
      connectors: {},
      modelPreference: next,
      updatedAt: now,
    });
  }

  cachedPreference = next;
  return next;
}

export async function upsertCloudModel(input: {
  id: string;
  label?: string;
  description?: string;
  tier?: ModelTierTag;
  supportsThinking?: boolean;
  supportsVision?: boolean;
  costHint?: string;
  previousId?: string;
}): Promise<CloudModelEntry> {
  const id = input.id.trim();
  if (!id || !/^[a-zA-Z0-9._:/-]+$/.test(id)) {
    throw new Error('模型 ID 格式无效，请填写如 provider/model-name 的标识');
  }

  await validateProviderModel(id);

  const presetIds = new Set(buildBuiltinPresets().map((p) => p.id));
  const isPreset = presetIds.has(id);
  const label = (input.label ?? '').trim() || deriveModelLabel(id);
  const description = (input.description ?? '').trim();
  const tier = normalizeTier(input.tier);
  const supportsThinking = input.supportsThinking ?? true;
  const supportsVision = input.supportsVision ?? false;
  const costHint = (input.costHint ?? '').trim();
  const now = new Date().toISOString();

  const previousId = input.previousId?.trim();
  if (previousId && previousId !== id) {
    if (presetIds.has(previousId)) {
      await db
        .insert(cloudModels)
        .values({
          id: previousId,
          label: deriveModelLabel(previousId),
          hidden: true,
          isPreset: true,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: cloudModels.id,
          set: { hidden: true, updatedAt: now },
        });
    } else {
      await db.delete(cloudModels).where(eq(cloudModels.id, previousId));
    }

    const pref = await readSavedPreference();
    if (pref.modelId === previousId) {
      await saveModelPreference({ mode: 'manual', modelId: id });
    }
  }

  await db
    .insert(cloudModels)
    .values({
      id,
      label,
      description,
      tier,
      supportsThinking,
      supportsVision,
      costHint,
      isPreset,
      hidden: false,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: cloudModels.id,
      set: {
        label,
        description,
        tier,
        supportsThinking,
        supportsVision,
        costHint,
        isPreset,
        hidden: false,
        updatedAt: now,
      },
    });

  return {
    id,
    label,
    description,
    tier,
    supportsThinking,
    supportsVision,
    costHint,
    isPreset,
  };
}

export async function deleteCloudModel(rawId: string): Promise<{ deleted: boolean }> {
  const id = rawId.trim();
  if (!id) return { deleted: false };

  const discovered = (await getModelProviders()).flatMap((provider) => provider.models);
  const preset = [...discovered, ...buildBuiltinPresets()].find((model) => model.id === id);
  const now = new Date().toISOString();

  if (preset) {
    await db
      .insert(cloudModels)
      .values({
        id,
        label: preset.label,
        description: preset.description,
        tier: preset.tier,
        supportsThinking: preset.supportsThinking,
        supportsVision: preset.supportsVision,
        costHint: preset.costHint,
        isPreset: true,
        hidden: true,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: cloudModels.id,
        set: { hidden: true, updatedAt: now },
      });
  } else {
    await db.delete(cloudModels).where(eq(cloudModels.id, id));
  }

  const pref = await readSavedPreference();
  if (pref.modelId === id) {
    await saveModelPreference({ mode: 'auto', modelId: null });
  }
  return { deleted: true };
}

/**
 * Maps Muse's 4-level thinking preference into the active model provider's
 * native `providerOptions` envelope.
 */
export function buildThinkingProviderOptions(
  modelId: string,
  thinkingLevel: ThinkingLevel,
  supportsThinking: boolean,
): Record<string, Record<string, unknown>> | undefined {
  if (!supportsThinking) return undefined;

  const provider = (modelId.split('/')[0] ?? 'openai').trim().toLowerCase();

  if (thinkingLevel === 'off') {
    if (provider === 'anthropic') {
      return { anthropic: { thinking: { type: 'disabled' } } };
    }
    if (provider === 'google') {
      return { google: { thinkingConfig: { thinkingBudget: 0 } } };
    }
    if (provider === 'deepseek') {
      return { deepseek: { thinking: { type: 'disabled' } } };
    }
    return undefined;
  }

  if (provider === 'anthropic') {
    const budgetTokens = thinkingLevel === 'low' ? 2048 : thinkingLevel === 'medium' ? 6144 : 16384;
    return {
      anthropic: {
        sendReasoning: true,
        thinking: { type: 'enabled', budgetTokens },
      },
    };
  }

  if (provider === 'google') {
    const thinkingBudget = thinkingLevel === 'low' ? 1024 : thinkingLevel === 'medium' ? 4096 : 12288;
    return {
      google: {
        thinkingConfig: { includeThoughts: true, thinkingBudget },
      },
    };
  }

  if (provider === 'deepseek') {
    return {
      deepseek: {
        thinking: { type: 'enabled' },
        reasoningEffort: thinkingLevel,
      },
    };
  }

  // OpenAI-compatible & Mastra gateway providers (including tencent-tokenhub, openai, xai, azure).
  return {
    [provider || 'openai']: {
      reasoningEffort: thinkingLevel,
    },
  };
}
