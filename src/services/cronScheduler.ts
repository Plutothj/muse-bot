import { Cron } from 'croner';

import { listWorkflows } from '../storage/workflows.js';
import { upsertFeed } from '../storage/spaces.js';
import { getLiveSnapshot } from './liveContext.js';
import { getRainOutlook } from './weather.js';
import { runWorkflow } from './workflowRunner.js';
import { pushToClients } from './serverPush.js';
import { isBackgroundBudgetPaused } from './tokenBudget.js';
import { rebuildMemoryMirrors } from './memoryRetriever.js';
import { crystallizeSkills } from './skillCrystallizer.js';

/**
 * Background scheduler.
 *
 * Three fixed jobs (morning brief, evening recap, nightly memory tidy) plus one
 * hot-reloadable job per enabled user workflow. Cron expressions are local time;
 * CATCH_UP keeps a missed run from silently vanishing on a restart.
 */

type NamedJob = { name: string; job: Cron };

const jobs: NamedJob[] = [];
const workflowJobs = new Map<string, Cron>();
let memoryCache = '';

function track(name: string, job: Cron): void {
  jobs.push({ name, job });
}

function isSchedulerEnabled(): boolean {
  return process.env.MUSE_CRON_ENABLED !== 'false';
}

async function morningBrief(): Promise<void> {
  if (await isBackgroundBudgetPaused()) {
    console.log('[cron] morning brief skipped: daily budget reached');
    return;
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
  pushToClients({
    type: 'thread_message',
    threadId: 'main',
    messageId: id,
    parts: [{ type: 'data-feed-updated', data: { feedId: id, kind: 'morning' } }],
    createdAt: new Date().toISOString(),
  });
  console.log('[cron] morning brief written');
}

async function eveningRecap(): Promise<void> {
  if (await isBackgroundBudgetPaused()) {
    console.log('[cron] evening recap skipped: daily budget reached');
    return;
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
  console.log('[cron] evening recap written');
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
    const timezone = process.env.MUSE_TIMEZONE ?? 'Asia/Shanghai';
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

/** Re-registers one cron job per enabled workflow. Safe to call repeatedly. */
export async function syncWorkflowSchedules(): Promise<void> {
  if (!isSchedulerEnabled()) return;

  const workflows = await listWorkflows();
  const enabledCronIds = new Set<string>();

  for (const workflow of workflows) {
    if (!workflow.enabled || workflow.trigger.type !== 'cron') continue;
    const expr = workflow.trigger.cronExpr;
    if (!expr) continue;
    enabledCronIds.add(workflow.id);

    const existing = workflowJobs.get(workflow.id);
    // Reload if the expression changed; Croner exposes the source pattern.
    if (existing && existing.getPattern() === expr) continue;
    existing?.stop();

    try {
      const job = new Cron(expr, { name: `workflow:${workflow.id}`, protect: true }, () => {
        void runWorkflow({ workflowId: workflow.id, reason: 'cron' }).catch((error) =>
          console.warn(`[cron] workflow ${workflow.id} failed`, error),
        );
      });
      workflowJobs.set(workflow.id, job);
      console.log(`[cron] workflow ${workflow.name} scheduled: ${expr}`);
    } catch (error) {
      console.warn(`[cron] invalid cron expression for ${workflow.id}: ${expr}`, error);
    }
  }

  for (const [id, job] of workflowJobs) {
    if (enabledCronIds.has(id)) continue;
    job.stop();
    workflowJobs.delete(id);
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
  if (jobs.length > 0) return;

  const timezone = process.env.MUSE_TIMEZONE;

  track('morning-brief', new Cron('0 8 * * *', { timezone, protect: true }, () => void morningBrief()));
  track('evening-recap', new Cron('30 21 * * *', { timezone, protect: true }, () => void eveningRecap()));
  track('memory-tidy', new Cron('0 3 * * *', { timezone, protect: true }, () => void nightlyMemoryTidy()));

  await syncWorkflowSchedules();
  // Deferred notices blocked by a meeting/drive/quiet hours are retried every
  // 10 minutes. The drain re-runs the full Silence Gate, so a still-blocked
  // context simply keeps waiting rather than forcing a delivery.
  track(
    'deferred-drain',
    new Cron('*/10 * * * *', { timezone, protect: true }, () => void drainDeferred()),
  );
  console.log(
    '[cron] scheduler started (08:00 brief, 21:30 recap, 03:00 memory tidy, deferred retry every 10m)',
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
  for (const { job } of jobs) job.stop();
  jobs.length = 0;
  for (const job of workflowJobs.values()) job.stop();
  workflowJobs.clear();
}

export function scheduledJobNames(): string[] {
  return jobs.map((entry) => entry.name);
}
