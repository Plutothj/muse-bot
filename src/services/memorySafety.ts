import { z } from 'zod';

import type { MemoryCandidate } from '../types/memory.js';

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
          .enum(['identity', 'preference', 'relationship', 'habit', 'project'])
          .describe('identity=身份/常住地, preference=偏好, relationship=人际关系, habit=作息习惯, project=当前项目'),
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

/** Drops anything that looks like a credential before it reaches the database. */
export function sanitizeExtraction(input: MemoryExtraction): MemoryExtraction {
  return {
    ...input,
    facts: input.facts.filter((fact) => !containsSecret(fact.content)),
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
