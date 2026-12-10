import type { MemoryEpisode, MemoryFact } from '../types/memory.js';
import { PROFILE_TEMPLATE_LABELS } from './profileMarkdown.js';
import { readImportantDate, describeImportantDate, importantDatePresentation } from './importantDates.js';

/**
 * Renders the human-readable memory mirrors.
 *
 * These are deliberately plain Markdown: the user can open `/settings/memory`,
 * read exactly what was remembered, and overwrite it. Anything the model cannot
 * represent here is probably not worth keeping.
 */

const CATEGORY_LABELS: Record<string, string> = {
  identity: '身份与常住地',
  preference: '生活偏好',
  relationship: '重要关系',
  important_date: '生日与重要日期',
  habit: '作息习惯',
  project: '当前项目',
};

const CATEGORY_ORDER = ['identity', 'important_date', 'relationship', 'preference', 'habit', 'project'] as const;

const FACT_KEY_LABELS: Record<string, string> = {
  display_name: '称呼',
  name: '称呼',
  nickname: '昵称',
  gender: '性别',
  age: '年龄',
  age_range: '年龄段',
  height_cm: '身高',
  weight_kg: '体重',
  home_city: '常住城市',
  city: '常住城市',
  work_location: '常去地点',
  office_location: '公司地点',
  home_address: '家庭住址',
  occupation: '职业',
  job: '职业',
  company: '所在公司',
  wake_time: '起床时间',
  sleep_time: '就寝时间',
  schedule: '作息习惯',
  commute_mode: '通勤方式',
  commute: '通勤方式',
  exercise_habit: '运动习惯',
  diet_preference: '饮食偏好',
  diet: '饮食偏好',
  food_allergy: '饮食忌口',
  coffee_pref: '咖啡偏好',
  coffee_flavor: '咖啡口味',
  drink_pref: '饮品偏好',
  airline_pref: '常乘航司',
  hotel_pref: '酒店偏好',
  travel_pref: '出行偏好',
  communication_style: '沟通偏好',
  tone_pref: '语气偏好',
  language_pref: '语言偏好',
  reminder_pref: '提醒偏好',
  hobby: '兴趣爱好',
  hobbies: '兴趣爱好',
  pet: '宠物',
  family: '家人情况',
  partner: '伴侣',
  current_project: '当前项目',
  goal: '长期目标',
};

/** Turns a snake_case / prefixed factKey into a clean Chinese label. */
export function humanizeFactKey(factKey: string, category?: string): string {
  const raw = (factKey ?? '').trim();
  if (!raw) return CATEGORY_LABELS[category ?? ''] ?? '个人记忆';
  if (/[\u4e00-\u9fff]/.test(raw)) return raw;

  const lower = raw.toLowerCase();
  if (FACT_KEY_LABELS[lower]) return FACT_KEY_LABELS[lower];
  if (PROFILE_TEMPLATE_LABELS[lower]) return PROFILE_TEMPLATE_LABELS[lower];
  if (lower.startsWith('place:')) {
    const tag = lower.slice('place:'.length);
    if (tag === 'home') return '常去地点 · 家';
    if (tag === 'office' || tag === 'work') return '常去地点 · 公司';
    if (tag === 'gym') return '常去地点 · 健身房';
    return '常去地点';
  }
  if (lower.includes('coffee') || lower.includes('tea') || lower.includes('drink')) return '饮品偏好';
  if (lower.includes('food') || lower.includes('diet') || lower.includes('eat')) return '饮食偏好';
  if (lower.includes('sleep') || lower.includes('wake')) return '作息习惯';
  if (lower.includes('commute') || lower.includes('transit')) return '通勤方式';
  if (lower.includes('city') || lower.includes('location') || lower.includes('address')) return '常住与地点';
  if (lower.includes('work') || lower.includes('job') || lower.includes('career')) return '工作与职业';
  if (lower.includes('project')) return '当前项目';
  if (lower.includes('health') || lower.includes('exercise') || lower.includes('sport') || lower.includes('run')) {
    return '运动与健康';
  }
  if (lower.includes('contact') || lower.includes('family') || lower.includes('friend')) return '重要关系';
  if (lower.includes('pref') || lower.includes('like') || lower.includes('favorite')) return '个人偏好';
  return CATEGORY_LABELS[category ?? ''] ?? '个人记忆';
}

/** Strips raw Markdown syntax and duplicate `标签：` prefixes from fact content. */
export function formatFactContent(content: string, label?: string, factKey?: string, category?: string): string {
  const date = readImportantDate(content);
  if (date) return describeImportantDate(date);
  if (importantDatePresentation({ category: category ?? '', factKey: factKey ?? '', content }).category === 'important_date') {
    return `${content.trim()} · 日期待确认`;
  }
  if (factKey?.startsWith('place:')) {
    try {
      const place = JSON.parse(content) as Record<string, unknown>;
      const text = (key: string) => typeof place[key] === 'string' ? place[key].trim() : '';
      const title = text('label') || text('name');
      const address = text('address') || text('formattedAddress');
      if (title || address) return [...new Set([title, address].filter(Boolean))].join(' · ');
      if (typeof place.lat === 'number' && typeof place.lng === 'number') {
        return `纬度 ${place.lat.toFixed(4)}，经度 ${place.lng.toFixed(4)}`;
      }
      return '已保存地点';
    } catch { /* Legacy prose is still a valid place description. */ }
  }
  let cleaned = (content ?? '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^[-*•]\s*/, '')
    .trim();
  if (label) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`^${escaped}\\s*[:：]\\s*`), '').trim();
  }
  return cleaned;
}

