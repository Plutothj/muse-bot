import { eq, sql } from 'drizzle-orm';

import { db } from '../db/index.js';
import { dailyTokenUsage } from '../db/schema.js';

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

export async function readUsage(): Promise<UsageSnapshot> {
  const dateKey = todayKey();
  const rows = await db
    .select()
    .from(dailyTokenUsage)
    .where(eq(dailyTokenUsage.dateKey, dateKey));

  const row = rows[0];
  const estimatedCostCny = row?.estimatedCostCny ?? 0;
  const proactiveCostCny = row?.proactiveCostCny ?? 0;
  const overBudget = estimatedCostCny >= DAILY_BUDGET_CNY;
  const proactivePaused = overBudget || proactiveCostCny >= PROACTIVE_DAILY_BUDGET_CNY;

  // Persist the pause flag the first time we cross the line so the console can
  // show "paused at X" even after a restart.
  if (row && overBudget && !row.backgroundPaused) {
    await db
      .update(dailyTokenUsage)
      .set({ backgroundPaused: true, updatedAt: new Date().toISOString() })
      .where(eq(dailyTokenUsage.dateKey, dateKey));
  }

  return {
    dateKey,
    inputTokens: row?.inputTokens ?? 0,
    outputTokens: row?.outputTokens ?? 0,
    cachedTokens: row?.cachedTokens ?? 0,
    estimatedCostCny,
    proactiveCostCny,
    proactiveBudgetCny: PROACTIVE_DAILY_BUDGET_CNY,
    proactivePaused,
    proactivePercentUsed: Math.min(
      100,
      Math.round((proactiveCostCny / Math.max(0.01, PROACTIVE_DAILY_BUDGET_CNY)) * 100),
    ),
    backgroundPaused: overBudget,
    dailyBudgetCny: DAILY_BUDGET_CNY,
    percentUsed: Math.min(100, Math.round((estimatedCostCny / DAILY_BUDGET_CNY) * 100)),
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
