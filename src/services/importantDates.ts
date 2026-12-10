import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { MemoryFactCategory } from '../types/memory.js';

export function validTimeZone(value: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch (error) { if (error instanceof RangeError) return false; throw error; }
}

function validSolarDate(value: string): boolean {
  const full = value.length === 5 ? '2000-' + value : value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(full) || full.startsWith('0000-')) return false;
  const parsed = new Date(full + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === full;
}

export const memoryCategorySchema = z.enum(['identity', 'preference', 'relationship', 'important_date', 'habit', 'project']);
export const MEMORY_CATEGORIES = memoryCategorySchema.options;

export const importantDateSchema = z.object({
  title: z.string().trim().min(1).max(100),
  person: z.string().trim().max(80),
  date: z.string().trim().min(1).max(60),
  calendar: z.enum(['gregorian', 'lunar', 'unknown']),
  repeat: z.enum(['yearly', 'once']),
  timeZone: z.string().trim().refine(validTimeZone, '时区无效'),
  remind: z.boolean(),
}).strict().superRefine((value, context) => {
  if (value.calendar === 'gregorian' && (!validSolarDate(value.date) || (value.repeat === 'once' && value.date.length !== 10))) {
    context.addIssue({ code: 'custom', path: ['date'], message: '公历日期须为有效的 YYYY-MM-DD；每年重复可用 MM-DD' });
  }
});

export type ImportantDate = z.infer<typeof importantDateSchema>;

export function readImportantDate(content: string): ImportantDate | null {
  if (!content.trim().startsWith('{')) return null;
  try {
    const parsed = importantDateSchema.safeParse(JSON.parse(content));
    return parsed.success ? parsed.data : null;
  } catch (error) { if (error instanceof SyntaxError) return null; throw error; }
}

const DATE_SUBJECT = /生日(?!蛋糕|礼物|派对|聚会|快乐)|诞辰|出生日期|纪念日|重要日[子期]|\b(?:birthday|birth[ _]date|date[ _]of[ _]birth|anniversary)\b/i;
const DATE_KEY = /(?:^|[_:\-])(?:birthday|birth_date|date_of_birth|anniversary)(?:$|[_:\-])|生日|纪念日/i;
const PREFERENCE_KEY = /(?:^|[_:\-])(?:pref(?:erence)?|like|favorite|cake|gift|party)(?:$|[_:\-])/i;

