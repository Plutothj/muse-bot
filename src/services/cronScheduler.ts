import { Cron } from 'croner';

import { listWorkflows } from '../storage/workflows.js';
import { upsertFeed } from '../storage/spaces.js';
import { getLiveSnapshot } from './liveContext.js';
import { getRainOutlook } from './weather.js';
import { runWorkflow } from './workflowRunner.js';
import { deliverToUser } from '../ws/deviceHub.js';
import { isBackgroundBudgetPaused } from './tokenBudget.js';
import { rebuildMemoryMirrors } from './memoryRetriever.js';
import { crystallizeSkills } from './skillCrystallizer.js';
import { runProactiveBrain } from './proactiveBrainRunner.js';
import {
  computeNextRunAt,
  disableHarnessJob,
  getSchedulerSnapshot,
  registeredHarnessJobIds,
  registerHarnessJob,
  resolveSchedulerTimezone,
  startSchedulerHarnessLoop,
  stopSchedulerHarnessLoop,
} from './schedulerHarness.js';

/** Last calendar event checked by the pre-event patrol so we only wake once per event. */
let lastPreEventKey = '';

/**
 * Background scheduler backed by the durable `schedulerHarness`.
 *
 * All system crons, heartbeats, and enabled user workflows are registered with an
 * explicit local timezone (default `Asia/Shanghai`), persisted `next_run_at`
 * cursors, single-flight DB leases, misfire catch-up (60m window), and bounded
 * retry backoff so restarts never silently swallow scheduled runs.
 */

let schedulerStarted = false;
let memoryCache = '';

function isSchedulerEnabled(): boolean {
  return process.env.MUSE_CRON_ENABLED !== 'false';
}

async function morningBrief(): Promise<void> {
  if (await isBackgroundBudgetPaused()) {
    console.log('[cron] morning brief skipped: daily budget reached');
    return;
  }
  try {
    const brainRes = await runProactiveBrain({ kind: 'morning_brief' });
    if (!brainRes.skipped && brainRes.outcome !== 'fallback_error') {
      console.log(`[cron] morning brief handled by Proactive Brain (${brainRes.outcome})`);
      return;
    }
  } catch (error) {
    console.warn('[cron] brain morning brief failed, using deterministic fallback', error);
  }

  const snapshot = getLiveSnapshot();
  const city = snapshot?.location?.city ?? '本地';
  const bullets: string[] = [
    `今天在${city}，${snapshot?.calendarHint?.nextEventTitle ? `首个日程：${snapshot.calendarHint.nextEventTitle}` : '暂无日程提醒'}`,
  ];

  try {
    const rain = await getRainOutlook({ city, hours: 12, threshold: 55 });
    if (rain) bullets.push(rain.summary);
  } catch (error) {
    console.warn('[cron] morning weather failed', error);
  }
  if (snapshot?.motion?.todaySteps !== undefined) {
    bullets.push(`昨日步数 ${snapshot.motion.todaySteps}，久坐 ${snapshot.motion.sedentaryMinutes ?? 0} 分钟`);
  }

  const id = `feed-morning-${new Date().toISOString().slice(0, 10)}`;
  await upsertFeed({
    id,
    title: '早安简报',
    editionLabel: `早安简报 · ${new Date().toLocaleDateString('zh-CN')}`,
    summaryBullets: bullets,
  });
  const preview = bullets.join(' · ').slice(0, 140);
  await deliverToUser(
    {
      type: 'thread_message',
      threadId: 'main',
      messageId: id,
      parts: [
        {
          type: 'data-feed-updated',
          data: { feedId: id, kind: 'morning_brief', title: '早安简报', body: preview, notify: true },
        },
      ],
      createdAt: new Date().toISOString(),
    },
    {
      title: '早安简报已送达',
      body: preview,
      data: { kind: 'briefing', feedId: id },
      identifier: `briefing-${id}`,
    },
  );
  console.log('[cron] morning brief written & notified (fallback)');
}

