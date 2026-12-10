import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  block: '', facts: [] as Array<Record<string, unknown>>, events: [] as Array<Record<string, unknown>>,
  extraction: { facts: [] as Array<Record<string, unknown>>, forget: [] as Array<Record<string, unknown>>, episode: null },
  beforeMemoryRead: undefined as undefined | (() => Promise<void>),
  writtenBlocks: [] as string[],
  applyExtraction: vi.fn(async () => ({ written: 1, forgotten: 0, episode: false })),
}));
vi.mock('../../src/storage/memory.js', () => ({
  startMemorySourceTask: () => ({ startedAt: Date.now(), revision: 0 }),
  listFacts: vi.fn(async (input?: { status?: string }) => state.facts.filter((fact) => (fact.status ?? 'active') === (input?.status ?? 'active'))),
  upsertFact: vi.fn(async (input: Record<string, unknown>) => {
    const existing = state.facts.find((fact) => fact.factKey === input.factKey && (fact.status ?? 'active') === 'active');
    if (existing && existing.content === input.content) return { fact: { ...input, id: 'minted-but-not-persisted' } };
    state.facts = state.facts.filter((fact) => fact.factKey !== input.factKey || fact.status === 'deleted');
    const fact = { ...input, id: `test-${input.factKey}`, status: 'active', updatedAt: new Date().toISOString() };
    state.facts.push(fact);
    return { fact };
  }),
  deleteFact: vi.fn(async (id: string) => {
    const fact = state.facts.find((item) => item.id === id);
    if (fact) { fact.status = 'deleted'; fact.updatedAt = new Date().toISOString(); }
  }),
}));
vi.mock('../../src/services/memoryRetriever.js', () => ({ applyExtraction: state.applyExtraction }));
vi.mock('../../src/mastra/config.js', () => ({ fastModel: 'mock-model' }));
vi.mock('../../src/db/index.js', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => state.events }) }) }) }),
} }));
vi.mock('../../src/services/liveContext.js', () => ({ getLiveSnapshot: () => ({ timezone: 'Asia/Shanghai' }) }));
vi.mock('../../src/mastra/index.js', () => ({ mastra: { getAgent: (id: string) => id === 'memoryExtractorAgent'
  ? { generate: async () => ({ object: state.extraction }) }
  : { getMemory: async () => ({
      getWorkingMemory: async () => { await state.beforeMemoryRead?.(); return state.block; },
      updateWorkingMemory: async ({ workingMemory }: { workingMemory: string }) => { state.block = workingMemory; state.writtenBlocks.push(workingMemory); },
    }) },
} }));

import { cleanProfileValue, readProfileValue, writeProfileValue } from '../../src/services/profileMarkdown.js';
import { buildProfileSummary, clearWorkingMemoryBlock, forgetProfileField, startProfileSourceTask, syncWorkingMemoryField } from '../../src/services/userProfile.js';
import { extractMemory } from '../../src/services/memoryExtractor.js';
import { exerciseHabitFromEvents } from '../../src/services/exerciseHabit.js';
import { learnProfileFromActivity } from '../../src/services/contextProfileLearning.js';
import { formatFactContent } from '../../src/services/memoryFiles.js';

beforeEach(() => {
  vi.useRealTimers();
  state.block = '';
  state.facts = [];
  state.events = [];
  state.extraction = { facts: [], forget: [], episode: null };
  state.beforeMemoryRead = undefined;
  state.writtenBlocks = [];
  state.applyExtraction.mockClear();
});

