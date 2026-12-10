import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  block: '',
  snapshot: { timezone: 'America/Los_Angeles' },
  generate: vi.fn(),
  brainGenerate: vi.fn(),
  refineGenerate: vi.fn(),
  deliver: vi.fn(async () => ({ delivered: 1, pushed: false })),
  feed: vi.fn(async () => undefined),
  idea: vi.fn(async () => undefined),
  history: [] as Array<Record<string, unknown>>,
  preferences: '',
}));
vi.mock('../../src/mastra/config.js', () => ({ fastModel: 'mock', defaultModel: 'refiner' }));
vi.mock('../../src/mastra/agents/proactive-brain.js', async () => ({ proactiveBrainDecisionSchema: (await import('zod')).z.any() }));
vi.mock('../../src/services/tokenBudget.js', () => ({ isProactiveBudgetPaused: async () => false, recordProactiveUsage: async () => ({ costCny: 0 }) }));
vi.mock('../../src/services/rollbackEngine.js', () => ({ recordAction: async () => ({ id: 'audit' }) }));
vi.mock('../../src/ws/deviceHub.js', () => ({ deliverToUser: state.deliver }));
vi.mock('../../src/services/serverPush.js', () => ({ pushToClients: vi.fn() }));
vi.mock('../../src/mastra/index.js', () => ({ mastra: { getAgent: (id: string) => id === 'memoryExtractorAgent'
  ? { generate: state.generate }
  : id === 'proactiveBrainAgent' ? { generate: state.brainGenerate }
  : id === 'proactiveRefinerAgent' ? { generate: state.refineGenerate }
  : { getMemory: async () => ({ getWorkingMemory: async () => state.block,
      updateWorkingMemory: async ({ workingMemory }: { workingMemory: string }) => { state.block = workingMemory; } }) },
} }));
vi.mock('../../src/services/factRecall.js', () => ({ indexFact: vi.fn(), unindexFact: vi.fn(), recallFactIds: async () => null }));
vi.mock('../../src/storage/places.js', () => ({ removePlaceLinkedToFact: vi.fn(async () => undefined), syncMemoryFactToPlace: vi.fn(async () => undefined) }));
vi.mock('../../src/services/liveContext.js', () => ({ getLiveSnapshot: () => state.snapshot }));
vi.mock('../../src/storage/spaces.js', () => ({ listIdeas: async () => [], upsertFeed: state.feed, upsertIdea: state.idea }));
vi.mock('../../src/services/goalContext.js', () => ({ activeGoals: async () => [], activeGoalsSummary: async () => '' }));
vi.mock('../../src/services/proactiveSettings.js', () => ({ readProactivity: async () => ({ level: 'balanced', quietHours: { enabled: false }, shadowMode: false }) }));
vi.mock('../../src/services/proactiveState.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/services/proactiveState.js')>(),
  listBrainRuns: async () => state.history, readDailyBudget: async () => ({ interruptions: 0, limit: 5 }),
  summarizeProactivePreferences: async () => state.preferences,
  getLastBrainRunFingerprint: async () => null, isTopicInCooldown: async () => false,
  claimInterruptionSlot: async () => true, claimProactiveDraftApprovalSlot: async () => true,
  recordTopicCooldown: async () => undefined, recordCooldown: async () => undefined,
  recordBrainRun: async (input: unknown) => ({ id: 'test-run', ...(input as object), createdAt: new Date().toISOString() }),
}));

import memory from '../../src/routes/memory.js';
import { libsqlClient } from '../../src/db/index.js';
import { addEpisode, getFact, listFacts, readMemoryFile, resetMemory, startMemorySourceTask, updateFact, upsertFact, writeMemoryFile } from '../../src/storage/memory.js';
import { applyExtraction, rebuildMemoryMirrors, retrieveMemory } from '../../src/services/memoryRetriever.js';
import { extractMemory } from '../../src/services/memoryExtractor.js';
import { buildAtomicWorldState, computeWorldFingerprint, formatWorldStatePrompt } from '../../src/services/atomicContextBuilder.js';
import type { MemoryFact } from '../../src/types/memory.js';
import { runProactiveBrain } from '../../src/services/proactiveBrainRunner.js';
import { deferNotice, dueNotices } from '../../src/services/proactiveState.js';
import { drainDeferredNotices } from '../../src/services/proactiveDelivery.js';
import { importantDatesFingerprint } from '../../src/services/importantDates.js';
import { buildProfileSummary, PROFILE_FIELDS } from '../../src/services/userProfile.js';
import { exerciseHabitObservation } from '../../src/services/exerciseHabit.js';
import { learnProfileFromActivity } from '../../src/services/contextProfileLearning.js';