async function eveningRecap(): Promise<void> {
  if (await isBackgroundBudgetPaused()) {
    console.log('[cron] evening recap skipped: daily budget reached');
    return;
  }
  try {
    const brainRes = await runProactiveBrain({ kind: 'evening_recap' });
    if (!brainRes.skipped && brainRes.outcome !== 'fallback_error') {
      console.log(`[cron] evening recap handled by Proactive Brain (${brainRes.outcome})`);
      return;
    }
  } catch (error) {
    console.warn('[cron] brain evening recap failed, using deterministic fallback', error);
  }

  const snapshot = getLiveSnapshot();
  const bullets = [
    `今日步数 ${snapshot?.motion?.todaySteps ?? 0}`,
    `连续久坐 ${snapshot?.motion?.sedentaryMinutes ?? 0} 分钟`,
  ];
  if (snapshot?.health?.lastNightSleepHours) {
    bullets.push(`昨晚睡眠 ${snapshot.health.lastNightSleepHours} 小时`);
  }
  const id = `feed-evening-${new Date().toISOString().slice(0, 10)}`;
  await upsertFeed({
    id,
    title: '晚安复盘',
    editionLabel: `晚安复盘 · ${new Date().toLocaleDateString('zh-CN')}`,
    summaryBullets: bullets,
  });
  const preview = bullets.join(' · ').slice(0, 140);
  await deliverToUser(
    {
      type: 'thread_message',
      threadId: 'main',
      messageId: id,
      parts: [
        {
          type: 'data-feed-updated',
          data: { feedId: id, kind: 'evening_recap', title: '晚安复盘', body: preview, notify: true },
        },
      ],
      createdAt: new Date().toISOString(),
    },
    {
      title: '晚安复盘已送达',
      body: preview,
      data: { kind: 'briefing', feedId: id },
      identifier: `briefing-${id}`,
    },
  );
  console.log('[cron] evening recap written & notified (fallback)');
}

/**
 * Low-frequency daytime smart patrol (~every 90-120 min during waking hours).
 * Short-circuits with ZERO LLM cost inside `runProactiveBrain` when no atomic
 * facts have changed since the last wakeup.
 */
async function smartPatrol(): Promise<void> {
  try {
    const res = await runProactiveBrain({
      kind: 'patrol',
      label: `日间巡检 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`,
    });
    if (!res.skipped) {
      console.log(`[cron] smart patrol settled: ${res.outcome}`);
    }
  } catch (error) {
    console.warn('[cron] smart patrol failed', error);
  }
}

/**
 * Pre-event calendar window check (every 15 min, zero LLM cost unless an event
 * is actually 25-45 minutes away and hasn't been evaluated yet).
 */
async function preEventWindowCheck(): Promise<void> {
  const snap = getLiveSnapshot();
  const title = snap?.calendarHint?.nextEventTitle?.trim();
  const startIso = snap?.calendarHint?.nextEventStartAt;
  if (!title || !startIso) return;

  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) return;
  const minsAway = Math.round((startMs - Date.now()) / 60_000);
  if (minsAway < 20 || minsAway > 45) return;

  const eventKey = `${title}@${startIso}`;
  if (lastPreEventKey === eventKey) return;
  lastPreEventKey = eventKey;

  try {
    const res = await runProactiveBrain({
      kind: 'pre_event',
      eventTitle: title,
      startsInMinutes: minsAway,
      eventStartAt: startIso,
    });
    console.log(`[cron] pre-event check (${title}, ${minsAway}m) -> ${res.outcome}`);
  } catch (error) {
    console.warn('[cron] pre-event brain check failed', error);
  }
}

