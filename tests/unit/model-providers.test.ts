import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureProviderModel, getModelProviders, refreshProviderModels, resolveProviderModel, selectChatModel, validateProviderModel } from '../../src/services/modelProviders.js';
import modelsRoute from '../../src/routes/models.js';
import { libsqlClient } from '../../src/db/index.js';
import { saveModelPreference } from '../../src/services/modelConfig.js';
import { Agent } from '@mastra/core/agent';

describe('provider-bound model configuration', () => {
  let directory: string;
  const fetchMock = vi.fn<typeof fetch>();

  async function configureFixture(providerId: string, modelId: string, apiKey: string) {
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: modelId }] }));
    fetchMock.mockResolvedValueOnce(Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
    return configureProviderModel(providerId, `${providerId}/${modelId}`, apiKey);
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'muse-model-test-'));
    vi.stubEnv('MUSE_MODEL_VAULT_DIR', directory);
    for (const name of ['DEEPSEEK_API_KEY', 'TENCENT_TOKENHUB_API_KEY', 'OPENAI_API_KEY', 'MOONSHOT_API_KEY', 'SILICONFLOW_API_KEY']) vi.stubEnv(name, '');
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (!directory.startsWith(join(tmpdir(), 'muse-model-test-'))) throw new Error('Unsafe test cleanup');
    await rm(directory, { recursive: true, force: true });
  });

  it('shows supported providers without inventing available models', async () => {
    const providers = await getModelProviders();
    expect(providers.map((provider) => provider.id)).toEqual(expect.arrayContaining(['tencent-tokenhub', 'deepseek']));
    expect(providers.every((provider) => !provider.configured && provider.models.length === 0)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps exact upstream IDs, binds the key, and encrypts saved credentials', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: 'team/chat-v2' }, { id: 'text-embedding-v2' }] }));
    fetchMock.mockResolvedValueOnce(Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
    const provider = await configureProviderModel('deepseek', 'deepseek/team/chat-v2', 'test-private-key');
    expect(provider.models.map((model) => model.id)).toEqual(['deepseek/team/chat-v2']);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.deepseek.com/models');
    expect(await resolveProviderModel('deepseek/team/chat-v2')).toMatchObject({
      providerId: 'deepseek', modelId: 'team/chat-v2', url: 'https://api.deepseek.com', apiKey: 'test-private-key', api: 'chat',
    });
    expect(JSON.stringify(await getModelProviders())).not.toContain('test-private-key');
    for (const file of await readdir(directory)) {
      expect((await readFile(join(directory, file))).includes(Buffer.from('test-private-key'))).toBe(false);
    }
  });

  it('does not overwrite working credentials when a replacement key fails', async () => {
    await configureFixture('deepseek', 'working-model', 'working-key');
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: 'rejected-key' } }, { status: 401 }));
    await expect(refreshProviderModels('deepseek', 'rejected-key')).rejects.toThrow(/Key/);
    expect(await resolveProviderModel('deepseek/working-model')).toMatchObject({ apiKey: 'working-key' });
  });

  it('does not mistake missing vision metadata for unsupported or silently switch providers', async () => {
    const provider = await configureFixture('openai', 'chat-model', 'test-key');
    const entry = provider.models[0];
    expect(entry?.visionSupport).toBe('unknown');
    const input = { manual: true, modelId: entry?.id, entry, hasImages: true, autoModel: 'auto/default', visionModel: 'other/vision' };
    expect(selectChatModel(input)).toBe('openai/chat-model');
    if (!entry) throw new Error('Missing fixture');
    expect(() => selectChatModel({ ...input, entry: { ...entry, visionSupport: 'unsupported' } })).toThrow(/不支持图片/);
    expect(selectChatModel({ ...input, manual: false })).toBe('other/vision');
  });

  it('rejects invented models and reports service-ID errors before selection', async () => {
    await configureFixture('tencent-tokenhub', 'service-123', 'test-key');
    await expect(validateProviderModel('tencent-tokenhub/hy4-pro')).rejects.toThrow(/模型列表/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: 'The service ID does not exist, or the model does not match the service.' } }, { status: 400 }));
    await expect(validateProviderModel('tencent-tokenhub/service-123')).rejects.toThrow(/服务/);
    const body: unknown = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body));
    expect(body).toMatchObject({ model: 'service-123', tools: [expect.objectContaining({ type: 'function' })] });
  });

  it('does not replace the catalog when discovery returns malformed data', async () => {
    await configureFixture('deepseek', 'working-model', 'working-key');
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: 42 }] }));
    await expect(refreshProviderModels('deepseek', 'replacement-key')).rejects.toThrow();
    expect(await resolveProviderModel('deepseek/working-model')).toMatchObject({ apiKey: 'working-key' });
  });

  it('does not persist a preview or a key with no chat permission', async () => {
    await configureFixture('deepseek', 'working-model', 'working-key');
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: 'replacement-model' }] }));
    await refreshProviderModels('deepseek', 'replacement-key');
    expect(await resolveProviderModel('deepseek/working-model')).toMatchObject({ apiKey: 'working-key' });
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: 'replacement-model' }] }));
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: 'private-replacement-key' } }, { status: 403 }));
    await expect(configureProviderModel('deepseek', 'deepseek/replacement-model', 'replacement-key')).rejects.toThrow(/权限/);
    expect(await resolveProviderModel('deepseek/working-model')).toMatchObject({ apiKey: 'working-key' });
  });

  it('never sends a key to an arbitrary endpoint or provider', async () => {
    await expect(refreshProviderModels('https://attacker.example', 'private-key')).rejects.toThrow(/预设供应商/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires authentication even when the main server token is not configured', async () => {
    vi.stubEnv('BOT_API_TOKEN', '');
    const disabled = await modelsRoute.request('/models/providers/deepseek', { method: 'POST', body: JSON.stringify({ apiKey: 'private-key' }) });
    expect(disabled.status).toBe(503);
    vi.stubEnv('BOT_API_TOKEN', 'test-auth');
    const unauthorized = await modelsRoute.request('/models/providers');
    expect(unauthorized.status).toBe(401);
    const authorized = await modelsRoute.request('/models/providers', { headers: { Authorization: 'Bearer test-auth' } });
    expect(authorized.status).toBe(200);
    expect(authorized.headers.get('cache-control')).toBe('no-store');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps credentials isolated across providers with identical model names', async () => {
    await configureFixture('deepseek', 'shared-model', 'deepseek-test-key');
    await configureFixture('tencent-tokenhub', 'shared-model', 'tencent-test-key');
    expect(await resolveProviderModel('deepseek/shared-model')).toMatchObject({ apiKey: 'deepseek-test-key', url: 'https://api.deepseek.com', modelId: 'shared-model' });
    expect(await resolveProviderModel('tencent-tokenhub/shared-model')).toMatchObject({ apiKey: 'tencent-test-key', url: 'https://tokenhub.tencentmaas.com/v1', modelId: 'shared-model' });
  });

  it('does not persist a failed manual selection', async () => {
    await libsqlClient.executeMultiple(`
      CREATE TABLE IF NOT EXISTS user_settings(user_id TEXT PRIMARY KEY, proactivity TEXT NOT NULL DEFAULT 'balanced', quiet_hours_json TEXT NOT NULL, connectors_json TEXT, shadow_mode INTEGER NOT NULL DEFAULT 0, daily_budget_cny REAL, model_preference_json TEXT, updated_at TEXT NOT NULL);
    `);
    const previous = await saveModelPreference({ mode: 'auto', modelId: null, thinkingLevel: 'medium' });
    await configureFixture('deepseek', 'working-model', 'working-key');
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 400 }));
    await expect(saveModelPreference({ mode: 'manual', modelId: 'deepseek/working-model' })).rejects.toThrow();
    const stored = await libsqlClient.execute("SELECT model_preference_json FROM user_settings WHERE user_id = 'owner'");
    expect(JSON.parse(String(stored.rows[0]?.model_preference_json))).toEqual(previous);
  });

  it('uses the selected provider endpoint, exact model ID and key in a real Mastra stream', async () => {
    await configureFixture('deepseek', 'team/chat-v2', 'stream-test-key');
    fetchMock.mockResolvedValueOnce(new Response([
      'data: {"id":"qa","object":"chat.completion.chunk","created":1,"model":"team/chat-v2","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"},"finish_reason":null}]}',
      'data: {"id":"qa","object":"chat.completion.chunk","created":1,"model":"team/chat-v2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: [DONE]',
    ].join('\n\n') + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
    const agent = new Agent({ id: 'provider-regression', name: 'Provider regression', instructions: 'Reply briefly.', model: 'deepseek/default-unused' });
    const stream = await agent.stream('Hello', { model: await resolveProviderModel('deepseek/team/chat-v2') });
    expect(await stream.text).toBe('Hello');
    const request = fetchMock.mock.calls.find(([input, options]) => String(input).includes('/chat/completions') && String(options?.body).includes('"stream":true'));
    expect(request?.[0]).toBe('https://api.deepseek.com/chat/completions');
    expect(new Headers(request?.[1]?.headers).get('authorization')).toBe('Bearer stream-test-key');
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({ model: 'team/chat-v2', stream: true });
  });
});
