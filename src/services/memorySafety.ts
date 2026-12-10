import { z } from 'zod';

import type { MemoryCandidate } from '../types/memory.js';
import { normalizeMemoryFact, readImportantDate } from './importantDates.js';

/**
 * Deterministic secret filter.
 *
 * Memory extraction is the one place where a model reading user text could
 * persist a credential, so it is filtered by regex *before* anything is stored.
 * This must stay deterministic — no model judgement involved.
 */
const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  // Matches "密码: xxx", "password = xxx" and the Chinese phrasing "密码是 xxx"
  // / "密码为 xxx" — the copula form was the most common real-world wording and
  // the separator-only pattern let it through.
  { name: 'password', re: /(密码|password|passwd|pwd)\s*(?:[:：=]|是|为|is)?\s*\S{4,}/i },
  { name: 'otp', re: /\b\d{4,8}\b\s*(是|为)?\s*(验证码|otp|verification code)/i },
  { name: 'otp2', re: /(验证码|otp)\s*[:：=]?\s*\d{4,8}/i },
  { name: 'bank_card', re: /\b(?:\d[ -]?){16,19}\b/ },
  { name: 'id_card', re: /\b\d{17}[\dXx]\b/ },
  { name: 'api_key', re: /\b(sk|pk|ghp|AKIA)[-_A-Za-z0-9]{12,}\b/ },
  { name: 'private_key', re: /BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/ },
];

export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.re.test(text));
}

export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern.re, '[已过滤]');
  return out;
}

/** Zod schema handed to the model for structured extraction. */
export const memoryExtractionSchema = z.object({
  facts: z
    .array(
      z.object({
        category: z
          .enum(['identity', 'preference', 'relationship', 'important_date', 'habit', 'project'])
          .describe('identity=身份/常住地, preference=偏好, relationship=人际关系, important_date=生日/纪念日/重要日期, habit=作息习惯, project=当前项目'),
        factKey: z
          .string()
          .describe('稳定的语义槽位键，snake_case，如 home_city / coffee_pref / commute_mode'),
        content: z.string().describe('一句简洁的中文陈述'),
        confidence: z
          .number()
          .min(0)
          .max(1)
          .describe('用户亲口说=1.0，模型推断=0.6，传感器推测=0.5'),
        visibility: z
          .enum(['private', 'shareable'])
          .describe('涉及隐私或可对外透露的区分'),
      }),
    )
    .default([]),
  forget: z
    .array(z.object({ factKey: z.string(), reason: z.string().optional() }))
    .default([])
    .describe('用户明确要求忘记的内容，只允许按 factKey 删除'),
  episode: z
    .object({
      summary: z.string(),
      category: z.enum(['task', 'event', 'health', 'finance', 'chat_summary']),
      importance: z.number().min(1).max(5),
    })
    .nullable()
    .default(null)
    .describe('本轮是否值得记一条短期情景记忆；琐碎对话返回 null'),
});

export type MemoryExtraction = z.infer<typeof memoryExtractionSchema>;

/** Validate model facts at the same boundary as user edits, then require date evidence. */
export function sanitizeExtraction(input: MemoryExtraction, context?: {
  userText: string;
  timeZone: string;
  existingFacts: readonly { factKey: string; content: string }[];
}): MemoryExtraction {
  const facts = input.facts.flatMap((candidate) => {
    if (containsSecret(candidate.content) || containsSecret(candidate.factKey)) return [];
    try {
      const fact = { ...candidate, ...normalizeMemoryFact(candidate) };
      if (fact.category !== 'important_date') return [fact];
      fact.visibility = 'private';
      if (!context) return [fact];
      const text = context.userText;
      const value = readImportantDate(fact.content);
      const previous = readImportantDate(context.existingFacts.find((item) => item.factKey === fact.factKey)?.content ?? '');
      const optOut = /(?:不要|不用|不想|别|停止|关闭).{0,12}(?:提醒|主动|关心)|(?:do not|don't|stop).{0,15}remind/i.test(text);
      const optIn = /(?:开启|打开|恢复|重新|继续|请|要).{0,8}提醒|(?:please|start).{0,12}remind/i.test(text) && !optOut;
      if (optOut && previous) {
        fact.content = JSON.stringify({ ...previous, remind: false });
        return [fact];
      }
      // An age, another person's unrelated statement, or the assistant's reply is not a birthday source.
      const dateSignal = /生日(?!蛋糕|礼物|派对|快乐)|纪念日|重要日[子期]|公历|阳历|农历|阴历|\b(?:birthday|anniversary|lunar|gregorian)\b/i.test(text);
      if (!dateSignal && !(value && text.includes(value.title) && /\d{1,4}[-/月]\d{1,2}/.test(text))) return [];
      if (/(?:^|_)birthday_self(?:_|$)|(?:^|_)self_birthday(?:_|$)/i.test(fact.factKey) && !/我的?生日|\bmy birthday\b/i.test(text)) return [];
      if (!value) return [fact]; // Prose is explicitly pending, never a computed date.
      value.timeZone = context.timeZone;
      if (optOut || (previous && !previous.remind && !optIn)) value.remind = false;
      const lunar = /农历|阴历|闰.{0,3}月|\blunar\b/i.test(text);
      const solar = /公历|阳历|国历|\bgregorian\b|\b\d{4}-\d{2}-\d{2}\b/i.test(text);
      if (lunar) {
        value.calendar = 'lunar';
        value.date = text.slice(0, 60); // Preserve the stated lunar notation; never convert it.
      } else if (value.calendar === 'gregorian') {
        const [month, day] = value.date.slice(-5).split('-').map(Number);
        const monthDay = value.date.slice(-5);
        const chinese = new RegExp(`0?${month}月\\s*0?${day}(?:日|号|\\b)`);
        const numeric = new RegExp(`(?:^|[^0-9])${monthDay}(?:[^0-9]|$)`);
        const grounded = numeric.test(text) || chinese.test(text);
        const year = value.date.length === 10 ? value.date.slice(0, 4) : undefined;
        if (!grounded || (year && !text.includes(year))) {
          value.calendar = 'unknown';
          value.date = text.slice(0, 60);
        } else if (!solar) {
          value.calendar = 'unknown';
        }
      } else if (value.calendar === 'lunar' || value.calendar === 'unknown') {
        value.calendar = 'unknown';
        value.date = text.slice(0, 60);
      }
      fact.content = JSON.stringify(value);
      return [fact];
    } catch { return []; } // Invalid dates must not poison the rest of a valid extraction.
  });
  return {
    ...input,
    facts,
    forget: input.forget.filter((request) => !containsSecret(request.factKey) && (!context || /忘掉|忘记|删除|删掉|别再提|不要再提|\b(?:forget|delete)\b/i.test(context.userText))),
    episode: input.episode && !containsSecret(input.episode.summary) ? input.episode : null,
  };
}

export function toCandidates(input: MemoryExtraction): MemoryCandidate[] {
  return input.facts.map((fact) => ({
    category: fact.category,
    factKey: fact.factKey,
    content: fact.content,
    confidence: fact.confidence,
    visibility: fact.visibility,
  }));
}