async function nightlyMemoryTidy(): Promise<void> {
  if (await isBackgroundBudgetPaused()) {
    console.log('[cron] nightly memory tidy skipped: daily budget reached');
    return;
  }
  try {
    const { mastra } = await import('../mastra/index.js');
    const agent = mastra.getAgent('museAgent');
    const snapshot = getLiveSnapshot();
    const result = await agent.generate(
      [
        '请把今天值得长期记住的用户偏好与事实浓缩成 5 条以内要点，供未来的长期记忆使用。',
        '不要重复明显的临时状态（如当前电量），只保留稳定偏好、重要承诺和反复出现的生活规律。',
        `当前上下文：${JSON.stringify({
          place: snapshot?.location?.placeName,
          activity: snapshot?.motion?.currentActivity,
          sleep: snapshot?.health?.lastNightSleepHours,
        })}`,
      ].join('\n'),
      { memory: { thread: 'memory-tidy', resource: 'owner' } } as never,
    );
    memoryCache = String(result.text ?? '').trim();

    // Refresh the user-editable mirrors and mine repeated behaviours into
    // candidate skills, both of which run after the summary is produced.
    await rebuildMemoryMirrors();
    const crystal = await crystallizeSkills();
    // Drop expired trivia (L1: importance <= 2 ages out after 7 days). The
    // helper existed but had no caller, so episodes accumulated forever.
    const { purgeExpiredEpisodes } = await import('../storage/memory.js');
    const purged = await purgeExpiredEpisodes();
    // Mark undo entries past their window so the activity console stops
    // offering a button that can only fail.
    const { expireStaleAudits } = await import('./rollbackEngine.js');
    const expired = await expireStaleAudits();
    // Repair the fact vector index: rows written while the embedding provider
    // was down, plus everything created before semantic recall existed, would
    // otherwise never become searchable.
    const { backfillFactVectors } = await import('./factRecall.js');
    const vectors = await backfillFactVectors();
    console.log(
      `[cron] nightly memory tidy done (new skill candidates: ${crystal.created}, purged episodes: ${purged}, expired audits: ${expired}, fact vectors: ${vectors.indexed})`,
    );
  } catch (error) {
    console.warn('[cron] nightly memory tidy failed', error);
  }
}

export function latestMemorySummary(): string {
  return memoryCache;
}

/**
 * Minimum interval a user workflow may run at (spec §1 防线 4). A `* * * * *`
 * automation would fire every minute all day and burn the budget, so anything
 * faster than 15 minutes is rejected at enable time.
 */
export const MIN_WORKFLOW_INTERVAL_MINUTES = 15;

/**
 * Validates a cron expression and reports the gap between consecutive runs
 * along with the next scheduled run time. `null` means the expression cannot
 * be parsed at all.
 */
export function inspectCronExpression(
  expr: string,
): { intervalMinutes: number; nextRunAt: string } | null {
  if (!expr.trim()) return null;
  try {
    const timezone = resolveSchedulerTimezone();
    const probe = new Cron(expr, { paused: true, timezone });
    const runs = probe.nextRuns(2) as Date[];
    probe.stop();
    if (runs.length < 2 || !runs[0] || !runs[1]) return null;
    return {
      intervalMinutes: (runs[1].getTime() - runs[0].getTime()) / 60_000,
      nextRunAt: runs[0].toISOString(),
    };
  } catch {
    return null;
  }
}

