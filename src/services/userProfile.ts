import { deleteFact, listFacts, startMemorySourceTask, upsertFact, type MemorySourceTask } from '../storage/memory.js';
import type { MemoryFact } from '../types/memory.js';
import { cleanProfileValue, PROFILE_TEMPLATE_LABELS, readProfileValue, writeProfileValue } from './profileMarkdown.js';

/**
 * Profile completeness and conversation prompts.
 *
 * Collecting user facts with a form on day one reads like a registration flow
 * and most people abandon it. Instead the agent asks one natural question at a
 * time, only when the answer would actually change its advice — and this module
 * decides what is still missing and how to ask for it gently.
 *
 * Key design constraint: the model must never see this as a checklist to rattle
 * off. Each entry carries a *conversational* prompt, and the instruction is
 * explicit about asking at most one thing per turn and dropping it if the user
 * does not bite.
 */

/** `fact_key` slots the profile reads. Values live in `memory_facts`. */
export type ProfileField = {
  /** Matches `memory_facts.fact_key`. */
  key: string;
  /** Human label for the settings card. */
  label: string;
  /** Which memory category it is stored under. */
  category: MemoryFact['category'];
  /** Weight in the completeness score: identity matters more than hobbies. */
  weight: number;
  /** How to ask for it in chat — a question, not a form label. */
  ask: string;
  /** Why it matters, so the model can judge relevance to the current turn. */
  why: string;
  /**
   * Only ask when the turn is already about this topic. Height/weight fall here:
   * asking "你多重" out of nowhere is intrusive, but it is natural when the user
   * mentions running or dieting.
   */
  contextual?: boolean;
  group?: string;
  optional?: boolean;
};

const OPTIONAL_PROFILE_FIELDS: Array<Pick<ProfileField, 'key' | 'label' | 'category' | 'group'>> = [
  { key: 'family_relationships', label: '家庭关系', category: 'relationship', group: 'relationships' },
  { key: 'important_contacts', label: '重要联系人', category: 'relationship', group: 'relationships' },
  { key: 'pets', label: '宠物', category: 'relationship', group: 'relationships' },
  { key: 'sleep_rhythm', label: '睡眠节律', category: 'habit', group: 'routine' },
  { key: 'work_schedule', label: '工作节奏', category: 'habit', group: 'routine' },
  { key: 'meal_rhythm', label: '用餐节律', category: 'habit', group: 'routine' },
  { key: 'planning_style', label: '计划方式', category: 'preference', group: 'routine' },
  { key: 'health_constraints', label: '自述健康注意事项', category: 'habit', group: 'wellbeing' },
  { key: 'food_allergies', label: '食物过敏与禁忌', category: 'preference', group: 'wellbeing' },
  { key: 'exercise_preference', label: '运动偏好', category: 'preference', group: 'wellbeing' },
  { key: 'career_goals', label: '职业方向', category: 'project', group: 'work' },
  { key: 'learning_goals', label: '学习目标', category: 'project', group: 'work' },
  { key: 'long_term_goals', label: '长期愿望', category: 'project', group: 'work' },
  { key: 'interests', label: '兴趣爱好', category: 'preference', group: 'interests' },
  { key: 'leisure_preference', label: '休闲偏好', category: 'preference', group: 'interests' },
  { key: 'communication_style', label: '沟通风格', category: 'preference', group: 'communication' },
  { key: 'response_detail', label: '回答详略', category: 'preference', group: 'communication' },
  { key: 'language_preference', label: '常用语言', category: 'preference', group: 'communication' },
  { key: 'contact_preference', label: '联系方式偏好', category: 'preference', group: 'communication' },
  { key: 'reminder_preference', label: '提醒偏好', category: 'preference', group: 'communication' },
  { key: 'personal_boundaries', label: '个人边界', category: 'preference', group: 'communication' },
];
const BASE_PROFILE_GROUPS: Record<string, string> = {
  display_name: 'identity', gender: 'identity', age_range: 'identity', home_city: 'identity',
  height_cm: 'wellbeing', weight_kg: 'wellbeing', exercise_habit: 'wellbeing', diet_preference: 'wellbeing',
  wake_time: 'routine', sleep_time: 'routine', commute_mode: 'routine', occupation: 'work', work_location: 'work',
};