function renderFacts(facts: MemoryFact[]): string {
  const lines: string[] = ['# MEMORY.md', '', '> 由 Muse 自动整理；你可以直接编辑，编辑后会作为最高可信度记忆。', ''];

  // A fact with blank content is not a fact. These rows survive when the user
  // clears a slot — deleting 常驻地 leaves home_city holding an empty string.
  const present = facts.filter((fact) => fact.status === 'active' && fact.content.trim().length > 0)
    .map((fact) => ({ ...fact, ...importantDatePresentation(fact) }));
  const renderedIds = new Set<string>();

  for (const category of CATEGORY_ORDER) {
    const group = present.filter((fact) => fact.category === category);
    if (group.length === 0) continue;
    lines.push(`## ${CATEGORY_LABELS[category]}`, '');
    for (const fact of group) {
      renderedIds.add(fact.id);
      const label = fact.importantDate?.title ?? humanizeFactKey(fact.factKey, fact.category);
      const body = formatFactContent(fact.content, label, fact.factKey, fact.category) || fact.content.trim();
      const tags: string[] = [];
      if (fact.visibility === 'private') tags.push('私密');
      if (fact.needsConfirmation || fact.confidence < 0.7) tags.push('待确认');
      else if (fact.confidence >= 0.85) tags.push('已确认');
      const suffix = tags.length > 0 ? `  _(${tags.join(' · ')})_` : '';
      lines.push(`- **${label}**：${body}${suffix}`);
    }
    lines.push('');
  }

  const others = present.filter((fact) => !renderedIds.has(fact.id));
  if (others.length > 0) {
    lines.push('## 其他记忆', '');
    for (const fact of others) {
      const label = humanizeFactKey(fact.factKey, fact.category);
      const body = formatFactContent(fact.content, label, fact.factKey) || fact.content.trim();
      lines.push(`- **${label}**：${body}`);
    }
    lines.push('');
  }

  if (present.length === 0) lines.push('_还没有沉淀任何长期记忆。_', '');
  return lines.join('\n');
}

function renderUser(episodes: MemoryEpisode[], facts: MemoryFact[]): string {
  const lines: string[] = [
    '# USER.md',
    '',
    '> 这是关于「你是谁」的摘要，随对话自动更新。',
    '',
    '## 近期关注',
    '',
  ];

  const recent = episodes.slice(0, 10);
  if (recent.length === 0) {
    lines.push('_暂无近期事件。_');
  } else {
    for (const episode of recent) {
      lines.push(`- ${episode.occurredAt.slice(0, 10)} · ${episode.summary}`);
    }
  }

  const identity = facts.filter((fact) => fact.category === 'identity' || fact.category === 'project');
  if (identity.length > 0) {
    lines.push('', '## 关键背景', '');
    for (const fact of identity) lines.push(`- ${formatFactContent(fact.content)}`);
  }

  lines.push('');
  return lines.join('\n');
}

function renderSoul(facts: MemoryFact[]): string {
  const preferences = facts.filter(
    (fact) => fact.category === 'preference' || fact.category === 'habit',
  );
  const lines: string[] = [
    '# SOUL.md',
    '',
    '> Muse 与你相处时应该记住的方式与分寸。',
    '',
    '## 沟通与相处',
    '',
  ];

  if (preferences.length === 0) {
    lines.push('- 默认温暖、干练、结论先行；不确定时先问一次。');
  } else {
    for (const fact of preferences) lines.push(`- ${formatFactContent(fact.content)}`);
  }

  const privateCount = facts.filter((fact) => fact.visibility === 'private').length;
  lines.push(
    '',
    '## 边界',
    '',
    `- 有 ${privateCount} 条私密记忆：只在内部推理使用，对外沟通绝不主动提及。`,
    '- 对外发送、删除、付款前必须先获得明确批准。',
    '',
  );
  return lines.join('\n');
}

export function buildMemoryFiles(input: {
  facts: MemoryFact[];
  episodes: MemoryEpisode[];
}): Record<'MEMORY.md' | 'USER.md' | 'SOUL.md', string> {
  const facts = input.facts.filter((fact) => fact.status === 'active')
    .map((fact) => ({ ...fact, ...importantDatePresentation(fact) }));
  return {
    'MEMORY.md': renderFacts(facts),
    'USER.md': renderUser(input.episodes, facts),
    'SOUL.md': renderSoul(facts),
  };
}
