import { randomUUID } from 'node:crypto';

/**
 * Active run registry: one AbortController per in-flight agent run.
 *
 * Two reasons this exists rather than relying on the request's own signal:
 *  1. the user can hit "stop" from the phone (WS or HTTP) even after the HTTP
 *     response has already been switched to a stream;
 *  2. a runaway run must be killable by budget or timeout, not only by turn end.
 */

export type RunTier = 'fast' | 'standard' | 'heavy' | 'android';

export type ActiveRun = {
  runId: string;
  threadId: string;
  controller: AbortController;
  startedAt: number;
  tokensUsed: number;
  maxTokens: number;
  timeoutMs: number;
  tier: RunTier;
  /** Short human label, shown in the activity console. */
  label?: string;
};

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Per-turn budgets: step ceiling / wall clock / token ceiling.
 *
 * Each user message starts a fresh run with its own step budget (not shared
 * across conversation history). `RunLoopGuard` already breaks duplicate calls
 * and error streaks, so these limits stay generous enough for multi-tool
 * research, memory updates, and step-by-step Android UI automation.
 * Override via `MUSE_MAX_STEPS_{FAST,STANDARD,HEAVY,ANDROID}` if needed.
 */
export const TIER_LIMITS: Record<RunTier, { maxSteps: number; timeoutMs: number; maxTokens: number }> = {
  fast: {
    maxSteps: envPositiveInt('MUSE_MAX_STEPS_FAST', 12),
    timeoutMs: 60_000,
    maxTokens: 50_000,
  },
  standard: {
    maxSteps: envPositiveInt('MUSE_MAX_STEPS_STANDARD', 25),
    timeoutMs: 150_000,
    maxTokens: 120_000,
  },
  heavy: {
    maxSteps: envPositiveInt('MUSE_MAX_STEPS_HEAVY', 40),
    timeoutMs: 300_000,
    maxTokens: 250_000,
  },
  android: {
    maxSteps: envPositiveInt('MUSE_MAX_STEPS_ANDROID', 45),
    timeoutMs: 300_000,
    maxTokens: 250_000,
  },
};

const activeRuns = new Map<string, ActiveRun>();
const runTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function registerRun(input: {
  runId?: string;
  threadId: string;
  tier?: RunTier;
  label?: string;
  timeoutMs?: number;
  maxTokens?: number;
}): ActiveRun {
  const runId = input.runId ?? `run-${randomUUID()}`;
  const tier = input.tier ?? 'standard';
  const limits = TIER_LIMITS[tier];
  const timeoutMs = input.timeoutMs ?? limits.timeoutMs;
  const controller = new AbortController();

  const timer = setTimeout(() => {
    controller.abort(new Error('RUN_TIMEOUT'));
  }, timeoutMs);
  timer.unref?.();
  runTimers.set(runId, timer);
  controller.signal.addEventListener('abort', () => { clearTimeout(timer); runTimers.delete(runId); }, { once: true });

  const entry: ActiveRun = {
    runId,
    threadId: input.threadId,
    controller,
    startedAt: Date.now(),
    tokensUsed: 0,
    maxTokens: input.maxTokens ?? limits.maxTokens,
    timeoutMs,
    tier,
    label: input.label,
  };
  activeRuns.set(runId, entry);
  return entry;
}

export function getRun(runId: string): ActiveRun | undefined {
  return activeRuns.get(runId);
}

export function abortRun(runId: string, reason = 'USER_ABORTED'): boolean {
  const run = activeRuns.get(runId);
  if (!run) return false;
  run.controller.abort(new Error(reason));
  activeRuns.delete(runId);
  return true;
}

export function finishRun(runId: string): void {
  clearTimeout(runTimers.get(runId));
  runTimers.delete(runId);
  activeRuns.delete(runId);
}

/**
 * Records token usage for a run and reports whether it blew its ceiling.
 *
 * `cumulative` must be true when `tokens` is the turn total reported by the
 * runtime. Adding a running total on top of the previous total double-counts
 * every step's history replay, which aborted healthy runs mid-answer.
 */
export function accountTokens(
  runId: string,
  tokens: number,
  options: { cumulative?: boolean } = {},
): { exceeded: boolean; used: number } {
  const run = activeRuns.get(runId);
  if (!run) return { exceeded: false, used: 0 };
  const value = Math.max(0, Math.round(tokens));
  run.tokensUsed = options.cumulative ? value : run.tokensUsed + value;
  if (run.tokensUsed > run.maxTokens) {
    run.controller.abort(new Error('TOKEN_BUDGET_EXCEEDED'));
    activeRuns.delete(runId);
    return { exceeded: true, used: run.tokensUsed };
  }
  return { exceeded: false, used: run.tokensUsed };
}

/** Cancels every run of a thread (used when a thread is deleted). */
export function abortThreadRuns(threadId: string, reason = 'THREAD_CLOSED'): number {
  let aborted = 0;
  for (const [runId, run] of activeRuns) {
    if (run.threadId !== threadId) continue;
    run.controller.abort(new Error(reason));
    activeRuns.delete(runId);
    aborted += 1;
  }
  return aborted;
}

export function listActiveRuns(): Array<
  Omit<ActiveRun, 'controller'> & { elapsedMs: number }
> {
  return [...activeRuns.values()].map(({ controller: _controller, ...run }) => ({
    ...run,
    elapsedMs: Date.now() - run.startedAt,
  }));
}

export function activeRunCount(): number {
  return activeRuns.size;
}
