import { createHash } from 'node:crypto';
import { desc, eq, ne } from 'drizzle-orm';

import { db } from '../db/index.js';
import { chatMessages, contextEvents } from '../db/schema.js';
import { listIdeas } from '../storage/spaces.js';
import { listFacts } from '../storage/memory.js';
import { upcomingImportantDates, importantDatesFingerprint, stripImportantDateText, type UpcomingImportantDate } from './importantDates.js';
import type { ContextEventEnvelope, LiveContextSnapshot } from '../types/context.js';
import { activeGoals, activeGoalsSummary } from './goalContext.js';
import { getLiveSnapshot } from './liveContext.js';
import { retrieveMemory } from './memoryRetriever.js';
import { isQuietHours } from './proactiveEngine.js';
import { readProactivity, type ProactivitySettings } from './proactiveSettings.js';
import {
  listBrainRuns,
  readDailyBudget,
  summarizeProactivePreferences,
  type BrainRunRecord,
  type DailyBudgetState,
} from './proactiveState.js';

/**
 * Pure objective world-state assembler for the Proactive Perception Brain.
 *
 * Supplies ONLY raw atomic facts, recent trajectory, memory, active goals,
 * budget, and user feedback preferences — NEVER hardcoded scenario combos or
 * prescriptive "if X and Y then remind Z" rules.
 */

export type BrainTrigger =
  | { kind: 'event'; event: ContextEventEnvelope }
  | { kind: 'patrol'; label: string }
  | { kind: 'pre_event'; eventTitle: string; startsInMinutes: number; eventStartAt: string }
  | { kind: 'morning_brief' }
  | { kind: 'evening_recap' }
  | { kind: 'manual_probe'; note?: string };

export type AtomicWorldState = {
  trigger: BrainTrigger;
  triggerSummary: string;
  nowIso: string;
  localTimeText: string;
  timeOfDay: 'morning' | 'midday' | 'afternoon' | 'evening' | 'late_night';
  settings: ProactivitySettings;
  inQuietHours: boolean;
  budget: DailyBudgetState;
  snapshot: LiveContextSnapshot | null;
  recentEvents: Array<{ kind: string; occurredAt: string; payload: Record<string, unknown> }>;
  activeGoalsText: string;
  activeGoalsList: Array<{ id: string; title: string; progress: number; nextStep?: string }>;
  activeIdeasList: Array<{ id: string; title: string; category: string }>;
  memoryStatic: string;
  memoryDynamic: string;
  importantDates: UpcomingImportantDate[];
  recentBrainRuns: BrainRunRecord[];
  userPreferences: string;
  /** Latest user-typed chat message across threads; null until the first conversation. */
  lastUserMessageAt: string | null;
  /** Minutes since the user last spoke in Muse; null when there is no record yet. */
  silenceMinutes: number | null;
  fingerprint: string;
};

function describeTimeOfDay(hour: number): AtomicWorldState['timeOfDay'] {
  if (hour >= 6 && hour < 11) return 'morning';
  if (hour >= 11 && hour < 14) return 'midday';
  if (hour >= 14 && hour < 18) return 'afternoon';
  if (hour >= 18 && hour < 23) return 'evening';
  return 'late_night';
}

function formatLocalTime(now: Date, timeZone?: string): { text: string; hour: number } {
  const tz = timeZone || 'Asia/Shanghai';
  try {
    const formatter = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(now);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const hour = Number(get('hour')) || now.getHours();
    return {
      text: `${get('year')}-${get('month')}-${get('day')} ${get('weekday')} ${get('hour')}:${get('minute')} (${tz})`,
      hour,
    };
  } catch {
    return { text: now.toISOString(), hour: now.getHours() };
  }
}

export function describeTrigger(trigger: BrainTrigger): string {
  switch (trigger.kind) {
    case 'event': {
      const payloadKeys = Object.entries(trigger.event.payload ?? {})
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .slice(0, 5)
        .map(([k, v]) => `${k}=${typeof v === 'string' ? v.slice(0, 48) : JSON.stringify(v)}`)
        .join(', ');
      return `实时原子事件 ${trigger.event.type}${payloadKeys ? ` (${payloadKeys})` : ''}`;
    }
    case 'patrol':
      return `定时巡检：${trigger.label}`;
    case 'pre_event':
      return `日程临近：${trigger.eventTitle}（约 ${trigger.startsInMinutes} 分钟后开始）`;
    case 'morning_brief':
      return '晨间简报时段（整合今日天气、日程、目标、未读重要事务）';
    case 'evening_recap':
      return '晚间复盘时段（整合今日步数/节奏、已完成与待续事项、明日预告）';
    case 'manual_probe':
      return `用户手动唤醒测试${trigger.note ? `：${trigger.note}` : ''}`;
  }
}

