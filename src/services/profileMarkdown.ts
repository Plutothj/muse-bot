/** The persisted WorkingMemory labels; each editable field owns one line. */
export const PROFILE_TEMPLATE_LABELS: Record<string, string> = {
  display_name: '称呼', gender: '性别', age_range: '年龄段',
  height_cm: '身高(cm)', weight_kg: '体重(kg)',
  wake_time: '起床时间', sleep_time: '就寝时间',
  exercise_habit: '运动习惯', diet_preference: '饮食偏好与忌口',
  occupation: '职业', commute_mode: '通勤方式',
  work_location: '常去地点', home_city: '常住城市',
  family_relationships: '家庭关系', important_contacts: '重要联系人', pets: '宠物',
  sleep_rhythm: '睡眠节律', work_schedule: '工作节奏', meal_rhythm: '用餐节律', planning_style: '计划方式',
  health_constraints: '自述健康注意事项', food_allergies: '食物过敏与禁忌', exercise_preference: '运动偏好',
  career_goals: '职业方向', learning_goals: '学习目标', long_term_goals: '长期愿望',
  interests: '兴趣爱好', leisure_preference: '休闲偏好', communication_style: '沟通风格',
  response_detail: '回答详略', language_preference: '常用语言', contact_preference: '联系方式偏好',
  reminder_preference: '提醒偏好', personal_boundaries: '个人边界',
};

const PLACEHOLDERS = new Set(['', '-', '—', '无', '暂无', '未知', '未填写', '（未填写）', '起床 / 就寝', '起床/就寝']);

function parseLine(line: string): { label: string; value: string } | null {
  const plain = line.replace(/^[ \t]*[-*•][ \t]+/, '').replace(/\*\*([^*]+)\*\*/g, '$1').trim();
  const separator = plain.search(/[:：]/);
  if (separator < 0 || plain.startsWith('#')) return null;
  return { label: plain.slice(0, separator).trim(), value: plain.slice(separator + 1).trim() };
}

export function cleanProfileValue(value: string, labels: string[] = []): string | null {
  let cleaned = value.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/^[ \t]*[-*•][ \t]+/, '').trim();
  const parsed = parseLine(cleaned.split(/\r?\n/)[0] ?? '');
  if (parsed && labels.includes(parsed.label)) cleaned = parsed.value;
  // A profile slot is one value; pasted Markdown must never introduce new slots.
  cleaned = cleaned.replace(/[\r\n]+/g, ' ').trim();
  if (PLACEHOLDERS.has(cleaned) || /^[-*•]?[ \t]*\*\*.+\*\*[:：]?$/.test(cleaned)) return null;
  return cleaned || null;
}

function valueAtLabel(block: string, label: string): { found: boolean; value: string | null } {
  for (const line of block.split(/\r?\n/)) {
    const parsed = parseLine(line);
    if (parsed?.label === label) return { found: true, value: cleanProfileValue(parsed.value) };
  }
  return { found: false, value: null };
}

/** Safely recovers labelled times or the template's explicit wake/sleep pair. */
export function splitLegacySchedule(value: string | null): { wake: string | null; sleep: string | null } {
  if (!value || PLACEHOLDERS.has(value.trim())) return { wake: null, sleep: null };
  const time = '(?:(?:凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜间|深夜)[ \\t]*)?(?:(?:[01]?\\d|2[0-3])[:：][0-5]\\d|(?:[01]?\\d|2[0-3])[ \\t]*点(?:半|[0-5]?\\d分?)?)';
  const find = (verb: string) => value.match(new RegExp(`(?:${verb})[ \\t]*[:：]?[ \\t]*(${time})`))?.[1]
    ?? value.match(new RegExp(`(${time})[ \\t]*(?:${verb})`))?.[1]
    ?? null;
  let wake = find('起床|起');
  let sleep = find('就寝|入睡|睡觉|睡');
  const pair = value.match(new RegExp(`^[ \\t]*(${time})[ \\t]*/[ \\t]*(${time})[ \\t]*$`));
  if (pair) { wake ??= pair[1] ?? null; sleep ??= pair[2] ?? null; }
  return { wake, sleep };
}

export function readProfileValue(block: string | null, key: string): string | null {
  if (!block) return null;
  const label = PROFILE_TEMPLATE_LABELS[key];
  if (!label) return null;
  const primary = valueAtLabel(block, label);
  // An explicitly cleared new slot must never be refilled from legacy text.
  if (primary.found) return primary.value;
  if (key === 'wake_time' || key === 'sleep_time') {
    const legacy = splitLegacySchedule(valueAtLabel(block, '作息').value);
    return key === 'wake_time' ? legacy.wake : legacy.sleep;
  }
  return null;
}

export function migrateLegacySchedule(block: string): string {
  if (!block.split(/\r?\n/).some((line) => parseLine(line)?.label === '作息')) return block;
  const legacy = valueAtLabel(block, '作息').value;
  const { wake, sleep } = splitLegacySchedule(legacy);
  const replacement: string[] = [];
  if (!valueAtLabel(block, '起床时间').found) replacement.push(`- **起床时间**: ${wake ?? ''}`);
  if (!valueAtLabel(block, '就寝时间').found) replacement.push(`- **就寝时间**: ${sleep ?? ''}`);
  // Ambiguous old notes remain notes; they must never populate both time slots.
  if (legacy && !wake && !sleep) replacement.push(`- **作息备注**: ${legacy}`);
  let inserted = false;
  return block.split(/\r?\n/).flatMap((line) => {
    if (parseLine(line)?.label !== '作息') return [line];
    if (inserted) return [];
    inserted = true;
    return replacement;
  }).join('\n');
}

export function writeProfileValue(block: string, key: string, value: string | null): string {
  const label = PROFILE_TEMPLATE_LABELS[key];
  if (!label) return block;
  const cleaned = value === null ? '' : cleanProfileValue(value, [label]) ?? '';
  const replacement = `- **${label}**:${cleaned ? ` ${cleaned}` : ''}`;
  let replaced = false;
  const lines = migrateLegacySchedule(block).split(/\r?\n/).flatMap((line) => {
    if (parseLine(line)?.label !== label) return [line];
    if (replaced) return [];
    replaced = true;
    return [replacement];
  });
  if (!replaced) lines.push(replacement);
  return lines.join('\n');
}
