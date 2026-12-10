import { Cron } from 'croner';
import { asc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { initSchema } from '../db/bootstrap.js';
import { db } from '../db/index.js';
import { schedulerJobs, userWorkflows } from '../db/schema.js';

/**
 * Durable Agent Harness Scheduler (OpenClaw Cron+Heartbeat + Hermes Tick + BullMQ Lease).
 *
 * Why Croner alone was brittle:
 *  - Without explicit `{ timezone }`, container UTC caused `0 9 * * *` to fire at 17:00 CST.
 *  - A server deploy/restart near 09:00 silently skipped the run because Croner had no persisted
 *    `next_run_at` cursor in SQLite.
 *  - Transient failures never retried, and crashed runs could leave `workflow_runs` stuck.
 *
 * This harness persists every cron/heartbeat job in `scheduler_jobs`, drives due & misfire
 * execution on a single 20s durable tick with single-flight leases, retries transient failures
 * with bounded backoff (2m -> 5m), and periodically reaps orphaned running records.
 */

export type SchedulerJobKind = 'system_cron' | 'user_workflow' | 'heartbeat';

export type RegisteredHarnessJob = {
  id: string;
  kind: SchedulerJobKind;
  name: string;
  cronExpr: string;
  timezone: string;
  retryable?: boolean;
  misfireWindowMs?: number;
  execute: () => Promise<void>;
};

export type DueDecision = 'run_retry' | 'run_due' | 'skip_stale' | 'wait';

export const DEFAULT_MISFIRE_WINDOW_MS = 60 * 60_000;
export const TICK_INTERVAL_MS = 20_000;
const LEASE_DURATION_MS = 10 * 60_000;
const ORPHAN_REAP_EVERY_MS = 5 * 60_000;

const registered = new Map<string, RegisteredHarnessJob>();
const runningIds = new Set<string>();
const instanceId = `sched-${randomUUID().slice(0, 8)}`;

let tickTimer: ReturnType<typeof setInterval> | null = null;
let bootTimer: ReturnType<typeof setTimeout> | null = null;
let ticking = false;
let lastReapAt = 0;

export function resolveSchedulerTimezone(): string {
  return process.env.MUSE_TIMEZONE?.trim() || 'Asia/Shanghai';
}

export function computeNextRunAt(
  cronExpr: string,
  timezone = resolveSchedulerTimezone(),
  fromDate?: Date,
): string | null {
  if (!cronExpr.trim()) return null;
  try {
    const probe = new Cron(cronExpr, { paused: true, timezone });
    const next = probe.nextRun(fromDate) as Date | null;
    probe.stop();
    return next ? next.toISOString() : null;
  } catch {
    return null;
  }
}

export function evaluateDueJob(
  job: {
    enabled: boolean;
    nextRunAt?: string | null;
    retryAt?: string | null;
    misfireWindowMs?: number;
  },
  nowMs = Date.now(),
  defaultMisfireWindowMs = DEFAULT_MISFIRE_WINDOW_MS,
): DueDecision {
  if (!job.enabled) return 'wait';

  if (job.retryAt) {
    const retryMs = Date.parse(job.retryAt);
    if (Number.isFinite(retryMs) && retryMs <= nowMs) {
      return 'run_retry';
    }
  }

  if (!job.nextRunAt) return 'wait';
  const nextMs = Date.parse(job.nextRunAt);
  if (!Number.isFinite(nextMs) || nextMs > nowMs) return 'wait';

  const misfireWindowMs = job.misfireWindowMs ?? defaultMisfireWindowMs;
  return nowMs - nextMs <= misfireWindowMs ? 'run_due' : 'skip_stale';
}

export function computeRetryDelayMs(attempt: number): number | null {
  if (attempt === 1) return 2 * 60_000;
  if (attempt === 2) return 5 * 60_000;
  return null;
}

async function mirrorWorkflowNextRun(
  jobId: string,
  timezone: string,
  nextRunAt: string | null,
): Promise<void> {
  if (!jobId.startsWith('wf:')) return;
  const workflowId = jobId.slice(3);
  await db
    .update(userWorkflows)
    .set({ timezone, nextRunAt })
    .where(eq(userWorkflows.id, workflowId))
    .catch(() => undefined);
}

export async function registerHarnessJob(spec: RegisteredHarnessJob): Promise<string | null> {
  await initSchema();
  registered.set(spec.id, spec);

  const nowIso = new Date().toISOString();
  const existingRows = await db
    .select()
    .from(schedulerJobs)
    .where(eq(schedulerJobs.id, spec.id));
  const existing = existingRows[0];

  const scheduleUnchanged =
    existing &&
    existing.cronExpr === spec.cronExpr &&
    existing.timezone === spec.timezone &&
    Boolean(existing.nextRunAt);

  const nextRunAt = scheduleUnchanged
    ? existing.nextRunAt
    : computeNextRunAt(spec.cronExpr, spec.timezone);

  await db
    .insert(schedulerJobs)
    .values({
      id: spec.id,
      kind: spec.kind,
      name: spec.name,
      cronExpr: spec.cronExpr,
      timezone: spec.timezone,
      enabled: true,
      nextRunAt,
      lastRunAt: existing?.lastRunAt ?? null,
      lastStatus: existing?.lastStatus ?? null,
      lastError: existing?.lastError ?? null,
      consecutiveFailures: existing?.consecutiveFailures ?? 0,
      retryAt: scheduleUnchanged ? (existing?.retryAt ?? null) : null,
      leaseOwner: null,
      leaseUntil: null,
      updatedAt: nowIso,
    })
    .onConflictDoUpdate({
      target: schedulerJobs.id,
      set: {
        kind: spec.kind,
        name: spec.name,
        cronExpr: spec.cronExpr,
        timezone: spec.timezone,
        enabled: true,
        nextRunAt,
        retryAt: scheduleUnchanged ? (existing?.retryAt ?? null) : null,
        updatedAt: nowIso,
      },
    });

  await mirrorWorkflowNextRun(spec.id, spec.timezone, nextRunAt);
  return nextRunAt;
}

export async function disableHarnessJob(
  id: string,
  options: { remove?: boolean } = {},
): Promise<void> {
  registered.delete(id);
  await initSchema();
  if (options.remove) {
    await db.delete(schedulerJobs).where(eq(schedulerJobs.id, id));
    return;
  }
  await db
    .update(schedulerJobs)
    .set({
      enabled: false,
      retryAt: null,
      leaseOwner: null,
      leaseUntil: null,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schedulerJobs.id, id));
  await mirrorWorkflowNextRun(id, resolveSchedulerTimezone(), null);
}

export function registeredHarnessJobIds(): string[] {
  return [...registered.keys()];
}

async function runSingleJob(
  spec: RegisteredHarnessJob,
  decision: 'run_due' | 'run_retry',
  row: typeof schedulerJobs.$inferSelect,
  nowMs: number,
): Promise<void> {
  const nowIso = new Date(nowMs).toISOString();
  const nextFuture = computeNextRunAt(spec.cronExpr, spec.timezone, new Date(nowMs + 1000));

  runningIds.add(spec.id);
  try {
    // Advance nextRunAt & claim lease before running so a mid-run crash never re-triggers the same slot.
    await db
      .update(schedulerJobs)
      .set({
        ...(decision === 'run_due' ? { nextRunAt: nextFuture } : {}),
        retryAt: null,
        leaseOwner: instanceId,
        leaseUntil: nowMs + LEASE_DURATION_MS,
        lastStatus: 'running',
        updatedAt: nowIso,
      })
      .where(eq(schedulerJobs.id, spec.id));

    if (decision === 'run_due') {
      await mirrorWorkflowNextRun(spec.id, spec.timezone, nextFuture);
    }

    await spec.execute();

    await db
      .update(schedulerJobs)
      .set({
        lastRunAt: new Date().toISOString(),
        lastStatus: 'success',
        lastError: null,
        consecutiveFailures: 0,
        retryAt: null,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schedulerJobs.id, spec.id));
  } catch (error) {
    const failures = (row.consecutiveFailures ?? 0) + 1;
    const message = error instanceof Error ? error.message : String(error ?? 'job failed');
    const retryDelay = spec.retryable ? computeRetryDelayMs(failures) : null;
    const retryAt = retryDelay ? new Date(Date.now() + retryDelay).toISOString() : null;

    await db
      .update(schedulerJobs)
      .set({
        lastRunAt: new Date().toISOString(),
        lastStatus: 'failed',
        lastError: message.slice(0, 400),
        consecutiveFailures: failures,
        retryAt,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schedulerJobs.id, spec.id));

    console.warn(`[scheduler-harness] job ${spec.id} failed (${failures}): ${message}`);
  } finally {
    runningIds.delete(spec.id);
  }
}

export async function tickSchedulerHarness(nowMs = Date.now()): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    await initSchema();

    if (nowMs - lastReapAt >= ORPHAN_REAP_EVERY_MS) {
      lastReapAt = nowMs;
      void import('./workflowRunner.js')
        .then((mod) => mod.reapStuckWorkflowRuns(10 * 60_000))
        .catch(() => undefined);
    }

    const rows = await db
      .select()
      .from(schedulerJobs)
      .where(eq(schedulerJobs.enabled, true));

    for (const row of rows) {
      const spec = registered.get(row.id);
      if (!spec) continue;
      if (runningIds.has(spec.id)) continue;
      if (row.leaseUntil && row.leaseUntil > nowMs && row.leaseOwner === instanceId) continue;

      const decision = evaluateDueJob(
        {
          enabled: row.enabled,
          nextRunAt: row.nextRunAt,
          retryAt: row.retryAt,
          misfireWindowMs: spec.misfireWindowMs,
        },
        nowMs,
      );

      if (decision === 'skip_stale') {
        const nextFuture = computeNextRunAt(spec.cronExpr, spec.timezone, new Date(nowMs + 1000));
        await db
          .update(schedulerJobs)
          .set({
            nextRunAt: nextFuture,
            retryAt: null,
            lastStatus: 'skipped_stale',
            updatedAt: new Date(nowMs).toISOString(),
          })
          .where(eq(schedulerJobs.id, spec.id));
        await mirrorWorkflowNextRun(spec.id, spec.timezone, nextFuture);
        console.log(`[scheduler-harness] skipped stale miss for ${spec.id}, next=${nextFuture}`);
        continue;
      }

      if (decision === 'run_due' || decision === 'run_retry') {
        void runSingleJob(spec, decision, row, nowMs);
      }
    }
  } finally {
    ticking = false;
  }
}

export function startSchedulerHarnessLoop(): void {
  if (tickTimer) return;
  bootTimer = setTimeout(() => {
    void tickSchedulerHarness();
  }, 1500);
  bootTimer.unref?.();

  tickTimer = setInterval(() => {
    void tickSchedulerHarness();
  }, TICK_INTERVAL_MS);
  tickTimer.unref?.();
}

export function stopSchedulerHarnessLoop(): void {
  if (bootTimer) {
    clearTimeout(bootTimer);
    bootTimer = null;
  }
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  registered.clear();
  runningIds.clear();
}

export async function getSchedulerSnapshot() {
  await initSchema();
  const rows = await db.select().from(schedulerJobs).orderBy(asc(schedulerJobs.nextRunAt));
  return {
    timezone: resolveSchedulerTimezone(),
    tickIntervalMs: TICK_INTERVAL_MS,
    runningJobIds: [...runningIds],
    jobs: rows,
  };
}