/**
 * Computes a stable fingerprint over the meaningful atomic facts so routine
 * patrols can short-circuit with zero LLM cost when nothing changed.
 */
export function computeWorldFingerprint(input: {
  snapshot: LiveContextSnapshot | null;
  recentEventId?: string;
  goalSummaryHash: string;
  ideaCount: number;
  upcomingBucket?: string;
  patrolBucket?: string;
  importantDates?: readonly UpcomingImportantDate[];
}): string {
  const s = input.snapshot;
  const latBucket = s?.location?.lat !== undefined ? s.location.lat.toFixed(3) : '';
  const lngBucket = s?.location?.lng !== undefined ? s.location.lng.toFixed(3) : '';
  const batteryBucket =
    s?.device?.batteryLevel !== undefined ? Math.floor(s.device.batteryLevel * 10) : '';
  const basis = {
    city: s?.location?.city ?? '',
    placeTag: s?.location?.placeTag ?? '',
    placeName: s?.location?.placeName ?? '',
    latBucket,
    lngBucket,
    activity: s?.motion?.currentActivity ?? '',
    sedentaryBucket: Math.floor((s?.motion?.sedentaryMinutes ?? 0) / 30),
    batteryBucket,
    charging: Boolean(s?.device?.isCharging),
    audio: s?.device?.audioOutput ?? '',
    inCall: Boolean(s?.device?.call?.inCall),
    inMeeting: Boolean(s?.calendarHint?.isInMeetingNow),
    nextEvent: s?.calendarHint?.nextEventTitle ?? '',
    nextEventAt: s?.calendarHint?.nextEventStartAt ?? '',
    sleep: s?.health?.lastNightSleepHours ?? null,
    noticesCount: s?.localSignals?.recentNotices?.length ?? 0,
    latestNoticeAt: s?.localSignals?.recentNotices?.[0]?.postedAt ?? '',
    missedCallsCount: s?.localSignals?.missedCalls?.length ?? 0,
    latestMissedAt: s?.localSignals?.missedCalls?.[0]?.at ?? '',
    sharesCount: s?.localSignals?.recentShares?.length ?? 0,
    latestShareAt: s?.localSignals?.recentShares?.[0]?.at ?? '',
    recentEventId: input.recentEventId ?? '',
    goalSummaryHash: input.goalSummaryHash,
    ideaCount: input.ideaCount,
    upcomingBucket: input.upcomingBucket ?? '',
    // Patrol slots get their own bucket (local hour + silence window): without
    // it a static world at home makes every later patrol a no-delta skip, so
    // the brain never re-evaluates — including "we haven't talked in hours".
    patrolBucket: input.patrolBucket ?? '',
    importantDates: importantDatesFingerprint(input.importantDates ?? []),
  };
  return createHash('sha256').update(JSON.stringify(basis)).digest('hex').slice(0, 16);
}

function buildSemanticRecallQuery(trigger: BrainTrigger, snapshot: LiveContextSnapshot | null): string {
  const tokens: string[] = [];
  if (trigger.kind === 'event') {
    tokens.push(trigger.event.type);
    for (const value of Object.values(trigger.event.payload ?? {})) {
      if (typeof value === 'string' && value.trim()) tokens.push(value.trim().slice(0, 40));
    }
  } else if (trigger.kind === 'pre_event') {
    tokens.push(trigger.eventTitle);
  } else if (trigger.kind === 'morning_brief') {
    tokens.push('早晨 通勤 天气 日程 习惯 目标');
  } else if (trigger.kind === 'evening_recap') {
    tokens.push('晚间 复盘 睡眠 习惯 明日计划');
  }

  if (snapshot?.location?.placeName) tokens.push(snapshot.location.placeName);
  if (snapshot?.location?.placeTag && snapshot.location.placeTag !== 'unknown') {
    tokens.push(snapshot.location.placeTag);
  }
  if (snapshot?.calendarHint?.nextEventTitle) tokens.push(snapshot.calendarHint.nextEventTitle);
  for (const notice of snapshot?.localSignals?.recentNotices?.slice(0, 3) ?? []) {
    if (notice.title) tokens.push(notice.title);
    if (notice.merchant) tokens.push(notice.merchant);
  }
  for (const share of snapshot?.localSignals?.recentShares?.slice(0, 2) ?? []) {
    tokens.push(share.label);
  }

  return tokens.filter(Boolean).join(' ').slice(0, 220);
}

