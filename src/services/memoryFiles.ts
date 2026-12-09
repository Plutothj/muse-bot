import type { MemoryEpisode, MemoryFact } from '../types/memory.js';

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
  habit: '作息习惯',
  project: '当前项目',
};

const CATEGORY_ORDER = ['identity', 'preference', 'relationship', 'habit', 'project'] as const;

function renderFacts(facts: MemoryFact[]): string {
  const lines: string[] = ['# MEMORY.md', '', '> 由 Muse 自动整理；你可以直接编辑，编辑后会作为最高可信度记忆。', ''];

  // A fact with blank content is not a fact. These rows survive when the user
  // clears a slot — deleting 常驻地 leaves home_city holding an empty string.
  // Rendering it produced "- **home_city**：（私密 · 已确认）", i.e. an empty
  // value tagged as confirmed, and the agent filled that gap with whatever stale
  // city the context snapshot still carried.
  const present = facts.filter((fact) => fact.content.trim().length > 0);

  for (const category of CATEGORY_ORDER) {
    const group = present.filter((fact) => fact.category === category);
    if (group.length === 0) continue;
    lines.push(`## ${CATEGORY_LABELS[category]}`, '');
    for (const fact of group) {
      const tags: string[] = [];
      if (fact.visibility === 'private') tags.push('私密');
      if (fact.confidence >= 0.85) tags.push('已确认');
      else if (fact.confidence < 0.7) tags.push('待确认');
      const suffix = tags.length > 0 ? `  _(${tags.join(' · ')})_` : '';
      lines.push(`- **${fact.factKey}**：${fact.content}${suffix}`);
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
    for (const fact of identity) lines.push(`- ${fact.content}`);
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
    for (const fact of preferences) lines.push(`- ${fact.content}`);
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
  return {
    'MEMORY.md': renderFacts(input.facts),
    'USER.md': renderUser(input.episodes, input.facts),
    'SOUL.md': renderSoul(input.facts),
  };
}
