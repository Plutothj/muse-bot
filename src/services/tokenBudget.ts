import { eq, sql } from 'drizzle-orm';

import { db } from '../db/index.js';
import { dailyTokenUsage, userSettings } from '../db/schema.js';

/**
 * Daily spend ledger.
 *
 * When the day's estimated cost crosses the budget, background work (cron,
 * proactive reasoning, nightly tidy) pauses automatically. Foreground chat keeps
 * working — the user is present and can decide, whereas background jobs would
 * silently burn money.
 */

/** CNY per 1M tokens; overridable because provider pricing changes often. */
const INPUT_COST_PER_MTOK = Number(process.env.TOKEN_COST_INPUT_PER_MTOK ?? 4);
const OUTPUT_COST_PER_MTOK = Number(process.env.TOKEN_COST_OUTPUT_PER_MTOK ?? 16);

export const DAILY_BUDGET_CNY = Number(process.env.DAILY_BUDGET_CNY ?? 15);
export const PROACTIVE_BUDGET_RATIO = Math.min(
  1,
  Math.max(0.05, Number(process.env.PROACTIVE_BUDGET_RATIO ?? 0.3)),
);
export const PROACTIVE_DAILY_BUDGET_CNY = Number(
  process.env.PROACTIVE_DAILY_BUDGET_CNY ?? (DAILY_BUDGET_CNY * PROACTIVE_BUDGET_RATIO).toFixed(2),
);

function todayKey(): string {
  // Local date, because the budget resets when the user's day does.
  return new Date().toLocaleDateString('en-CA');
}

