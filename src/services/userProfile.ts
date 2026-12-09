import { listFacts } from '../storage/memory.js';
import type { MemoryFact } from '../types/memory.js';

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
};

export const PROFILE_FIELDS: ProfileField[] = [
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
];

/** A field the profile still wants, with its current state. */
export type ProfileGap = ProfileField & { status: 'missing' | 'stale' };

export type ProfileSummary = {
  /** 0-100, weighted. */
  completeness: number;
  filled: Array<{ key: string; label: string; content: string }>;
  missing: ProfileGap[];
  /** Fields worth asking about right now given the current turn. */
  askable: ProfileGap[];
  /** Whether the user has answered enough that we stop nudging. */
  settled: boolean;
};

function asText(fact: MemoryFact): string {
  return fact.content.replace(/^[^：:]{1,12}[：:]\s*/, '').trim();
}

/**
 * Maps a PROFILE_FIELDS key to the label the WorkingMemory template uses.
 *
 * WorkingMemory stores one Markdown block, so the profile card is built by
 * scanning the block's `- **label**: value` lines rather than querying rows.
 * The labels here must match `muse-agent.ts`'s template exactly.
 */
const TEMPLATE_LABELS: Record<string, string> = {
  display_name: '称呼',
  gender: '性别',
  age_range: '年龄段',
  height_cm: '身高(cm)',
  weight_kg: '体重(kg)',
  wake_time: '作息',
  sleep_time: '作息',
  exercise_habit: '运动习惯',
  diet_preference: '饮食偏好与忌口',
  occupation: '职业',
  commute_mode: '通勤方式',
  work_location: '常去地点',
  home_city: '常住城市',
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

const PLACEHOLDER_VALUES = new Set([
  '',
  '-',
  '—',
  '无',
  '暂无',
  '未知',
  '未填写',
  '（未填写）',
  '起床 / 就寝',
  '起床/就寝',
]);

/** Pulls `- **label**: value` out of the working-memory Markdown block. */
function valueFromBlock(block: string | null, label: string): string | null {
  if (!block) return null;
  // Tolerates `- **称呼**: 小王` and `- **称呼**：小王` (both colon widths),
  // and properly escapes regex metacharacters like parentheses in `身高(cm)`.
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\*\\*${escaped}\\*\\*\\s*[:：]\\s*(.+)`);
  const match = block.match(pattern);
  const value = match?.[1]?.trim();
  if (!value || PLACEHOLDER_VALUES.has(value)) return null;
  return value;
}

/**
 * Updates or clears one field inside Mastra's WorkingMemory block so edits and
 * deletions made in `/settings/memory` stay in sync with what `museAgent` sees.
 */
export async function syncWorkingMemoryField(key: string, value: string | null): Promise<void> {
  const label = TEMPLATE_LABELS[key];
  if (!label) return;
  try {
    const { mastra } = await import('../mastra/index.js');
    const agent = mastra.getAgent('museAgent');
    const agentMemory = await agent.getMemory();
    if (!agentMemory) return;

    const existing =
      (await agentMemory.getWorkingMemory({ threadId: 'main', resourceId: 'owner' })) ?? '';
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const lineRe = new RegExp(`^(-\\s*\\*\\*${escaped}\\*\\*\\s*[:：]).*$`, 'm');
    const cleaned = value?.trim() ?? '';

    let next: string;
    if (lineRe.test(existing)) {
      next = existing.replace(lineRe, cleaned ? `$1 ${cleaned}` : `$1`);
    } else if (cleaned) {
      const prefix = existing.trim() ? `${existing.trimEnd()}\n` : '# 用户画像\n';
      next = `${prefix}- **${label}**: ${cleaned}\n`;
    } else {
      return;
    }

    await agentMemory.updateWorkingMemory({
      threadId: 'main',
      resourceId: 'owner',
      workingMemory: next,
    });
  } catch (error) {
    console.warn('[profile] working memory sync failed', error);
  }
}

/** Clears Mastra's WorkingMemory back to an empty template (used by memory reset). */
export async function clearWorkingMemoryBlock(): Promise<void> {
  try {
    const { mastra } = await import('../mastra/index.js');
    const agent = mastra.getAgent('museAgent');
    const agentMemory = await agent.getMemory();
    if (!agentMemory) return;
    await agentMemory.updateWorkingMemory({
      threadId: 'main',
      resourceId: 'owner',
      workingMemory: '',
    });
  } catch (error) {
    console.warn('[profile] working memory clear failed', error);
  }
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
    const fromMemory = valueFromBlock(block, TEMPLATE_LABELS[field.key] ?? field.label);
    const fact = byKey.get(field.key);
    const content = fromMemory ?? (fact ? asText(fact) : null);

    if (content) {
      earned += field.weight;
      filled.push({ key: field.key, label: field.label, content });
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

  const askable = missing.filter((field) => !field.contextual || topicRelevant);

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
    '仍未知的：' + (summary.missing.map((item) => item.label).join('、') || '无'),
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
