import { proactiveButlerAgent } from '../mastra/agents/proactive-butler.js';
import { listRecentEvents } from '../storage/events.js';
import { activeGoalsSummary } from './goalContext.js';
import { getLiveSnapshot } from './liveContext.js';
import { readProactivity } from './proactiveSettings.js';
import { loadCooldowns } from './proactiveState.js';
import { isBackgroundBudgetPaused } from './tokenBudget.js';
import { buildProfilePrompt, buildProfileSummary } from './userProfile.js';

export type ButlerTickOutcome = {
  ran: boolean;
  skippedReason?: string;
  summary?: string;
};

/**
 * Recent on-device notice facts (SMS / notification L0-L2 digests).
 *
 * The phone already redacted them before sending; this only reshapes them into
 * short lines the butler can reason over (parcel codes, debits, travel changes).
 */
function recentNoticeLines(
  events: Array<{ kind: string; body: string; createdAt: string }>,
  nowMs: number,
): string[] {
  const since = nowMs - 6 * 3_600_000;
  const lines: string[] = [];
  for (const event of events) {
    if (!event.kind.startsWith('notice.')) continue;
    const at = Date.parse(event.createdAt);
    if (!Number.isFinite(at) || at < since) continue;
    try {
      const payload = JSON.parse(event.body) as Record<string, unknown>;
      const pick = (key: string) =>
        typeof payload[key] === 'string' ? (payload[key] as string).trim() : '';
      const parts = [
        pick('category') || 'notice',
        pick('title') || pick('summary'),
        pick('code') ? `码:${pick('code')}` : '',
        pick('amount') ? `金额:${pick('amount')}` : '',
        pick('flight'),
        pick('dateText'),
      ].filter(Boolean);
      if (parts.length > 0) lines.push(parts.join(' · ').slice(0, 120));
    } catch {
      // Ignore malformed payloads.
    }
    if (lines.length >= 6) break;
  }
  return lines;
}

function isInQuietHours(quiet?: { enabled?: boolean; start?: string; end?: string }): boolean {
  if (!quiet?.enabled || !quiet.start || !quiet.end) return false;
  const parseMin = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  const start = parseMin(quiet.start);
  const end = parseMin(quiet.end);
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
}

/**
 * Runs one autonomous proactive patrol tick.
 *
 * Designed to be invoked every 30 minutes during daytime (07:00–22:30) by
 * `cronScheduler.ts`, or manually via `/v1/test/butler/tick` for verification.
 * Short-circuits with zero LLM tokens whenever the user cannot be disturbed.
 */
export async function runProactiveButlerTick(options: {
  force?: boolean;
  reason?: string;
} = {}): Promise<ButlerTickOutcome> {
  if (!options.force) {
    if (await isBackgroundBudgetPaused()) {
      return { ran: false, skippedReason: 'budget_paused' };
    }
    const settings = await readProactivity();
    if (settings.level === 'off') {
      return { ran: false, skippedReason: 'proactivity_off' };
    }
    if (isInQuietHours(settings.quietHours)) {
      return { ran: false, skippedReason: 'quiet_hours' };
    }
  }

  const snapshot = getLiveSnapshot();
  if (!options.force && snapshot) {
    if (snapshot.calendarHint?.isInMeetingNow) {
      return { ran: false, skippedReason: 'in_meeting' };
    }
    if (snapshot.device?.call?.inCall || snapshot.device?.call?.ringing) {
      return { ran: false, skippedReason: 'on_call' };
    }
    if (snapshot.motion?.currentActivity === 'automotive') {
      return { ran: false, skippedReason: 'driving' };
    }
  }

  const [profileSummary, goalsText, cooldowns, recentEvents] = await Promise.all([
    buildProfileSummary('下班 通勤 路况 天气 作息 久坐 偏好').catch(() => null),
    activeGoalsSummary(5).catch(() => ''),
    loadCooldowns().catch(() => ({} as Record<string, number>)),
    listRecentEvents(20).catch(() => []),
  ]);

  const now = new Date();
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()];
  const recentButlerCooldowns = Object.entries(cooldowns)
    .filter(([key, ts]) => key.startsWith('butler:') && Date.now() - ts < 6 * 3_600_000)
    .map(([key, ts]) => `${key.replace('butler:', '')}（${Math.round((Date.now() - ts) / 60_000)}分钟前已推）`);

  const snapshotLines = snapshot
    ? [
        `位置语义：${snapshot.location?.placeTag ?? 'unknown'} ${snapshot.location?.placeName ?? ''} ${snapshot.location?.city ?? ''}`.trim(),
        snapshot.location?.address ? `当前地址：${snapshot.location.address}` : '',
        typeof snapshot.motion?.sedentaryMinutes === 'number'
          ? `连续久坐：${Math.round(snapshot.motion.sedentaryMinutes)} 分钟`
          : '',
        typeof snapshot.motion?.todaySteps === 'number' ? `今日步数：${snapshot.motion.todaySteps}` : '',
        typeof snapshot.health?.lastNightSleepHours === 'number'
          ? `昨晚睡眠：${snapshot.health.lastNightSleepHours.toFixed(1)} 小时`
          : '',
        snapshot.calendarHint?.nextEventTitle
          ? `下一场日程：${snapshot.calendarHint.nextEventTitle}（${snapshot.calendarHint.nextEventStartAt ?? ''}）`
          : '',
        snapshot.localSignals?.userState
          ? `端侧融合状态：${snapshot.localSignals.userState.state}（${snapshot.localSignals.userState.reason}，可打扰=${snapshot.localSignals.userState.interruptible ? '是' : '否'}）`
          : '',
        typeof snapshot.device?.batteryLevel === 'number'
          ? `电量：${Math.round(snapshot.device.batteryLevel)}%${snapshot.device.isCharging ? '（充电中）' : ''}`
          : '',
      ].filter(Boolean)
    : ['暂未收到手机实时快照（仍可依据用户画像中的家/公司地址与时间做必要核查）'];

  const noticeLines = recentNoticeLines(recentEvents, now.getTime());

  const prompt = [
    `【巡检时间】${now.toLocaleString('zh-CN', { hour12: false })}（${weekday}，触发来源：${options.reason ?? 'cron'}）`,
    `【手机实时状态】\n${snapshotLines.join('\n')}`,
    profileSummary ? `【用户画像与偏好】\n${buildProfilePrompt(profileSummary)}` : '',
    goalsText ? `【活跃目标】\n${goalsText}` : '',
    noticeLines.length > 0
      ? `【近 6 小时短信/通知事实】\n${noticeLines.join('\n')}`
      : '',
    recentButlerCooldowns.length > 0
      ? `【近 6 小时已推送冷却】\n${recentButlerCooldowns.join('、')}`
      : '【近 6 小时已推送冷却】无',
    '请自主判断此刻是否需要调用工具核查，并最终调用 butler_send_proactive_push 或 butler_stay_silent 结束本轮巡检。',
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    const result = await proactiveButlerAgent.generate(prompt, { maxSteps: 4 });
    return {
      ran: true,
      summary: result.text?.trim() || 'butler_tick_completed',
    };
  } catch (error) {
    console.warn('[proactive-butler] tick failed', error);
    return {
      ran: false,
      skippedReason: error instanceof Error ? error.message : 'agent_error',
    };
  }
}