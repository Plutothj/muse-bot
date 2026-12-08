import { and, desc, eq, ne } from 'drizzle-orm';

import { db } from '../db/index.js';
import { goals } from '../db/schema.js';

/**
 * Goal formatting for the prompt.
 *
 * Injected as `<active_goals>`; without this the model always saw
 * "暂无进行中的目标" even when the drawer had live goals, so it would never
 * push progress or reference the plan it had agreed to.
 */
export async function activeGoalsSummary(limit = 5): Promise<string> {
  try {
    const rows = await db
      .select()
      .from(goals)
      .where(and(ne(goals.status, 'completed'), ne(goals.status, 'archived')))
      .orderBy(desc(goals.updatedAt))
      .limit(limit);

    if (rows.length === 0) return '暂无进行中的目标';

    return rows
      .map((goal) => {
        const steps = (goal.steps ?? []) as Array<{ text: string; done: boolean }>;
        const done = steps.filter((step) => step.done).length;
        const nextStep = steps.find((step) => !step.done)?.text;
        const parts = [
          `- ${goal.title}（${goal.progress}%${steps.length > 0 ? ` · ${done}/${steps.length} 步` : ''}${
            goal.status === 'needs_input' ? ' · 等待用户确认' : ''
          }）`,
        ];
        if (goal.scheduleLabel) parts.push(`节奏：${goal.scheduleLabel}`);
        if (nextStep) parts.push(`下一步：${nextStep}`);
        return parts.join('，');
      })
      .join('\n');
  } catch (error) {
    console.warn('[goals] summary failed', error);
    return '暂无进行中的目标';
  }
}

/** Raw rows for callers that need the structured list. */
export async function activeGoals(limit = 20) {
  return db
    .select()
    .from(goals)
    .where(ne(goals.status, 'completed'))
    .orderBy(desc(goals.updatedAt))
    .limit(limit);
}

export async function goalById(id: string) {
  const rows = await db.select().from(goals).where(eq(goals.id, id));
  return rows[0] ?? null;
}