const importantDate = { title: '妈妈生日', person: '妈妈', date: '12-12', calendar: 'gregorian', repeat: 'yearly', timeZone: 'Asia/Shanghai', remind: true } as const;
const content = (patch: Record<string, unknown> = {}) => JSON.stringify({ ...importantDate, ...patch });
const payload = (patch: Record<string, unknown> = {}) => ({ factKey: 'birthday_mother', category: 'important_date', content: content(), ...patch });
const request = (path: string, method = 'GET', body?: unknown) => memory.request(path, {
  method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
});
async function create(patch: Record<string, unknown> = {}): Promise<MemoryFact> {
  const response = await request('/facts', 'POST', payload(patch));
  expect(response.status).toBe(201);
  return (await response.json()).items.find((fact: MemoryFact) => fact.factKey === (patch.factKey ?? 'birthday_mother'));
}
function extraction(facts: unknown[], forget: unknown[] = []) { return { facts, forget, episode: null }; }
function candidate(patch: Record<string, unknown> = {}) {
  return { ...payload(), confidence: 0.8, visibility: 'shareable', ...patch };
}

beforeAll(async () => {
  await libsqlClient.executeMultiple(`
    CREATE TABLE memory_facts (id TEXT PRIMARY KEY, category TEXT NOT NULL, fact_key TEXT NOT NULL, content TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 0.8, visibility TEXT NOT NULL DEFAULT 'private', source_ref TEXT, status TEXT NOT NULL DEFAULT 'active', superseded_by TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE memory_episodes (id TEXT PRIMARY KEY, summary TEXT NOT NULL, category TEXT NOT NULL, source_thread_id TEXT, importance INTEGER NOT NULL DEFAULT 2, occurred_at TEXT NOT NULL, expires_at TEXT);
    CREATE TABLE memory_files (name TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE context_events (event_id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL, occurred_at TEXT NOT NULL);
    CREATE TABLE proactive_deferred (id TEXT PRIMARY KEY, event_type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, reason TEXT NOT NULL, dedup_topic TEXT, deliver_after TEXT NOT NULL, expires_at TEXT, created_at TEXT NOT NULL);
  `);
});
beforeEach(async () => {
  await rebuildMemoryMirrors();
  await resetMemory();
  await libsqlClient.executeMultiple('DELETE FROM context_events; DELETE FROM proactive_deferred;');
  await rebuildMemoryMirrors();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
  state.block = '';
  state.snapshot = { timezone: 'America/Los_Angeles' };
  state.history = [];
  state.preferences = '';
  state.generate.mockReset().mockResolvedValue({ object: extraction([]) });
  state.brainGenerate.mockReset().mockResolvedValue({ object: { action: 'notify_user', urgency: 'medium', confidence: 0.95, dedupTopic: 'birthday_mother', cooldownHours: 6, reasoning: '用户允许关心的近期日期', title: '妈妈生日', message: '12月12日是妈妈生日，可以提前聊聊心意。' } });
  state.refineGenerate.mockReset().mockResolvedValue({ object: { title: '妈妈生日', message: '12月12日是妈妈生日，可以提前聊聊心意。' } });
  state.deliver.mockClear();
  state.feed.mockClear();
  state.idea.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('important date memory HTTP and persistence', () => {
  it('rejects malformed field types, enums, dates, zones and unknown mutation fields', async () => {
    for (const body of [null, [], {}, payload({ content: 12 }), payload({ factKey: ' ' }), payload({ category: 'other' }), payload({ visibility: 'public' }), payload({ confidence: 1 }), payload({ sourceRef: 42 }), payload({ content: content({ date: '02-30' }) }), payload({ content: content({ repeat: 'once' }) }), payload({ content: content({ timeZone: 'Mars/Example' }) }), payload({ content: content({ remind: 'false' }) }), payload({ content: content({ injected: true }) })]) {
      expect((await request('/facts', 'POST', body)).status).toBe(400);
    }
    expect(await listFacts()).toEqual([]);
    const fact = await create();
    for (const patch of [{}, null, [], { content: ' ' }, { content: null }, { category: 'other' }, { status: 'active' }, { content: content({ date: '2027-02-29' }) }, { content: 'password = secret123' }]) {
      expect((await request(`/facts/${fact.id}`, 'PATCH', patch)).status).toBe(400);
    }
    expect((await getFact(fact.id))?.content).toBe(content());
  });

  it('preserves source, defaults private and returns readable structured fields in API and Markdown', async () => {
    const fact = await create({ sourceRef: 'calendar:confirmed:event-12' });
    expect(fact).toMatchObject({ category: 'important_date', visibility: 'private', sourceRef: 'calendar:confirmed:event-12', confidence: 1,
      label: '妈妈生日', importantDate, needsConfirmation: false });
    expect((fact as MemoryFact & { displayContent: string }).displayContent).toContain('公历');
    const markdown = await readMemoryFile('MEMORY.md');
    expect(markdown).toContain('生日与重要日期');
    expect(markdown).toContain('妈妈生日');
    expect(markdown).toContain('Asia/Shanghai');
    expect(markdown).not.toContain('"calendar"');
    expect((await request('/facts?category=important_date')).status).toBe(200);
    expect((await request('/facts?category=invented')).status).toBe(400);
  });

  it('compatibly reads legacy date prose as pending and keeps birthday cake under preferences', async () => {
    const legacy = await upsertFact({ factKey: 'mother_birthday', category: 'preference', content: '妈妈生日是农历八月初五', sourceRef: 'old-chat' });
    await upsertFact({ factKey: 'birthday_cake_preference', category: 'preference', content: '喜欢生日蛋糕' });
    const response = await request('/facts?category=important_date');
    expect((await response.json()).items).toEqual([expect.objectContaining({ id: legacy.fact.id, category: 'important_date', content: '妈妈生日是农历八月初五', sourceRef: 'old-chat', importantDate: null, needsConfirmation: true, displayContent: expect.stringContaining('待确认') })]);
    const all = await (await request('/facts')).json();
    expect(all.items.find((fact: MemoryFact) => fact.factKey === 'birthday_cake_preference').category).toBe('preference');
    await rebuildMemoryMirrors();
    expect(await readMemoryFile('SOUL.md')).not.toContain('农历八月初五');
  });

  it('makes repeated confirmed imports idempotent and rejects edits/deletions being silently overwritten', async () => {
    const fact = await create({ sourceRef: 'calendar:event-1' });
    expect((await create()).id).toBe(fact.id);
    const edited = await request(`/facts/${fact.id}`, 'PATCH', { content: content({ date: '12-13' }) });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ id: fact.id, sourceRef: 'calendar:event-1', importantDate: { date: '12-13' } });
    expect((await request('/facts', 'POST', payload())).status).toBe(409);
    expect((await getFact(fact.id))?.content).toBe(content({ date: '12-13' }));
    expect((await request(`/facts/${fact.id}`, 'DELETE')).status).toBe(204);
    expect((await request('/facts', 'POST', payload())).status).toBe(409);
    expect((await request(`/facts/${fact.id}`, 'PATCH', { content: content() })).status).toBe(404);
    expect((await request(`/facts/${fact.id}`, 'DELETE')).status).toBe(404);
    expect((await getFact(fact.id))?.status).toBe('deleted');
    expect(await readMemoryFile('MEMORY.md')).not.toContain('妈妈生日');
  });

  it('upgrades a legacy slot only through an explicit valid patch and retains its original provenance', async () => {
    const { fact } = await upsertFact({ category: 'preference', factKey: 'mother_birthday', content: '日期不清楚', sourceRef: 'chat:old' });
    const response = await request(`/facts/${fact.id}`, 'PATCH', { content: content({ remind: false }), visibility: 'shareable' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ category: 'important_date', sourceRef: 'chat:old', visibility: 'shareable', importantDate: { remind: false } });
  });
});

