import { and, desc, eq, gt } from 'drizzle-orm';

import { db } from '../db/index.js';
import { executionTraces, userSkills } from '../db/schema.js';
import type { ExecutionTrace, UserSkill, UserSkillStatus } from '../types/audit.js';
import { upsertIdea } from '../storage/spaces.js';

/**
 * Skill crystallization.
 *
 * Repeated multi-step behaviours become candidate skills overnight. Nothing is
 * activated automatically: a candidate shows up in Ideas with a 🧬 badge, and
 * only the user's tap promotes it to an active `/command`.
 */

function toSkill(row: typeof userSkills.$inferSelect): UserSkill {
  return {
    id: row.id,
    slug: row.slug,
    slashCommand: row.slashCommand,
    name: row.name,
    description: row.description,
    triggerHints: (row.triggerHints ?? []) as string[],
    instructionsMd: row.instructionsMd,
    requiredTools: (row.requiredTools ?? []) as string[],
    status: row.status as UserSkillStatus,
    version: row.version,
    usageCount: row.usageCount,
    updatedAt: row.updatedAt,
  };
}

/** Records a completed multi-step run for later pattern mining. */
export async function recordTrace(input: {
  threadId: string;
  intentSummary: string;
  toolSequence: string[];
  hadUserCorrection?: boolean;
}): Promise<ExecutionTrace | null> {
  // Single-tool turns are not habits; only chains are worth mining.
  if (input.toolSequence.length < 1) return null;

  const id = `trace-${crypto.randomUUID()}`;
  const createdAt = new Date().toISOString();
  await db.insert(executionTraces).values({
    id,
    threadId: input.threadId,
    intentSummary: input.intentSummary.slice(0, 200),
    toolSequence: input.toolSequence,
    stepCount: input.toolSequence.length,
    hadUserCorrection: Boolean(input.hadUserCorrection),
    createdAt,
  });

  return {
    id,
    threadId: input.threadId,
    intentSummary: input.intentSummary,
    toolSequence: input.toolSequence,
    stepCount: input.toolSequence.length,
    hadUserCorrection: Boolean(input.hadUserCorrection),
    createdAt,
  };
}

export async function listTraces(limit = 200): Promise<ExecutionTrace[]> {
  const rows = await db
    .select()
    .from(executionTraces)
    .orderBy(desc(executionTraces.createdAt))
    .limit(limit);
  return rows.map((row) => ({
    id: row.id,
    threadId: row.threadId,
    intentSummary: row.intentSummary,
    toolSequence: (row.toolSequence ?? []) as string[],
    stepCount: row.stepCount,
    hadUserCorrection: row.hadUserCorrection,
    createdAt: row.createdAt,
  }));
}

export async function listSkills(status?: UserSkillStatus): Promise<UserSkill[]> {
  const rows = status
    ? await db.select().from(userSkills).where(eq(userSkills.status, status)).orderBy(desc(userSkills.updatedAt))
    : await db.select().from(userSkills).orderBy(desc(userSkills.updatedAt));
  return rows.map(toSkill);
}

export async function getSkill(id: string): Promise<UserSkill | null> {
  const rows = await db.select().from(userSkills).where(eq(userSkills.id, id));
  return rows[0] ? toSkill(rows[0]) : null;
}

export async function getSkillByCommand(command: string): Promise<UserSkill | null> {
  const normalized = command.startsWith('/') ? command : `/${command}`;
  const rows = await db.select().from(userSkills).where(eq(userSkills.slashCommand, normalized));
  return rows[0] ? toSkill(rows[0]) : null;
}

export async function promoteSkill(id: string): Promise<UserSkill | null> {
  await db
    .update(userSkills)
    .set({ status: 'active', updatedAt: new Date().toISOString() })
    .where(eq(userSkills.id, id));
  return getSkill(id);
}

export async function disableSkill(id: string, status: UserSkillStatus = 'disabled'): Promise<UserSkill | null> {
  await db
    .update(userSkills)
    .set({ status, updatedAt: new Date().toISOString() })
    .where(eq(userSkills.id, id));
  return getSkill(id);
}

export async function touchSkillUsage(id: string): Promise<void> {
  const current = await getSkill(id);
  if (!current) return;
  await db
    .update(userSkills)
    .set({ usageCount: current.usageCount + 1, updatedAt: new Date().toISOString() })
    .where(eq(userSkills.id, id));
}