export async function buildAtomicWorldState(trigger: BrainTrigger): Promise<AtomicWorldState> {
  const now = new Date();
  const snapshot = getLiveSnapshot();
  const query = buildSemanticRecallQuery(trigger, snapshot);

  const [
    settings,
    budget,
    recentEventRows,
    goalsText,
    goalRows,
    ideaRows,
    memory,
    recentRuns,
    preferences,
    dateFacts,
  ] = await Promise.all([
    readProactivity(),
    readDailyBudget(now),
    db
      .select()
      .from(contextEvents)
      .where(ne(contextEvents.kind, 'heartbeat.periodic'))
      .orderBy(desc(contextEvents.occurredAt))
      .limit(8),
    activeGoalsSummary(6),
    activeGoals(6),
    listIdeas('active'),
    retrieveMemory({ query, city: snapshot?.location?.city, purpose: 'proactive' }),
    listBrainRuns(12),
    summarizeProactivePreferences(30),
    Promise.all([listFacts(), listFacts({ status: 'deleted' }), listFacts({ status: 'superseded' })]).then((groups) => groups.flat()),
  ]);
  const importantDates = upcomingImportantDates(dateFacts, now);

  const { text: localTimeText, hour } = formatLocalTime(now, snapshot?.timezone);
  const timeOfDay = describeTimeOfDay(hour);
  const inQuietHours = isQuietHours(settings.quietHours, now);

  const activeGoalsList = goalRows.map((g) => {
    const steps = (g.steps ?? []) as Array<{ id: string; text: string; done: boolean }>;
    return {
      id: g.id,
      title: g.title,
      progress: g.progress,
      nextStep: steps.find((s) => !s.done)?.text,
    };
  });

  const activeIdeasList = ideaRows.slice(0, 8).map((i) => ({
    id: i.id,
    title: i.title,
    category: i.category,
  }));

  const recentEvents = recentEventRows.map((row) => ({
    kind: row.kind,
    occurredAt: row.occurredAt,
    payload: (row.payload ?? {}) as Record<string, unknown>,
  }));

  const [lastUserRows] = await Promise.all([
    db
      .select({ createdAt: chatMessages.createdAt })
      .from(chatMessages)
      .where(eq(chatMessages.role, 'user'))
      .orderBy(desc(chatMessages.createdAt))
      .limit(1),
  ]);
  const lastUserMessageAt = lastUserRows[0]?.createdAt ?? null;
  const lastAtMs = lastUserMessageAt ? Date.parse(lastUserMessageAt) : NaN;
  const silenceMinutes = Number.isFinite(lastAtMs)
    ? Math.max(0, Math.floor((now.getTime() - lastAtMs) / 60000))
    : null;

  const goalSummaryHash = activeGoalsList.map((g) => `${g.id}:${g.progress}`).join('|');
  const upcomingBucket =
    trigger.kind === 'pre_event'
      ? `${trigger.eventTitle}@${trigger.eventStartAt}`
      : trigger.kind === 'morning_brief' || trigger.kind === 'evening_recap'
        ? `${trigger.kind}:${now.toLocaleDateString('en-CA')}`
        : undefined;

  const patrolBucket =
    trigger.kind === 'patrol'
      ? `patrol:${now.toLocaleDateString('en-CA')}:${hour}:silence${silenceMinutes === null ? 'none' : Math.floor(silenceMinutes / 120)}`
      : undefined;
  const fingerprint = computeWorldFingerprint({
    snapshot,
    recentEventId: recentEventRows[0]?.eventId,
    goalSummaryHash,
    ideaCount: activeIdeasList.length,
    upcomingBucket,
    patrolBucket,
    importantDates,
  });

  return {
    trigger,
    triggerSummary: describeTrigger(trigger),
    nowIso: now.toISOString(),
    localTimeText,
    timeOfDay,
    settings,
    inQuietHours,
    budget,
    snapshot,
    recentEvents,
    activeGoalsText: goalsText,
    activeGoalsList,
    activeIdeasList,
    memoryStatic: memory.staticText,
    memoryDynamic: memory.dynamicText,
    importantDates,
    recentBrainRuns: recentRuns.map((run) => ({
      ...run, title: stripImportantDateText(run.title ?? '', dateFacts), reasoning: stripImportantDateText(run.reasoning, dateFacts),
    })),
    userPreferences: stripImportantDateText(preferences, dateFacts),
    lastUserMessageAt,
    silenceMinutes,
    fingerprint,
  };
}

export async function importantDateContextIsCurrent(dates: readonly UpcomingImportantDate[], now = new Date()): Promise<boolean> {
  return importantDatesFingerprint(dates) === importantDatesFingerprint(upcomingImportantDates(await listFacts(), now));
}