describe('WorkingMemory profile regressions (no database or model)', () => {
  it('never lets an empty Markdown slot consume the next line', async () => {
    state.block = '# 用户画像\n- **称呼**:\n- **性别**:\n- **年龄段**:\n- **作息**: 起床 / 就寝\n- **运动习惯**:';
    expect(readProfileValue(state.block, 'display_name')).toBeNull();
    const summary = await buildProfileSummary();
    expect(summary.filled).toEqual([]);
    expect(summary.completeness).toBe(0);
  });

  it('preserves bare HH:mm values in the facts fallback', async () => {
    state.facts = [
      { factKey: 'wake_time', content: '07:30' },
      { factKey: 'sleep_time', content: '23:15' },
    ];
    expect(cleanProfileValue('07:30', ['起床时间'])).toBe('07:30');
    expect((await buildProfileSummary()).filled).toEqual([
      { key: 'wake_time', label: '起床时间', content: '07:30' },
      { key: 'sleep_time', label: '就寝时间', content: '23:15' },
    ]);
  });

  it('migrates legacy schedules and edits/deletes wake and sleep independently', async () => {
    state.block = '# 用户画像\n- **作息**: 07:30 / 23:15\n- **运动习惯**: 跑步';
    await syncWorkingMemoryField('wake_time', '08:00');
    expect(readProfileValue(state.block, 'wake_time')).toBe('08:00');
    expect(readProfileValue(state.block, 'sleep_time')).toBe('23:15');
    await syncWorkingMemoryField('sleep_time', null);
    expect(readProfileValue(state.block, 'wake_time')).toBe('08:00');
    expect(readProfileValue(state.block, 'sleep_time')).toBeNull();
    expect((await buildProfileSummary()).filled.find((item) => item.key === 'wake_time')?.content).toBe('08:00');
    expect(state.block).not.toContain('**作息**');
    expect(readProfileValue(state.block, 'exercise_habit')).toBe('跑步');
  });

  it('does not assign an ambiguous old single time to both slots', () => {
    const block = '- **作息**: 7点\n- **职业**: 工程师';
    expect(readProfileValue(block, 'wake_time')).toBeNull();
    expect(readProfileValue(block, 'sleep_time')).toBeNull();
    expect(writeProfileValue(block, 'wake_time', '08:00')).toContain('**作息备注**: 7点');
    expect(readProfileValue('- **作息**: 7点起床 / 23点睡觉', 'sleep_time')).toBe('23点');
    expect(readProfileValue('- **作息**: 早上7点起床 / 晚上11点睡觉', 'sleep_time')).toBe('晚上11点');
    expect(readProfileValue('- **作息**: 早上7点起床 / 晚上11点睡觉', 'wake_time')).toBe('早上7点');
  });

  it('serializes concurrent updates instead of dropping other fields', async () => {
    await Promise.all([
      syncWorkingMemoryField('wake_time', '07:30'),
      syncWorkingMemoryField('sleep_time', '23:15'),
      syncWorkingMemoryField('display_name', 'Pluto'),
    ]);
    expect(readProfileValue(state.block, 'wake_time')).toBe('07:30');
    expect(readProfileValue(state.block, 'sleep_time')).toBe('23:15');
    expect(readProfileValue(state.block, 'display_name')).toBe('Pluto');
  });

  it('serializes reset after pending writes so cleared memory stays cleared', async () => {
    await Promise.all([
      syncWorkingMemoryField('wake_time', '07:30'),
      syncWorkingMemoryField('sleep_time', '23:15'),
      clearWorkingMemoryBlock(),
    ]);
    expect(state.block).toBe('');
  });

  it('deletes the persisted id when equal-content upsert returns an unpersisted id', async () => {
    state.facts = [{ id: 'real-empty-row', factKey: 'exercise_habit', content: '', status: 'active' }];
    await forgetProfileField('exercise_habit');
    expect(state.facts).toEqual([expect.objectContaining({ id: 'real-empty-row', status: 'deleted' })]);
    expect((await buildProfileSummary()).filled).toEqual([]);
  });

  it('rechecks deletion inside the write queue before stale learned values can write', async () => {
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const readStarted = new Promise<void>((resolve) => { entered = resolve; });
    state.beforeMemoryRead = async () => { state.beforeMemoryRead = undefined; entered(); await hold; };
    const sourceTask = startProfileSourceTask();
    const blocker = syncWorkingMemoryField('occupation', '工程师');
    await readStarted;
    const forgotten = forgetProfileField('exercise_habit');
    const staleWrite = syncWorkingMemoryField('exercise_habit', '旧运动记录', { sourceTask });
    release();
    await Promise.all([blocker, forgotten, staleWrite]);
    expect(state.writtenBlocks.every((block) => !block.includes('旧运动记录'))).toBe(true);
    expect(readProfileValue(state.block, 'exercise_habit')).toBeNull();
  });

  it('rejects any pre-reset source task while accepting a new task after reset', async () => {
    const oldSource = startProfileSourceTask();
    const cleared = clearWorkingMemoryBlock();
    const staleWrite = syncWorkingMemoryField('display_name', '旧称呼', { sourceTask: oldSource });
    await Promise.all([cleared, staleWrite]);
    expect(state.block).toBe('');
    await syncWorkingMemoryField('display_name', '新称呼', { sourceTask: startProfileSourceTask() });
    expect(readProfileValue(state.block, 'display_name')).toBe('新称呼');
  });

  it('extracts short self-reports into WorkingMemory and keeps other facts on the existing path', async () => {
    state.extraction.facts = [
      { factKey: 'display_name', content: '小王', category: 'identity', confidence: 1, visibility: 'private' },
      { factKey: 'coffee_pref', content: '少糖拿铁', category: 'preference', confidence: 0.8, visibility: 'private' },
    ];
    await extractMemory({ userText: '我叫小王' });
    expect(readProfileValue(state.block, 'display_name')).toBe('小王');
    expect(state.applyExtraction.mock.calls[0]?.[0].facts.map((fact: { factKey: string }) => fact.factKey)).toEqual(['coffee_pref']);
  });

  it('does not overwrite confirmed console values with extracted guesses', async () => {
    state.block = '- **称呼**: Pluto';
    state.facts = [{ factKey: 'display_name', content: 'Pluto', confidence: 1 }];
    state.extraction.facts = [{ factKey: 'display_name', content: '王先生', category: 'identity', confidence: 0.8, visibility: 'private' }];
    await extractMemory({ userText: '我叫王先生，可以帮忙安排日程吗' });
    expect(readProfileValue(state.block, 'display_name')).toBe('Pluto');
  });

  it('humanizes structured place JSON without returning raw technical fields', () => {
    expect(formatFactContent('{"label":"家","address":"上海市徐汇区","lat":31.2,"lng":121.4}', '常去地点 · 家', 'place:home')).toBe('家 · 上海市徐汇区');
  });
});