describe('chat extraction uses evidence, current timezone and safe mutation ordering', () => {
  it('reclassifies model preferences, forces date privacy and uses the live snapshot timezone', async () => {
    state.generate.mockResolvedValue({ object: extraction([candidate({ category: 'preference' })]) });
    expect(await extractMemory({ userText: '妈妈生日是公历12月12日，请记住', threadId: 'chat:main' })).toEqual({ written: 1, forgotten: 0 });
    expect(state.generate.mock.calls[0]?.[0]).toContain('America/Los_Angeles');
    expect((await listFacts())[0]).toMatchObject({ category: 'important_date', visibility: 'private', sourceRef: 'chat:main' });
    expect(JSON.parse((await listFacts())[0]!.content)).toMatchObject({ timeZone: 'America/Los_Angeles', date: '12-12', calendar: 'gregorian' });
  });

  it('does not infer a birthday from age or the assistant reply and does not misclassify cake', async () => {
    state.generate.mockResolvedValue({ object: extraction([candidate(), candidate({ factKey: 'birthday_cake_preference', category: 'preference', content: '喜欢生日蛋糕' })]) });
    await extractMemory({ userText: '妈妈今年55岁，我喜欢生日蛋糕', assistantText: '妈妈的生日可能是12月12日' });
    expect((await listFacts()).map((fact) => fact.factKey)).toEqual(['birthday_cake_preference']);
  });

  it('retains lunar text, keeps unspecified calendars pending and skips malformed structured dates', async () => {
    state.generate.mockResolvedValue({ object: extraction([candidate()]) });
    await extractMemory({ userText: '妈妈生日是农历八月初五，帮我记住' });
    expect(JSON.parse((await listFacts())[0]!.content)).toMatchObject({ calendar: 'lunar', date: '妈妈生日是农历八月初五，帮我记住' });
    await resetMemory();
    await extractMemory({ userText: '妈妈生日是12月12日，帮我记住' });
    expect(JSON.parse((await listFacts())[0]!.content).calendar).toBe('unknown');
    await resetMemory();
    state.generate.mockResolvedValue({ object: extraction([candidate({ content: content({ date: '02-30' }) }), candidate({ factKey: 'coffee_pref', category: 'preference', content: '少糖拿铁' })]) });
    await extractMemory({ userText: '妈妈生日说不清，我喜欢少糖拿铁' });
    expect((await listFacts()).map((fact) => fact.factKey)).toEqual(['coffee_pref']);
  });

  it('never stores an age-derived date even under an unknown calendar, or assigns another person to self', async () => {
    state.generate.mockResolvedValue({ object: extraction([candidate({ content: content({ date: '1991-12-12', calendar: 'unknown' }) })]) });
    await extractMemory({ userText: '妈妈今年35岁，但她的生日日期还不知道' });
    expect(JSON.parse((await listFacts())[0]!.content)).toMatchObject({ calendar: 'unknown', date: '妈妈今年35岁，但她的生日日期还不知道' });
    expect((await listFacts())[0]!.content).not.toContain('1991');
    await resetMemory();
    state.generate.mockResolvedValue({ object: extraction([candidate({ factKey: 'birthday_self', content: content({ title: '我的生日', person: '我' }) })]) });
    await extractMemory({ userText: '妈妈生日是公历12月12日' });
    expect(await listFacts()).toEqual([]);
  });

  it('does not merge a different family member into an existing birthday key', async () => {
    await upsertFact({ category: 'important_date', factKey: 'birthday_mother', content: content(), confidence: 0.8 });
    state.generate.mockResolvedValue({ object: extraction([candidate({ content: content({ title: '爸爸生日', person: '爸爸', date: '12-13' }) })]) });
    await extractMemory({ userText: '爸爸生日是公历12月13日，帮我记住' });
    expect(JSON.parse((await listFacts())[0]!.content)).toMatchObject({ person: '妈妈', date: '12-12' });
  });

  it('protects confirmed dates even against confidence-1 extraction while allowing an explicit reminder opt-out', async () => {
    const fact = await create();
    state.generate.mockResolvedValue({ object: extraction([candidate({ confidence: 1, content: content({ date: '12-13' }) })]) });
    expect((await extractMemory({ userText: '妈妈生日是公历12月13日，请记住' }))?.written).toBe(0);
    expect((await getFact(fact.id))?.content).toBe(content());
    state.generate.mockResolvedValue({ object: extraction([candidate({ confidence: 1 })]) });
    await extractMemory({ userText: '以后不要主动提醒妈妈生日' });
    expect(JSON.parse((await listFacts())[0]!.content).remind).toBe(false);
  });

  it.each(['edit', 'delete', 'reset'] as const)('cannot restore stale model output after a concurrent %s', async (mutation) => {
    const fact = await create();
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    state.generate.mockImplementationOnce(async () => { entered(); await held; return { object: extraction([candidate({ confidence: 1 })]) }; });
    const pending = extractMemory({ userText: '妈妈生日是公历12月12日，请记住' });
    await started;
    if (mutation === 'edit') await request(`/facts/${fact.id}`, 'PATCH', { content: content({ date: '12-14' }) });
    else if (mutation === 'delete') await request(`/facts/${fact.id}`, 'DELETE');
    else await request('/reset', 'POST');
    release();
    expect((await pending)?.written).toBe(0);
    const current = await listFacts();
    if (mutation === 'edit') expect(JSON.parse(current[0]!.content).date).toBe('12-14');
    else expect(current).toEqual([]);
  });

  it('requires an explicit forget request before applying model-produced deletions', async () => {
    const fact = await create();
    state.generate.mockResolvedValue({ object: extraction([], [{ factKey: 'birthday_mother' }]) });
    expect((await extractMemory({ userText: '想聊一聊妈妈生日的安排' }))?.forgotten).toBe(0);
    expect((await getFact(fact.id))?.status).toBe('active');
    expect((await extractMemory({ userText: '请忘掉妈妈生日的记忆' }))?.forgotten).toBe(1);
    expect((await getFact(fact.id))?.status).toBe('deleted');
  });

  it('gives forget precedence over facts in the same batch and accepts genuinely new evidence after forgetting', async () => {
    const fact = await create();
    const outcome = await applyExtraction({ facts: [candidate()], forget: [{ factKey: 'birthday_mother' }], sourceTask: startMemorySourceTask() });
    expect(outcome).toMatchObject({ written: 0, forgotten: 1 });
    expect((await getFact(fact.id))?.status).toBe('deleted');
    state.generate.mockResolvedValue({ object: extraction([candidate()]) });
    await extractMemory({ userText: '重新记住妈妈生日是公历12月12日' });
    expect(await listFacts()).toHaveLength(1);
  });
});