/**
 * Self-revision: the user corrected how a skill should run, so the instructions
 * get a new version. The note is appended rather than replacing the body so the
 * original steps are never lost.
 */
export async function reviseSkill(input: {
  id: string;
  note: string;
}): Promise<UserSkill | null> {
  const skill = await getSkill(input.id);
  if (!skill) return null;
  const version = skill.version + 1;
  const instructions = `${skill.instructionsMd}\n\n## 用户补充（v${version}）\n- ${input.note}`;
  await db
    .update(userSkills)
    .set({ instructionsMd: instructions, version, updatedAt: new Date().toISOString() })
    .where(eq(userSkills.id, input.id));
  return getSkill(input.id);
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'skill'
  );
}

/**
 * Groups recent traces by tool sequence; a chain seen 3+ times that is not yet
 * a skill becomes a candidate plus an Ideas card.
 */
export async function crystallizeSkills(): Promise<{ created: number; candidates: UserSkill[] }> {
  const cutoff = new Date(Date.now() - 30 * 864e5).toISOString();
  const traces = await db
    .select()
    .from(executionTraces)
    .where(gt(executionTraces.createdAt, cutoff))
    .orderBy(desc(executionTraces.createdAt));

  // Key by the tool chain: the same sequence is the same habit regardless of wording.
  const groups = new Map<string, { sequence: string[]; intents: string[]; count: number }>();
  for (const trace of traces) {
    const sequence = (trace.toolSequence ?? []) as string[];
    if (sequence.length < 2) continue;
    const key = sequence.join('>');
    const group = groups.get(key) ?? { sequence, intents: [], count: 0 };
    group.count += 1;
    group.intents.push(trace.intentSummary);
    groups.set(key, group);
  }

  const existing = await db.select().from(userSkills);
  const knownChains = new Set(existing.map((skill) => (skill.requiredTools ?? []).join('>')));

  const candidates: UserSkill[] = [];
  for (const [key, group] of groups) {
    if (group.count < 3) continue;
    if (knownChains.has(key)) continue;

    const representative = group.intents[0] ?? '多步骤任务';
    const name = representative.slice(0, 24);
    const id = `skill-${crypto.randomUUID()}`;
    const slashCommand = `/${slugify(name)}`;
    const updatedAt = new Date().toISOString();

    const instructionsMd = [
      `# ${name}`,
      '',
      '## 标准步骤',
      ...group.sequence.map((tool, index) => `${index + 1}. 调用 \`${tool}\``),
      '',
      '## 注意',
      '- 涉及对外发送或删除的步骤必须先调用 request_user_approval。',
      `- 该流程由近 30 天 ${group.count} 次相似操作沉淀而来。`,
    ].join('\n');

    await db
      .insert(userSkills)
      .values({
        id,
        slug: slugify(name),
        slashCommand,
        name,
        description: `近 30 天出现 ${group.count} 次的多步骤流程`,
        triggerHints: group.intents.slice(0, 3),
        instructionsMd,
        requiredTools: group.sequence,
        status: 'candidate',
        version: 1,
        usageCount: 0,
        updatedAt,
      })
      .onConflictDoNothing();

    const skill = await getSkill(id);
    if (!skill) continue;
    candidates.push(skill);

    // The Ideas card is the actual prompt to the user; the skill stays dormant
    // until they act on it.
    await upsertIdea({
      id: `idea-skill-${id}`,
      title: `🧬 技能进化：${name}`,
      description: `我发现你最近 ${group.count} 次都是「${representative}」。要不要把它固化成一键技能 ${slashCommand}？`,
      category: 'productivity',
      isDaily: false,
      contextHint: `重复工具链：${group.sequence.join(' → ')}`,
      promptToRun: `启用技能 ${slashCommand}`,
    });
  }

  return { created: candidates.length, candidates };
}

/** Storefront for the composer's `/` overlay. */
export async function activeSkills(): Promise<UserSkill[]> {
  const rows = await db
    .select()
    .from(userSkills)
    .where(and(eq(userSkills.status, 'active')))
    .orderBy(desc(userSkills.usageCount), desc(userSkills.updatedAt));
  return rows.map(toSkill);
}