const profileFields: ProfileField[] = [
  {
    key: 'display_name',
    label: '怎么称呼你',
    category: 'identity',
    weight: 3,
    ask: '我该怎么称呼你？',
    why: '用来称呼用户，最基础的礼貌',
  },
  {
    key: 'gender',
    label: '性别',
    category: 'identity',
    weight: 1,
    ask: '需要我按「他」还是「她」来称呼你？不方便说也没关系。',
    why: '影响称呼方式',
  },
  {
    key: 'age_range',
    label: '年龄段',
    category: 'identity',
    weight: 1,
    ask: '方便说下大概年龄段吗？20 多、30 多这样就行。',
    why: '影响运动强度与健康建议的尺度',
    contextual: true,
  },
  {
    key: 'height_cm',
    label: '身高',
    category: 'habit',
    weight: 1,
    ask: '你大概多高？有的话我算运动消耗会更准。',
    why: '热量与配速估算需要身高',
    contextual: true,
  },
  {
    key: 'weight_kg',
    label: '体重',
    category: 'habit',
    weight: 1,
    ask: '体重大概多少？不说也完全可以，我只是想让消耗估算靠谱些。',
    why: '热量估算需要体重',
    contextual: true,
  },
  {
    key: 'wake_time',
    label: '起床时间',
    category: 'habit',
    weight: 2,
    ask: '你平时几点起？我好把早上的提醒放在你真正醒着的时候。',
    why: '决定早安简报与提醒的时点',
  },
  {
    key: 'sleep_time',
    label: '就寝时间',
    category: 'habit',
    weight: 2,
    ask: '一般几点睡？我会避开这个时间发消息。',
    why: '决定免打扰窗口',
  },
  {
    key: 'exercise_habit',
    label: '运动习惯',
    category: 'habit',
    weight: 2,
    ask: '你有固定的运动习惯吗？跑步、健身房或者散步都算。',
    why: '影响运动目标与久坐提醒',
  },
  {
    key: 'diet_preference',
    label: '饮食偏好',
    category: 'preference',
    weight: 1,
    ask: '吃饭上有什么讲究吗？忌口、素食或者就爱某几样。',
    why: '影响餐厅推荐与点单建议',
  },
  {
    key: 'occupation',
    label: '职业',
    category: 'project',
    weight: 2,
    ask: '你主要是做什么工作的？知道这个我能更好地安排日程节奏。',
    why: '影响工作时段与专注安排',
  },
  {
    key: 'commute_mode',
    label: '通勤方式',
    category: 'habit',
    weight: 2,
    ask: '平时通勤怎么走？地铁、开车还是骑车。',
    why: '决定通勤提醒与出发时间估算',
  },
  {
    key: 'work_location',
    label: '常去地点',
    category: 'identity',
    weight: 2,
    ask: '你常去的公司或常待的地方在哪一片？有大致区域就行。',
    why: '用于通勤与就近推荐',
  },
  {
    key: 'home_city',
    label: '常住城市',
    category: 'identity',
    weight: 2,
    ask: '你平时常住哪个城市？查天气和本地推荐会更准。',
    why: '决定本地天气、出行与生活推荐默认城市',
  },
  ...OPTIONAL_PROFILE_FIELDS.map((field): ProfileField => ({
    ...field, optional: true, contextual: true, weight: 0,
    ask: `关于${field.label}，有希望我了解的吗？`,
    why: '仅在用户主动分享时逐步了解；未知留空，不推测或连续追问',
  })),
];
export const PROFILE_FIELDS: ProfileField[] = profileFields.map((field) => ({ ...field, group: field.group ?? BASE_PROFILE_GROUPS[field.key] }));

/** A field the profile still wants, with its current state. */
export type ProfileGap = ProfileField & { status: 'missing' | 'stale' };

export type ProfileSummary = {
  /** 0-100, weighted. */
  completeness: number;
  filled: Array<{ key: string; label: string; content: string; confidence?: number; sourceRef?: string; updatedAt?: string; visibility?: MemoryFact['visibility'] }>;
  missing: ProfileGap[];
  /** Fields worth asking about right now given the current turn. */
  askable: ProfileGap[];
  /** Whether the user has answered enough that we stop nudging. */
  settled: boolean;
};

/**
 * Reads the working-memory block from Mastra.
 *
 * Lazily imported: this module is used by `muse-agent`'s prompt assembly, so a
 * static import would cycle. A failure here degrades to "profile unknown",
 * which only means the agent asks a few more questions — never an error.
 */
async function readWorkingMemoryBlock(): Promise<string | null> {
  try {
    const { mastra } = await import('../mastra/index.js');
    const agent = mastra.getAgent('museAgent');
    const agentMemory = await agent.getMemory();
    if (!agentMemory) return null;
    const block = await agentMemory.getWorkingMemory({ threadId: 'main', resourceId: 'owner' });
    return block?.trim() ? block : null;
  } catch (error) {
    console.warn('[profile] working memory unavailable', error);
    return null;
  }
}

/**
 * Updates or clears one field inside Mastra's WorkingMemory block so edits and
 * deletions made in `/settings/memory` stay in sync with what `museAgent` sees.
 */
let profileWriteQueue: Promise<void> = Promise.resolve();
let profileMutationRevision = 0;
let profileResetRevision = 0;
const fieldDeletionRevisions = new Map<string, number>();