describe('atomic proactive date facts and stale recall exclusion', () => {
  it('includes upcoming occurrence and daysUntil as facts, allowing the model to choose content', async () => {
    await create({ sourceRef: 'chat:birthdays' });
    const world = await buildAtomicWorldState({ kind: 'patrol', label: 'date-check' });
    expect(world.importantDates).toEqual([expect.objectContaining({ title: '妈妈生日', occurrence: '2026-12-12', daysUntil: 2, sourceRef: 'chat:birthdays', visibility: 'private' })]);
    expect(formatWorldStatePrompt(world)).toContain('<upcoming_important_dates>');
    expect(formatWorldStatePrompt(world)).toContain('不按固定天数机械提醒');
    const fingerprint = world.fingerprint;
    vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
    const nextDay = await buildAtomicWorldState({ kind: 'patrol', label: 'date-check' });
    expect(nextDay.importantDates[0]?.daysUntil).toBe(1);
    expect(nextDay.fingerprint).not.toBe(fingerprint);
    const basis = { snapshot: null, goalSummaryHash: '', ideaCount: 0 };
    expect(computeWorldFingerprint({ ...basis, importantDates: world.importantDates })).not.toBe(computeWorldFingerprint({ ...basis, importantDates: [{ ...world.importantDates[0]!, occurrence: '2027-12-12' }] }));
  });

  it.each(['disable', 'delete'] as const)('removes current and old mirrored dates from proactive prompts after %s', async (operation) => {
    const fact = await create();
    const before = await buildAtomicWorldState({ kind: 'patrol', label: 'same' });
    await addEpisode({ summary: '妈妈生日是12月12日，要准备礼物', category: 'event', importance: 4 });
    if (operation === 'disable') await request(`/facts/${fact.id}`, 'PATCH', { content: content({ remind: false }) });
    else await request(`/facts/${fact.id}`, 'DELETE');
    // Simulate old user mirrors, WorkingMemory and prior brain history surviving a refresh.
    await writeMemoryFile('SOUL.md', '- 妈妈生日12月12日\n- 喜欢简洁沟通');
    state.block = '- **生日**: 妈妈生日12月12日\n- **职业**: 工程师';
    state.history = [{ createdAt: '2026-12-09', action: 'notify_user', outcome: 'delivered', dedupTopic: 'birthday_mother', title: '妈妈生日', reasoning: '妈妈生日临近' }];
    state.preferences = '- 妈妈生日12月12日\n- 不喜欢频繁通知';
    const world = await buildAtomicWorldState({ kind: 'patrol', label: 'same' });
    expect(world.importantDates).toEqual([]);
    expect(world.fingerprint).not.toBe(before.fingerprint);
    expect(formatWorldStatePrompt(world)).not.toContain('12月12日');
    expect(formatWorldStatePrompt(world)).not.toContain('妈妈生日');
    const recall = await retrieveMemory({ query: '妈妈生日', purpose: 'proactive' });
    expect(recall.recalledFacts).toEqual([]);
    expect(recall.recentEpisodes).toEqual([]);
    expect(recall.text).toContain('工程师');
    expect(recall.text).toContain('喜欢简洁沟通');
  });

  it('excludes lunar, unknown, uncertain and past one-off dates without inventing solar occurrences', async () => {
    for (const [index, patch] of [{ calendar: 'lunar' }, { calendar: 'unknown' }, { date: '2026-12-09', repeat: 'once' }].entries()) {
      await create({ factKey: `date_${index}`, content: content(patch) });
    }
    await upsertFact({ category: 'important_date', factKey: 'uncertain', content: content(), confidence: 0.6 });
    expect((await buildAtomicWorldState({ kind: 'manual_probe' })).importantDates).toEqual([]);
  });
});