/** Recognize date slots, not any preference that happens to mention birthdays. */
export function classifyMemoryCategory<Category extends string>(fact: { category: Category; factKey: string; content: string }): Category | 'important_date' {
  if (fact.category === 'important_date' || readImportantDate(fact.content)) return 'important_date';
  if (/^\s*\{[\s\S]*"calendar"\s*:/.test(fact.content)) return 'important_date';
  if (/(?:喜欢|爱吃|讨厌|偏好|like|prefer).{0,12}(?:生日蛋糕|birthday cake)/i.test(fact.content) && !/生日(?:是|在|日期)|出生日期|\bbirthday\s+(?:is|on)\b/i.test(fact.content)) return fact.category;
  if (DATE_KEY.test(fact.factKey) && !PREFERENCE_KEY.test(fact.factKey)) return 'important_date';
  if (DATE_SUBJECT.test(fact.content) && !/(?:生日|birthday)\s*(?:蛋糕|礼物|派对|cake|gift|party)/i.test(fact.content)) return 'important_date';
  return fact.category;
}

const factWriteSchema = z.object({
  factKey: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(12000),
  category: memoryCategorySchema.default('preference'),
  visibility: z.enum(['private', 'shareable']).default('private'),
  sourceRef: z.string().trim().min(1).max(1000).optional(),
});

/** All API and extraction writes use the same category and structured-date checks. */
export function normalizeMemoryFact(input: {
  factKey: string;
  content: string;
  category?: string;
  visibility?: 'private' | 'shareable';
  sourceRef?: string;
}): z.infer<typeof factWriteSchema> {
  const fact = factWriteSchema.parse(input);
  fact.category = classifyMemoryCategory(fact) as MemoryFactCategory;
  if (fact.category === 'important_date' && /^[\s]*[\[{]/.test(fact.content)) {
    let raw: unknown;
    try { raw = JSON.parse(fact.content); }
    catch { throw new Error('重要日期 JSON 格式无效'); }
    fact.content = JSON.stringify(importantDateSchema.parse(raw));
  }
  // Legacy prose remains intact, with no guessed date, calendar or reminder.
  return fact;
}

export function describeImportantDate(value: ImportantDate): string {
  const convention = { gregorian: '公历', lunar: '农历（待核对公历日期）', unknown: '历法待确认' }[value.calendar];
  return [value.title, value.person, value.date, convention, value.repeat === 'yearly' ? '每年' : '仅一次', value.timeZone, value.remind ? '允许主动关心' : '不主动提醒'].filter(Boolean).join(' · ');
}

export function importantDatePresentation<Category extends string>(fact: { category: Category; factKey: string; content: string }) {
  const category = classifyMemoryCategory(fact);
  const importantDate = category === 'important_date' ? readImportantDate(fact.content) : null;
  const needsConfirmation = category === 'important_date' && (!importantDate || importantDate.calendar !== 'gregorian');
  return { category, importantDate, needsConfirmation };
}

type DateFact = {
  readonly id: string;
  readonly factKey: string;
  readonly category: string;
  readonly content: string;
  readonly confidence: number;
  readonly status: string;
  readonly sourceRef?: string;
  readonly visibility?: 'private' | 'shareable';
};

export type UpcomingImportantDate = ImportantDate & {
  factId: string;
  factKey: string;
  sourceRef?: string;
  visibility: 'private' | 'shareable';
  occurrence: string;
  daysUntil: number;
};

export function upcomingImportantDates(facts: readonly DateFact[], now = new Date(), horizonDays = 30): UpcomingImportantDate[] {
  return facts.flatMap((fact) => {
    if (fact.status !== 'active' || fact.confidence < 0.8 || classifyMemoryCategory(fact) !== 'important_date') return [];
    const value = readImportantDate(fact.content);
    if (!value || !value.remind || value.calendar !== 'gregorian') return [];
    const parts = new Intl.DateTimeFormat('en', { timeZone: value.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const component = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
    const today = component('year') + '-' + component('month') + '-' + component('day');
    const todayMillis = Date.parse(today + 'T00:00:00Z');
    let occurrence = value.date;
    if (value.repeat === 'yearly') {
      const monthDay = value.date.slice(-5);
      let year = Math.max(Number(component('year')), value.date.length === 10 ? Number(value.date.slice(0, 4)) : 0);
      occurrence = year + '-' + monthDay;
      const lastYear = year + 8;
      while ((!validSolarDate(occurrence) || occurrence < today) && year < lastYear) {
        year += 1;
        occurrence = year + '-' + monthDay;
      }
    }
    const daysUntil = Math.round((Date.parse(occurrence + 'T00:00:00Z') - todayMillis) / 86_400_000);
    if (!validSolarDate(occurrence) || daysUntil < 0 || daysUntil > horizonDays || !Number.isFinite(daysUntil)) return [];
    return [{ ...value, factId: fact.id, factKey: fact.factKey, sourceRef: fact.sourceRef, visibility: fact.visibility ?? 'private', occurrence, daysUntil }];
  }).sort((left, right) => left.daysUntil - right.daysUntil || left.factKey.localeCompare(right.factKey));
}

export function importantDatesFingerprint(dates: readonly UpcomingImportantDate[]): string {
  const values = [...dates].sort((a, b) => a.factKey.localeCompare(b.factKey))
    .map((date) => ({ factId: date.factId, factKey: date.factKey, title: date.title, person: date.person,
      date: date.date, calendar: date.calendar, repeat: date.repeat, timeZone: date.timeZone,
      occurrence: date.occurrence, daysUntil: date.daysUntil, visibility: date.visibility, sourceRef: date.sourceRef }));
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24);
}

/** Old prose/mirrors cannot reintroduce dates into the proactive recall path. */
export function stripImportantDateText(text: string, facts: readonly Pick<DateFact, 'factKey' | 'category' | 'content'>[]): string {
  const dates = facts.filter((fact) => classifyMemoryCategory(fact) === 'important_date');
  const labels = dates.flatMap((fact) => {
    const date = readImportantDate(fact.content);
    return [fact.factKey, date?.title, date ? undefined : fact.content.trim()].filter((value): value is string => Boolean(value));
  });
  return text.split('\n').filter((line) => !DATE_SUBJECT.test(line) && !/"(?:calendar|timeZone|remind|repeat|date)"\s*:/.test(line) && !labels.some((label) => line.includes(label))).join('\n').trim();
}