export type ProfileSourceTask = { startedAt: number; revision: number };

/** Capture before awaiting evidence/model output, so later deletions win. */
export function startProfileSourceTask(): ProfileSourceTask {
  return { startedAt: Date.now(), revision: profileMutationRevision };
}

export async function syncWorkingMemoryField(
  key: string,
  value: string | null,
  options: {
    onlyIfMissing?: boolean;
    sourceTask?: ProfileSourceTask;
    memorySourceTask?: MemorySourceTask;
    provenance?: { confidence: number; sourceRef: string };
  } = {},
): Promise<void> {
  if (!PROFILE_TEMPLATE_LABELS[key]) return;
  const memorySourceTask = options.memorySourceTask ?? (options.provenance ? startMemorySourceTask() : undefined);
  // Concurrent extraction, console edits and event batches must not lose each
  // other's fields through parallel read/modify/write of the Markdown block.
  const task = profileWriteQueue.then(async () => {
    const source = options.sourceTask;
    const invalidated = () => source && (
      source.revision < profileResetRevision ||
      source.revision < (fieldDeletionRevisions.get(key) ?? 0)
    );
    if (invalidated()) return;
    if (source) {
      const [deleted, active] = await Promise.all([listFacts({ status: 'deleted' }), listFacts()]);
      if (deleted.some((fact) => fact.factKey === key && Date.parse(fact.updatedAt) > source.startedAt)) return;
      if (active.some((fact) => fact.factKey === key && fact.confidence >= 1 && fact.content !== value)) return;
    }
    const { mastra } = await import('../mastra/index.js');
    const agentMemory = await mastra.getAgent('museAgent').getMemory();
    if (!agentMemory) throw new Error('WorkingMemory is unavailable');
    const existing = (await agentMemory.getWorkingMemory({ threadId: 'main', resourceId: 'owner' })) ?? '# 用户画像\n';
    if (invalidated()) return;
    if (options.onlyIfMissing && readProfileValue(existing, key)) return;
    const next = writeProfileValue(existing, key, value);
    await agentMemory.updateWorkingMemory({ threadId: 'main', resourceId: 'owner', workingMemory: next });
    if (options.provenance && value && !invalidated()) {
      const field = PROFILE_FIELDS.find((item) => item.key === key);
      if (field) await upsertFact({
        factKey: key, content: value, category: field.category, visibility: 'private',
        ...options.provenance, sourceTask: memorySourceTask,
      });
    }
  });
  profileWriteQueue = task.catch(() => undefined);
  return task;
}

/** Preserve a deletion timestamp, without exposing an empty active fact. */
export async function forgetProfileField(key: string): Promise<void> {
  const field = PROFILE_FIELDS.find((item) => item.key === key);
  if (!field) return;
  fieldDeletionRevisions.set(key, ++profileMutationRevision);
  await upsertFact({
    factKey: key, category: field.category, content: '', confidence: 1,
    visibility: 'private', sourceRef: 'user-forget',
  });
  // upsertFact's equal-content branch can return a newly minted, unpersisted
  // id. Delete the actual stored empty row, including a retried forget.
  for (const fact of await listFacts()) {
    if (fact.factKey === key && !fact.content.trim()) await deleteFact(fact.id);
  }
  await syncWorkingMemoryField(key, null);
}

/** Clears Mastra's WorkingMemory back to an empty template (used by memory reset). */
export async function clearWorkingMemoryBlock(): Promise<void> {
  profileResetRevision = ++profileMutationRevision;
  const task = profileWriteQueue.then(async () => {
    const { mastra } = await import('../mastra/index.js');
    const agentMemory = await mastra.getAgent('museAgent').getMemory();
    if (!agentMemory) throw new Error('WorkingMemory is unavailable');
    await agentMemory.updateWorkingMemory({ threadId: 'main', resourceId: 'owner', workingMemory: '' });
  });
  profileWriteQueue = task.catch(() => undefined);
  return task;
}

/**
 * Computes what is known and what is worth asking.
 *
 * The profile source is Mastra `WorkingMemory` — the same block the agent sees
 * and updates itself. It used to be derived from `memory_facts`, which meant the
 * settings card and the model could disagree about what was known.
 *
 * `turnText` is the current user message: contextual fields (height, weight,
 * age) are only considered askable when the turn is already about fitness,
 * food or health, so the agent never opens with "你多重".
 */