describe('bounded behavior learning', () => {
  const now = new Date('2026-12-09T12:00:00Z');
  const evidence = [1, 2, 3].map((day) => ({
    eventId: `run-${day}`, occurredAt: `2026-12-0${day}T06:00:00Z`,
    payload: { activity: '跑步', durationMinutes: 20, steps: 2500 },
  }));
  it('requires three real workout days and includes visible source/confidence', () => {
    expect(exerciseHabitFromEvents([evidence[0]!, evidence[0]!, evidence[1]!], now, 'Asia/Shanghai')).toBeNull();
    expect(exerciseHabitFromEvents(evidence, now, 'Asia/Shanghai')).toContain('设备活动记录，置信度 0.7');
    expect(exerciseHabitFromEvents(evidence.map((item) => ({ ...item, payload: { ...item.payload, steps: 3 } })), now)).toBeNull();
  });
  it('keeps user-reported WorkingMemory intact when behavior evidence arrives', async () => {
    state.block = '- **运动习惯**: 每周两次游泳';
    state.events = evidence.map((event, index) => ({ ...event, occurredAt: new Date(Date.now() - (index + 1) * 864e5).toISOString() }));
    await learnProfileFromActivity();
    expect(readProfileValue(state.block, 'exercise_habit')).toBe('每周两次游泳');
  });

  it('ignores evidence before deletion but can learn from three new days', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
    state.block = '- **运动习惯**: 跑步';
    state.events = evidence;
    await forgetProfileField('exercise_habit');
    await learnProfileFromActivity();
    expect(readProfileValue(state.block, 'exercise_habit')).toBeNull();
    expect(state.facts).toEqual([expect.objectContaining({ factKey: 'exercise_habit', content: '', status: 'deleted' })]);
    vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
    state.events = [5, 6, 7].map((day) => ({ ...evidence[0], eventId: `new-${day}`, occurredAt: `2026-12-0${day}T06:00:00Z` }));
    await learnProfileFromActivity();
    expect(readProfileValue(state.block, 'exercise_habit')).toContain('设备活动记录');
  });

  it('can record a new self-report after a user forget', async () => {
    await forgetProfileField('exercise_habit');
    state.extraction.facts = [{ factKey: 'exercise_habit', content: '每周两次游泳', category: 'habit', confidence: 0.8, visibility: 'private' }];
    await extractMemory({ userText: '我现在每周两次去游泳，帮我记下来' });
    expect(readProfileValue(state.block, 'exercise_habit')).toBe('每周两次游泳');
  });

  it('does not let an extraction started before deletion restore the old profile', async () => {
    state.facts = [{ factKey: 'exercise_habit', content: '', status: 'deleted', updatedAt: new Date(Date.now() + 1000).toISOString() }];
    state.extraction.facts = [{ factKey: 'exercise_habit', content: '每天跑步', category: 'habit', confidence: 0.8, visibility: 'private' }];
    await extractMemory({ userText: '我以前每天都去跑步健身' });
    expect(readProfileValue(state.block, 'exercise_habit')).toBeNull();
  });
});