/** Re-registers enabled user workflows inside the durable harness scheduler. Safe to call repeatedly. */
export async function syncWorkflowSchedules(): Promise<void> {
  if (!isSchedulerEnabled()) return;

  const timezone = resolveSchedulerTimezone();
  const workflows = await listWorkflows();
  const enabledJobIds = new Set<string>();

  for (const workflow of workflows) {
    if (!workflow.enabled || workflow.trigger.type !== 'cron') continue;
    const expr = workflow.trigger.cronExpr;
    if (!expr) continue;
    const jobId = `wf:${workflow.id}`;

    if (!computeNextRunAt(expr, timezone)) {
      console.warn(`[cron] invalid cron expression for ${workflow.id}: ${expr}`);
      continue;
    }

    enabledJobIds.add(jobId);
    const nextRunAt = await registerHarnessJob({
      id: jobId,
      kind: 'user_workflow',
      name: workflow.name,
      cronExpr: expr,
      timezone,
      retryable: true,
      misfireWindowMs: 60 * 60_000,
      execute: async () => {
        const res = await runWorkflow({ workflowId: workflow.id, reason: 'cron' });
        if (res.status === 'failed') {
          const errLog = [...res.logs].reverse().find((entry) => entry.level === 'error')?.message;
          throw new Error(errLog || `自动化「${workflow.name}」执行失败`);
        }
      },
    });
    console.log(`[cron] workflow ${workflow.name} scheduled (${timezone}): ${expr} -> next ${nextRunAt}`);
  }

  for (const jobId of registeredHarnessJobIds()) {
    if (!jobId.startsWith('wf:') || enabledJobIds.has(jobId)) continue;
    await disableHarnessJob(jobId);
  }
}

/** Runs workflows whose trigger is a context event. */
/**
 * Evaluates a workflow's optional condition against the event payload.
 *
 * Conditions are a small, deliberate subset so they stay predictable:
 *   "batteryLevel < 0.2"   numeric comparison
 *   "city == 上海"         string equality
 *   "placeTag != home"     string inequality
 *   "isCharging == true"   boolean
 *
 * Anything unparseable evaluates false and logs — silently firing a workflow on
 * a typo is worse than not firing it.
 */