/** Formats the atomic world state into a clean, structured prompt for the Brain. */
export function formatWorldStatePrompt(world: AtomicWorldState): string {
  const s = world.snapshot;
  const sections: string[] = [];

  sections.push(
    `<wakeup_trigger>\n类型: ${world.trigger.kind}\n摘要: ${world.triggerSummary}\n当前本地时间: ${world.localTimeText} (时段: ${world.timeOfDay})\n</wakeup_trigger>`,
  );

  sections.push(
    `<budget_and_boundaries>\n主动程度档位: ${world.settings.level}\n免打扰时段: ${
      world.settings.quietHours.enabled
        ? `${world.settings.quietHours.start}–${world.settings.quietHours.end}（当前${world.inQuietHours ? '处于免打扰中' : '非免打扰'}）`
        : '未开启'
    }\n今日打扰预算: 已用 ${world.budget.interruptions}/${world.budget.limit} 次\n今日主动建议审批额度: 已用 ${world.budget.proactiveDraftApprovals}/${world.budget.draftApprovalLimit} 次\n</budget_and_boundaries>`,
  );

  const silenceText =
    world.silenceMinutes === null
      ? '尚无用户发言记录（从未在 Muse 里说过话）'
      : world.silenceMinutes < 60
        ? `${world.silenceMinutes} 分钟前`
        : `${(world.silenceMinutes / 60).toFixed(1)} 小时前`;
  sections.push(
    `<conversation_rhythm>\n用户最近一次在 Muse 里发言: ${world.lastUserMessageAt ?? '无记录'}（距今 ${silenceText}）\n</conversation_rhythm>`,
  );

  if (s) {
    const locParts = [
      s.location?.city && `城市=${s.location.city}`,
      s.location?.district && `区=${s.location.district}`,
      s.location?.placeName && `地点=${s.location.placeName}`,
      s.location?.placeTag && s.location.placeTag !== 'unknown' && `标签=${s.location.placeTag}`,
      s.location?.lat !== undefined &&
        s.location?.lng !== undefined &&
        `坐标=(${s.location.lat.toFixed(4)}, ${s.location.lng.toFixed(4)})`,
      s.location?.isMoving !== undefined && `移动中=${s.location.isMoving ? '是' : '否'}`,
    ].filter(Boolean);

    const motionParts = [
      s.motion?.currentActivity && `活动=${s.motion.currentActivity}(置信=${s.motion.activityConfidence})`,
      s.motion?.todaySteps !== undefined && `今日步数=${s.motion.todaySteps}`,
      s.motion?.sedentaryMinutes !== undefined && `久坐=${s.motion.sedentaryMinutes}分钟`,
    ].filter(Boolean);

    const healthParts = [
      s.health?.lastNightSleepHours !== undefined && `昨晚睡眠=${s.health.lastNightSleepHours}小时`,
      s.health?.restingHeartRate !== undefined && `静息心率=${s.health.restingHeartRate}bpm`,
      s.health?.hrvMs !== undefined && `HRV=${s.health.hrvMs}ms`,
    ].filter(Boolean);

    const deviceParts = [
      s.device?.batteryLevel !== undefined && `电量=${Math.round(s.device.batteryLevel * 100)}%`,
      `充电=${s.device?.isCharging ? '是' : '否'}`,
      `网络=${s.device?.networkType ?? 'unknown'}`,
      `音频=${s.device?.audioOutput ?? 'unknown'}`,
      `通话中=${s.device?.call?.inCall ? '是' : '否'}`,
      `响铃=${s.device?.call?.ringing ? '是' : '否'}`,
      `前台状态=${s.device?.appState ?? 'unknown'}`,
    ].filter(Boolean);

    const calParts = [
      `正在开会=${s.calendarHint?.isInMeetingNow ? '是' : '否'}`,
      s.calendarHint?.nextEventTitle && `下一个日程=${s.calendarHint.nextEventTitle}`,
      s.calendarHint?.nextEventStartAt && `开始时间=${s.calendarHint.nextEventStartAt}`,
    ].filter(Boolean);

    const liveLines = [
      `位置: ${locParts.length > 0 ? locParts.join(' · ') : '未知'}`,
      `运动: ${motionParts.length > 0 ? motionParts.join(' · ') : '未知'}`,
      healthParts.length > 0 ? `健康: ${healthParts.join(' · ')}` : null,
      `设备: ${deviceParts.join(' · ')}`,
      `日程: ${calParts.join(' · ')}`,
      s.parkingPin
        ? `停车记录: ${s.parkingPin.note || '已记录停车坐标'} (${s.parkingPin.savedAt})`
        : null,
    ].filter(Boolean);

    sections.push(`<live_sensors>\n${liveLines.join('\n')}\n</live_sensors>`);

    const ls = s.localSignals;
    if (
      ls &&
      (ls.recentNotices?.length ||
        ls.missedCalls?.length ||
        ls.topApps?.length ||
        ls.recentShares?.length ||
        ls.userState)
    ) {
      const localLines: string[] = [];
      if (ls.userState) {
        localLines.push(
          `端侧融合状态：${ls.userState.state}（${ls.userState.reason}，可打扰=${ls.userState.interruptible ? '是' : '否'}）`,
        );
      }
      if (ls.recentNotices?.length) {
        localLines.push('近期重要通知（已端侧脱敏，无验证码）：');
        for (const n of ls.recentNotices.slice(0, 8)) {
          const meta = [
            n.category,
            n.app,
            n.code && `取件/单号:${n.code}`,
            n.flight && `航班:${n.flight}`,
            n.amount && `金额:${n.amount}`,
            n.merchant && `商户:${n.merchant}`,
          ]
            .filter(Boolean)
            .join('/');
          localLines.push(`  - [${meta}] ${n.title ? `${n.title}: ` : ''}${n.summary} (${n.postedAt})`);
        }
      }
      if (ls.missedCalls?.length) {
        localLines.push('近 24h 未接来电（已脱敏）：');
        for (const c of ls.missedCalls) {
          localLines.push(
            `  - ${c.peer}（${c.known ? '通讯录联系人' : '陌生号码'}，${c.count ?? 1}次，最近 ${c.at ?? '未知'}）`,
          );
        }
      }
      if (ls.topApps?.length) {
        localLines.push(
          `今日高频应用：${ls.topApps.map((a) => `${a.app} ${a.minutes}分钟`).join('、')}`,
        );
      }
      if (ls.recentShares?.length) {
        localLines.push('近期分享给 Muse 的截图/链接：');
        for (const sh of ls.recentShares) {
          localLines.push(`  - [${sh.kind}] ${sh.label}：${sh.summary} (${sh.at})`);
        }
      }
      sections.push(`<local_atomic_signals>\n${localLines.join('\n')}\n</local_atomic_signals>`);
    }
  } else {
    sections.push('<live_sensors>\n手机尚未同步实时快照。\n</live_sensors>');
  }

  if (world.recentEvents.length > 0) {
    const evLines = world.recentEvents.map(
      (e) => `- ${e.occurredAt} | ${e.kind} | ${JSON.stringify(e.payload).slice(0, 140)}`,
    );
    sections.push(`<recent_event_trajectory>\n${evLines.join('\n')}\n</recent_event_trajectory>`);
  }

  sections.push(
    `<active_goals>\n${world.activeGoalsText}${
      world.activeGoalsList.length > 0
        ? `\n（可用 goalId：${world.activeGoalsList.map((g) => `${g.id}=${g.title}`).join('；')}）`
        : ''
    }\n</active_goals>`,
  );

  if (world.activeIdeasList.length > 0) {
    sections.push(
      `<existing_active_ideas>\n${world.activeIdeasList
        .map((i) => `- [${i.category}] ${i.title}`)
        .join('\n')}\n</existing_active_ideas>`,
    );
  }

  sections.push(
    `<upcoming_important_dates>\n${world.importantDates.length > 0
      ? world.importantDates.map((date) => JSON.stringify(date)).join('\n')
      : '暂无已确认且允许主动关心的近期公历日期。'}\n这里只提供未来 30 天的当前有效事实；由你结合用户偏好、关系、预算和情境判断是否发声及内容，不按固定天数机械提醒。未列出的历史日期不可用作提醒依据；私密条目不得向外部透露。\n</upcoming_important_dates>`,
  );

  sections.push(
    `<user_memory>\n${world.memoryStatic}\n${world.memoryDynamic ? `\n[相关动态记忆]\n${world.memoryDynamic}` : ''}\n</user_memory>`,
  );

  if (world.recentBrainRuns.length > 0) {
    const runLines = world.recentBrainRuns.slice(0, 8).map(
      (r) =>
        `- ${r.createdAt} | action=${r.action} | outcome=${r.outcome} | topic=${r.dedupTopic ?? '-'} | ${r.title || r.reasoning.slice(0, 60)}`,
    );
    sections.push(`<recent_brain_history>\n${runLines.join('\n')}\n</recent_brain_history>`);
  }

  sections.push(
    `<user_proactive_preferences>\n${world.userPreferences}\n</user_proactive_preferences>`,
  );

  return sections.join('\n\n');
}