describe('date consent is revalidated after asynchronous proactive reasoning and deferral', () => {
  it('delivers model-chosen content when date evidence remains current', async () => {
    await create();
    const result = await runProactiveBrain({ kind: 'manual_probe' });
    expect(result.outcome).toMatch(/^notified/);
    expect(state.deliver).toHaveBeenCalledOnce();
  });

  it.each([
    ['brain', 'disable'], ['brain', 'delete'], ['refiner', 'disable'], ['refiner', 'delete'],
  ] as const)('drops %s output when the date is concurrently changed by %s', async (stage, operation) => {
    const fact = await create();
    const generator = stage === 'brain' ? state.brainGenerate : state.refineGenerate;
    const response = await generator();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    generator.mockImplementationOnce(async () => { entered(); await gate; return response; });
    const pending = runProactiveBrain({ kind: 'manual_probe' });
    await started;
    if (operation === 'disable') await request(`/facts/${fact.id}`, 'PATCH', { content: content({ remind: false }) });
    else await request(`/facts/${fact.id}`, 'DELETE');
    release();
    expect(await pending).toMatchObject({ skipped: true, reason: 'important_dates_changed', outcome: 'skipped_stale_memory' });
    expect(state.deliver).not.toHaveBeenCalled();
    expect(state.feed).not.toHaveBeenCalled();
    expect(state.idea).not.toHaveBeenCalled();
  });

  it.each(['disable', 'delete'] as const)('discards a persisted deferred date notice after %s', async (operation) => {
    const fact = await create();
    const world = await buildAtomicWorldState({ kind: 'manual_probe' });
    await deferNotice({ eventType: 'brain.patrol', title: '妈妈生日', body: '12月12日', reason: 'meeting', deliverAfter: new Date(), importantDateFingerprint: importantDatesFingerprint(world.importantDates) });
    expect((await dueNotices())[0]).toMatchObject({ reason: 'meeting', importantDateFingerprint: importantDatesFingerprint(world.importantDates) });
    if (operation === 'disable') await request(`/facts/${fact.id}`, 'PATCH', { content: content({ remind: false }) });
    else await request(`/facts/${fact.id}`, 'DELETE');
    expect(await drainDeferredNotices()).toEqual({ delivered: 0, requeued: 0 });
    expect(await dueNotices()).toEqual([]);
    expect(state.deliver).not.toHaveBeenCalled();
  });

  it('conservatively drops legacy unbound date reminders and still delivers unrelated notices', async () => {
    await deferNotice({ eventType: 'brain.patrol', title: '妈妈生日', body: '生日快到了', reason: 'meeting', deliverAfter: new Date() });
    await deferNotice({ eventType: 'rain', title: '带把伞', body: '一小时后有雨', reason: 'meeting', deliverAfter: new Date() });
    expect(await drainDeferredNotices()).toEqual({ delivered: 1, requeued: 0 });
    expect(state.deliver).toHaveBeenCalledOnce();
    expect(await dueNotices()).toEqual([]);
  });
});