export async function buildProfileSummary(turnText?: string): Promise<ProfileSummary> {
  const [block, facts] = await Promise.all([readWorkingMemoryBlock(), listFacts()]);

  // Facts remain a fallback for installs that predate WorkingMemory and for
  // console edits the agent has not folded into the block yet.
  const byKey = new Map<string, MemoryFact>();
  for (const fact of facts) byKey.set(fact.factKey, fact);

  const totalWeight = PROFILE_FIELDS.reduce((sum, field) => sum + field.weight, 0);
  let earned = 0;

  const filled: ProfileSummary['filled'] = [];
  const missing: ProfileGap[] = [];

  for (const field of PROFILE_FIELDS) {
    const fromMemory = readProfileValue(block, field.key);
    const fact = byKey.get(field.key);
    const stored = fact ? cleanProfileValue(fact.content, [field.label, PROFILE_TEMPLATE_LABELS[field.key] ?? field.label]) : null;
    const content = fact && fact.confidence >= 1 ? stored : fromMemory ?? stored;

    if (content) {
      earned += field.weight;
      const evidence = fact && stored === content ? {
        ...(typeof fact.confidence === 'number' ? { confidence: fact.confidence } : {}),
        ...(fact.sourceRef ? { sourceRef: fact.sourceRef } : {}),
        ...(fact.updatedAt ? { updatedAt: fact.updatedAt } : {}),
        ...(fact.visibility ? { visibility: fact.visibility } : {}),
      } : {};
      filled.push({ key: field.key, label: field.label, content, ...evidence });
    } else {
      missing.push({ ...field, status: 'missing' });
    }
  }

  // Anything below ~40% means we barely know the user; keep it gentle past that.
  const completeness = Math.round((earned / totalWeight) * 100);

  const topicRelevant = turnText
    ? /跑|健身|运动|锻炼|减肥|瘦|体重|身高|饭|吃|卡路里|热量|睡|作息|通勤|上班|地铁|开车/.test(
        turnText,
      )
    : false;

  const askable = missing.filter((field) => !field.optional && (!field.contextual || topicRelevant));

  return {
    completeness,
    filled,
    missing,
    askable,
    // Once most of the profile is there, stop volunteering questions; the agent
    // can still learn things naturally from what the user says.
    settled: completeness >= 70,
  };
}

/**
 * Prompt fragment describing what is still unknown.
 *
 * Deliberately framed as an opportunity, not a task list: the model is told that
 * guessing or interrogating is worse than a gap.
 *
 * Split in two halves for prompt-cache reasons. `buildProfileStaticPrompt`
 * contains only things that stay byte-identical between turns (known fields,
 * completeness, the general rules). The "ask about X this turn" line depends on
 * the user's current message, so it becomes a hint that rides next to the user
 * turn instead of mutating the cached prefix.
 */
export function buildProfileStaticPrompt(summary: ProfileSummary): string {
  if (summary.settled) {
    return [
      '## User Profile',
      `已知资料（完整度 ${summary.completeness}%）：`,
      ...summary.filled.map((item) => `- ${item.label}：${item.content}`),
      '',
      '资料已足够。不必再主动询问个人信息；如果用户之后自然提到，再顺手记住即可。',
    ].join('\n');
  }

  return [
    '## User Profile',
    `已知资料（完整度 ${summary.completeness}%）：`,
    ...(summary.filled.length > 0
      ? summary.filled.map((item) => `- ${item.label}：${item.content}`)
      : ['- （还没有任何资料）']),
    '',
    '仍未知的基础资料：' + (summary.missing.filter((item) => !item.optional).map((item) => item.label).join('、') || '无'),
    '家庭关系、节律、健康注意事项、职业目标、兴趣和沟通边界等可选资料，仅随自然对话逐步了解；未知留空，不主动逐项盘问。',
    '',
    '**收集规则（必须遵守）**：',
    '- 用户回避、说不方便、或直接聊别的，就跳过，不要追问，也不要换个问法再试。',
    '- 绝不连续两轮都问个人信息；也绝不要列出多个问题让别人填空。',
    '- 不要凭空猜测性别、年龄、身高体重；不确定就当未知。',
    '- 用户自己说到的信息（"我 175"、"我一般 7 点起"）直接视为已知并及时记录。',
  ].join('\n');
}

/**
 * The turn-specific "you may ask one question" nudge, or undefined.
 *
 * Injected beside the user turn: `askable[0]` changes when the topic changes
 * (height/weight only become askable during a fitness or food conversation), so
 * it can never live in the cached system prefix.
 */
export function buildProfileAskHint(summary: ProfileSummary): string | undefined {
  if (summary.settled) return undefined;
  const next = summary.askable[0];
  if (!next) return undefined;
  return `如果本轮话题自然契合或属于轻松聊天，可以在回答完正事后顺手带一句：「${next.ask}」（用于：${next.why}）。如果用户正在处理紧急事务则延后再问。`;
}

/** Combined rendering, kept for callers that want one blob (debug screens). */
export function buildProfilePrompt(summary: ProfileSummary): string {
  const hint = buildProfileAskHint(summary);
  return [buildProfileStaticPrompt(summary), hint ? `\n${hint}` : ''].join('');
}