export function matchesCondition(
  condition: string | undefined,
  payload: Record<string, unknown>,
): boolean {
  if (!condition?.trim()) return true;
  const match = condition.match(/^\s*([A-Za-z0-9_.]+)\s*(<=|>=|==|!=|<|>)\s*(.+?)\s*$/);
  if (!match) {
    console.warn(`[cron] unparseable workflow condition: ${condition}`);
    return false;
  }
  const [, rawPath, operator, rawExpected] = match;
  const actual = rawPath
    .split('.')
    .reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as never)[key] : undefined), payload);
  const expectedLiteral = rawExpected.replace(/^['"]|['"]$/g, '');
  const expectedNumber = Number(expectedLiteral);

  if (operator === '==' || operator === '!=') {
    const equal =
      typeof actual === 'boolean'
        ? String(actual) === expectedLiteral.toLowerCase()
        : !Number.isNaN(expectedNumber) && typeof actual === 'number'
          ? actual === expectedNumber
          : String(actual ?? '') === expectedLiteral;
    return operator === '==' ? equal : !equal;
  }

  const left = Number(actual);
  const right = Number(expectedLiteral);
  if (Number.isNaN(left) || Number.isNaN(right)) return false;
  switch (operator) {
    case '<':
      return left < right;
    case '>':
      return left > right;
    case '<=':
      return left <= right;
    case '>=':
      return left >= right;
    default:
      return false;
  }
}

export async function triggerEventWorkflows(eventType: string, payload: Record<string, unknown>): Promise<void> {
  const workflows = await listWorkflows();
  for (const workflow of workflows) {
    if (!workflow.enabled || workflow.trigger.type !== 'context_event') continue;
    if (workflow.trigger.eventType !== eventType) continue;
    // `condition` used to be ignored entirely, so "只在我到家时" fired on every
    // geofence event including leaving.
    if (!matchesCondition(workflow.trigger.condition, payload)) {
      console.log(`[cron] workflow ${workflow.name} skipped: condition not met`);
      continue;
    }
    void runWorkflow({ workflowId: workflow.id, reason: 'event' }).catch((error) =>
      console.warn(`[cron] event workflow ${workflow.id} failed`, error),
    );
    console.log(`[cron] workflow ${workflow.name} triggered by ${eventType}`, payload);
  }
}

export async function startScheduler(): Promise<void> {
  if (!isSchedulerEnabled()) {
    console.log('[cron] scheduler disabled via MUSE_CRON_ENABLED=false');
    return;
  }
  if (schedulerStarted) return;
  schedulerStarted = true;

  const timezone = resolveSchedulerTimezone();

  await Promise.all([
    registerHarnessJob({
      id: 'sys:morning-brief',
      kind: 'system_cron',
      name: '早安简报',
      cronExpr: '0 8 * * *',
      timezone,
      retryable: true,
      misfireWindowMs: 60 * 60_000,
      execute: morningBrief,
    }),
    registerHarnessJob({
      id: 'sys:evening-recap',
      kind: 'system_cron',
      name: '晚安复盘',
      cronExpr: '30 21 * * *',
      timezone,
      retryable: true,
      misfireWindowMs: 60 * 60_000,
      execute: eveningRecap,
    }),
    registerHarnessJob({
      id: 'sys:memory-tidy',
      kind: 'system_cron',
      name: '夜间记忆整理',
      cronExpr: '0 3 * * *',
      timezone,
      retryable: false,
      misfireWindowMs: 30 * 60_000,
      execute: nightlyMemoryTidy,
    }),
    registerHarnessJob({
      id: 'sys:brain-smart-patrol',
      kind: 'heartbeat',
      name: '日间感知巡检',
      cronExpr: '30 9,11,13,15,17,19 * * *',
      timezone,
      retryable: false,
      misfireWindowMs: 25 * 60_000,
      execute: smartPatrol,
    }),
    registerHarnessJob({
      id: 'sys:brain-pre-event',
      kind: 'heartbeat',
      name: '会前窗口检查',
      cronExpr: '*/15 * * * *',
      timezone,
      retryable: false,
      misfireWindowMs: 10 * 60_000,
      execute: preEventWindowCheck,
    }),
    registerHarnessJob({
      id: 'sys:deferred-drain',
      kind: 'heartbeat',
      name: '延迟通知重试',
      cronExpr: '*/10 * * * *',
      timezone,
      retryable: false,
      misfireWindowMs: 8 * 60_000,
      execute: drainDeferred,
    }),
    // Autonomous Proactive Butler: wakes every 30 min during daytime
    // (07:00–22:30) and decides on its own whether anything is worth a push.
    // No user-facing automation card is involved.
    registerHarnessJob({
      id: 'sys:proactive-butler',
      kind: 'heartbeat',
      name: '自主巡检管家',
      cronExpr: '0,30 7-22 * * *',
      timezone,
      retryable: false,
      misfireWindowMs: 25 * 60_000,
      execute: async () => {
        const { runProactiveButlerTick } = await import('./proactiveButler.js');
        const res = await runProactiveButlerTick({ reason: 'cron_30m' });
        if (res.ran) console.log('[cron] proactive-butler tick:', res.summary);
        else console.log('[cron] proactive-butler skipped:', res.skippedReason);
      },
    }),
  ]);

  await syncWorkflowSchedules();
  startSchedulerHarnessLoop();

  console.log(
    `[cron] harness scheduler started (${timezone}, 20s durable tick, catch-up=60m, backoff=2m/5m)`,
  );
}

async function drainDeferred(): Promise<void> {
  try {
    const { drainDeferredNotices } = await import('./proactiveDelivery.js');
    const result = await drainDeferredNotices();
    if (result.delivered > 0) {
      console.log(`[cron] deferred notices delivered: ${result.delivered}`);
    }
  } catch (error) {
    console.warn('[cron] deferred drain failed', error);
  }
}

export function stopScheduler(): void {
  schedulerStarted = false;
  stopSchedulerHarnessLoop();
}

export function scheduledJobNames(): string[] {
  return registeredHarnessJobIds().map((id) => id.replace(/^sys:/, ''));
}

export { getSchedulerSnapshot };