describe('optional progressive profile fields and honest provenance', () => {
  it('exposes all optional groups without reducing base completeness or prompting to fill them', async () => {
    const summary = await buildProfileSummary('我想聊一下家庭和兴趣');
    const optional = PROFILE_FIELDS.filter((field) => field.optional);
    expect(optional).toHaveLength(21);
    expect(summary.askable.every((field) => !field.optional)).toBe(true);
    expect(summary.completeness).toBe(0);
    expect(new Set(optional.map((field) => field.group))).toEqual(new Set(['relationships', 'routine', 'wellbeing', 'work', 'interests', 'communication']));
    expect((await (await request('/profile')).json()).fields).toContainEqual(expect.objectContaining({ key: 'family_relationships', group: 'relationships', category: 'relationship', optional: true }));
  });

  it('learns optional self-reports privately with a source, while leaving all other fields unknown', async () => {
    state.generate.mockResolvedValue({ object: extraction([candidate({ factKey: 'family_relationships', category: 'relationship', content: '和妈妈住在一起，妈妈喜欢园艺' })]) });
    await extractMemory({ userText: '我和妈妈住在一起，她喜欢园艺，帮我记住', threadId: 'chat:family' });
    const summary = await (await request('/profile')).json();
    expect(summary.filled).toEqual([expect.objectContaining({ key: 'family_relationships', content: '和妈妈住在一起，妈妈喜欢园艺', sourceRef: 'chat:family', confidence: 0.8, visibility: 'private' })]);
    expect(summary.completeness).toBe(0);
    expect(summary.missing.some((field: { key: string }) => field.key === 'health_constraints')).toBe(true);
    expect((await listFacts())[0]).toMatchObject({ sourceRef: 'chat:family', visibility: 'private' });
  });

  it('keeps console edits private, validates values, protects them from inference and supports forgetting', async () => {
    expect((await request('/profile/personal_boundaries', 'PATCH', { value: '晚上不讨论工作' })).status).toBe(200);
    expect((await listFacts())[0]).toMatchObject({ factKey: 'personal_boundaries', sourceRef: 'user:memory-console', visibility: 'private', confidence: 1 });
    for (const body of [null, { value: null }, { value: 42 }, { value: ' ' }, { value: '正常', visibility: 'shareable' }]) {
      expect((await request('/profile/personal_boundaries', 'PATCH', body)).status).toBe(400);
    }
    state.generate.mockResolvedValue({ object: extraction([candidate({ factKey: 'personal_boundaries', category: 'preference', content: '晚上可以讨论工作', confidence: 1 })]) });
    await extractMemory({ userText: '我晚上也可以讨论工作' });
    expect((await buildProfileSummary()).filled[0]?.content).toBe('晚上不讨论工作');
    expect((await request('/profile/personal_boundaries', 'DELETE')).status).toBe(204);
    expect((await buildProfileSummary()).filled).toEqual([]);
  });

  it('persists behavior evidence as inference with actual activity ids, never as user confirmation', async () => {
    const evidence = [7, 8, 9].map((day) => ({ eventId: `run-${day}`, occurredAt: `2026-12-0${day}T08:00:00Z`, payload: { activity: '跑步', durationMinutes: 20, steps: 2500 } }));
    expect(exerciseHabitObservation(evidence, new Date(), 'America/Los_Angeles')).toMatchObject({ confidence: 0.7, sourceRef: 'activity.ended:run-7,run-8,run-9' });
    for (const event of evidence) await libsqlClient.execute({ sql: 'INSERT INTO context_events (event_id,kind,payload_json,occurred_at) VALUES (?,?,?,?)', args: [event.eventId, 'activity.ended', JSON.stringify(event.payload), event.occurredAt] });
    await learnProfileFromActivity();
    expect((await buildProfileSummary()).filled).toEqual([expect.objectContaining({ key: 'exercise_habit', confidence: 0.7, sourceRef: expect.stringContaining('activity.ended:run-'), visibility: 'private' })]);
    expect((await listFacts())[0]!.content).toContain('设备活动记录，置信度 0.7');
  });
});