export function estimateTokenCostCny(usage: {
  inputTokens?: number;
  outputTokens?: number;
}): number {
  const inputTokens = Math.max(0, Math.round(usage.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(usage.outputTokens ?? 0));
  return (
    (inputTokens / 1_000_000) * INPUT_COST_PER_MTOK +
    (outputTokens / 1_000_000) * OUTPUT_COST_PER_MTOK
  );
}

export type UsageSnapshot = {
  dateKey: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  estimatedCostCny: number;
  proactiveCostCny: number;
  proactiveBudgetCny: number;
  proactivePaused: boolean;
  proactivePercentUsed: number;
  backgroundPaused: boolean;
  dailyBudgetCny: number;
  percentUsed: number;
};

export async function recordUsage(usage: {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  isProactive?: boolean;
}): Promise<UsageSnapshot> {
  const dateKey = todayKey();
  const inputTokens = Math.max(0, Math.round(usage.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(usage.outputTokens ?? 0));
  const cachedTokens = Math.max(0, Math.round(usage.cachedTokens ?? 0));
  const cost = estimateTokenCostCny({ inputTokens, outputTokens });
  const proactiveDelta = usage.isProactive ? cost : 0;
  const updatedAt = new Date().toISOString();

  await db
    .insert(dailyTokenUsage)
    .values({
      dateKey,
      inputTokens,
      outputTokens,
      cachedTokens,
      estimatedCostCny: cost,
      proactiveCostCny: proactiveDelta,
      backgroundPaused: false,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: dailyTokenUsage.dateKey,
      set: {
        inputTokens: sql`${dailyTokenUsage.inputTokens} + ${inputTokens}`,
        outputTokens: sql`${dailyTokenUsage.outputTokens} + ${outputTokens}`,
        cachedTokens: sql`${dailyTokenUsage.cachedTokens} + ${cachedTokens}`,
        estimatedCostCny: sql`${dailyTokenUsage.estimatedCostCny} + ${cost}`,
        proactiveCostCny: sql`${dailyTokenUsage.proactiveCostCny} + ${proactiveDelta}`,
        updatedAt,
      },
    });

  return readUsage();
}

/** Records Proactive Brain spend into both total usage and the separate proactive cap. */
export async function recordProactiveUsage(usage: {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}): Promise<{ snapshot: UsageSnapshot; costCny: number }> {
  const costCny = estimateTokenCostCny(usage);
  const snapshot = await recordUsage({ ...usage, isProactive: true });
  return { snapshot, costCny };
}

const DEFAULT_QUIET_HOURS = { enabled: true, start: '23:00', end: '07:30' };

export async function readDailyBudgetCny(userId = 'owner'): Promise<number> {
  try {
    const rows = await db
      .select({ dailyBudgetCny: userSettings.dailyBudgetCny })
      .from(userSettings)
      .where(eq(userSettings.userId, userId));
    const configured = rows[0]?.dailyBudgetCny;
    if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0.1) {
      return Number(configured.toFixed(2));
    }
  } catch {
    // Table may not exist in isolated unit tests; fall back to env default.
  }
  return DAILY_BUDGET_CNY;
}

export async function writeDailyBudgetCny(
  amountCny: number,
  userId = 'owner',
): Promise<UsageSnapshot> {
  if (!Number.isFinite(amountCny) || amountCny < 0.1 || amountCny > 100_000) {
    throw new Error('每日推理预算需在 ¥0.1 ~ ¥100,000 之间');
  }
  const normalized = Number(amountCny.toFixed(2));
  const updatedAt = new Date().toISOString();
  await db
    .insert(userSettings)
    .values({
      userId,
      proactivity: 'balanced',
      quietHours: DEFAULT_QUIET_HOURS,
      dailyBudgetCny: normalized,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: userSettings.userId,
      set: { dailyBudgetCny: normalized, updatedAt },
    });
  return readUsage();
}

export async function readUsage(): Promise<UsageSnapshot> {
  const dateKey = todayKey();
  const [rows, dailyBudgetCny] = await Promise.all([
    db.select().from(dailyTokenUsage).where(eq(dailyTokenUsage.dateKey, dateKey)),
    readDailyBudgetCny(),
  ]);

  const row = rows[0];
  const estimatedCostCny = row?.estimatedCostCny ?? 0;
  const proactiveCostCny = row?.proactiveCostCny ?? 0;
  const proactiveBudgetCny = Number((dailyBudgetCny * PROACTIVE_BUDGET_RATIO).toFixed(2));
  const overBudget = estimatedCostCny >= dailyBudgetCny;
  const proactivePaused = overBudget || proactiveCostCny >= proactiveBudgetCny;

  // Sync the persisted pause flag in both directions so raising the budget
  // mid-day immediately resumes background jobs.
  if (row && Boolean(row.backgroundPaused) !== overBudget) {
    await db
      .update(dailyTokenUsage)
      .set({ backgroundPaused: overBudget, updatedAt: new Date().toISOString() })
      .where(eq(dailyTokenUsage.dateKey, dateKey));
  }

  return {
    dateKey,
    inputTokens: row?.inputTokens ?? 0,
    outputTokens: row?.outputTokens ?? 0,
    cachedTokens: row?.cachedTokens ?? 0,
    estimatedCostCny,
    proactiveCostCny,
    proactiveBudgetCny,
    proactivePaused,
    proactivePercentUsed: Math.min(
      100,
      Math.round((proactiveCostCny / Math.max(0.01, proactiveBudgetCny)) * 100),
    ),
    backgroundPaused: overBudget,
    dailyBudgetCny,
    percentUsed: Math.min(100, Math.round((estimatedCostCny / Math.max(0.01, dailyBudgetCny)) * 100)),
  };
}

/**
 * Gate for background work. Kept synchronous-signature-friendly by returning a
 * promise; callers await it at the entry of cron jobs and proactive delivery.
 */
export async function isBackgroundBudgetPaused(): Promise<boolean> {
  const usage = await readUsage();
  return usage.backgroundPaused;
}

/**
 * Independent gate for Proactive Brain spend (default 30% of DAILY_BUDGET_CNY)
 * so autonomous background perception can never starve foreground conversations.
 */
export async function isProactiveBudgetPaused(): Promise<boolean> {
  const usage = await readUsage();
  return usage.proactivePaused;
}

/**
 * Extracts usage from a Mastra `step-finish` chunk.
 *
 * IMPORTANT: `output.usage` is *this step's* usage, but on a multi-step run
 * every step re-sends the whole conversation, so summing per-step usage
 * double-counts history and blows the per-run budget within a couple of
 * steps (a 3-step turn reported >50k input and got aborted mid-answer).
 *
 * `payload.totalUsage` / `payload.output.steps` carry the running total for
 * the turn, which is the number that should be compared against the budget.
 * The returned `isCumulative` flag tells the caller whether to add or replace.
 */
export function usageFromChunk(chunk: unknown): {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** True when the values are the turn total, not a per-step delta. */
  isCumulative: boolean;
} {
  const payload = (chunk as { payload?: Record<string, unknown> })?.payload ?? {};
  const output = (payload.output ?? {}) as Record<string, unknown>;

  // Prefer the turn total when the runtime provides it.
  const total = (payload.totalUsage ?? output.totalUsage) as Record<string, unknown> | undefined;
  const source = total ?? ((output.usage ?? payload.usage ?? {}) as Record<string, unknown>);

  const readNumber = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : 0);

  return {
    inputTokens: readNumber(source.inputTokens ?? source.promptTokens),
    outputTokens: readNumber(source.outputTokens ?? source.completionTokens),
    cachedTokens: readNumber(
      source.cachedInputTokens ?? (source as { cachedTokens?: number }).cachedTokens,
    ),
    isCumulative: Boolean(total),
  };
}
