import type { ContextEventEnvelope, LiveContextSnapshot } from '../types/context.js';
import type { ProactivitySettings } from './proactiveSettings.js';

/**
 * Proactive delivery gate ("Silence Gate").
 *
 * Four layers decide whether an event may interrupt the user:
 *   1. Composite value — single-sensor chatter (e.g. leaving home on a sunny day
 *                        with full battery and no upcoming meeting) stays quiet.
 *   2. Cooldown & user feedback backoff — respects per-event cooldowns and 24h
 *                        negative-feedback mutes ("少提醒这类").
 *   3. Context gate    — meeting / driving / active call / quiet hours defer
 *                        non-critical notices instead of buzzing or dropping.
 *   4. Value tier      — what the user actually sees (Tier 0..3).
 *
 * The engine is pure so it can be unit-tested and shared with the deferred drain.
 */

export type DeliveryTier = 0 | 1 | 2 | 3;

export type ProactiveDecision = {
  eventId: string;
  tier: DeliveryTier;
  suppressed: boolean;
  reason?: string;
  title?: string;
  body?: string;
  /** Critical events punch through meeting/driving/quiet-hours gates. */
  critical?: boolean;
};

/** Only truly urgent signals may interrupt quiet hours / meetings / calls. */
const CRITICAL_TYPES = new Set(['device.battery_low']);

const COOLDOWN_MINUTES: Record<string, number> = {
  'geofence.exit': 45,
  'geofence.enter': 45,
  'activity.ended': 120,
  'health.sedentary_alert': 120,
  'device.battery_low': 360,
  'health.sleep_synced': 12 * 60,
  'heartbeat.periodic': 30,
  'input.screenshot_shared': 5,
  'input.clipboard_detected': 5,
  'nfc.tag_scanned': 60,
  'location.city_changed': 24 * 60,
  'location.significant_move': 30,
  'parking.detected': 10,
};

export function isQuietHours(quietHours: ProactivitySettings['quietHours'], at = new Date()): boolean {
  if (!quietHours.enabled) return false;
  const [startHour, startMinute] = quietHours.start.split(':').map(Number);
  const [endHour, endMinute] = quietHours.end.split(':').map(Number);
  const minutes = at.getHours() * 60 + at.getMinutes();
  const start = startHour * 60 + (startMinute || 0);
  const end = endHour * 60 + (endMinute || 0);
  // Quiet hours normally wrap midnight (23:00 → 07:30).
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/**
 * Evaluates whether the user is currently in a "do not interrupt" context.
 * Shared by live event evaluation AND deferred-notice draining so deferred
 * reminders never fire while the user is still in a meeting or asleep.
 */
export function evaluateContextBlock(
  snapshot: LiveContextSnapshot | null,
  settings: ProactivitySettings,
  now = new Date(),
): 'meeting' | 'driving' | 'on_call' | 'quiet_hours' | null {
  const inMeeting = snapshot?.calendarHint?.isInMeetingNow === true;
  const driving = snapshot?.motion?.currentActivity === 'automotive';
  const onCall =
    snapshot?.device?.call?.inCall === true ||
    snapshot?.device?.call?.ringing === true ||
    snapshot?.device?.isOnPhoneCall === true;
  const quiet = isQuietHours(settings.quietHours, now);
  if (inMeeting) return 'meeting';
  if (driving) return 'driving';
  if (onCall) return 'on_call';
  if (quiet) return 'quiet_hours';
  return null;
}

/**
 * Determines whether a location transition has a concrete actionable signal
 * worth interrupting the user for (composite multi-signal fusion).
 */
function hasActionableExitSignal(
  snapshot: LiveContextSnapshot | null,
  rainSummary?: string,
  now = new Date(),
): { actionable: boolean; extraLine?: string } {
  if (rainSummary) return { actionable: true, extraLine: rainSummary };
  const battery = snapshot?.device?.batteryLevel;
  const charging = snapshot?.device?.isCharging;
  if (typeof battery === 'number' && battery <= 30 && !charging) {
    return {
      actionable: true,
      extraLine: `刚出门，手机电量仅 ${Math.round(battery)}%，记得带充电宝。`,
    };
  }
  const nextStartAt = snapshot?.calendarHint?.nextEventStartAt;
  const nextTitle = snapshot?.calendarHint?.nextEventTitle;
  const nextInMin = nextStartAt
    ? Math.round((Date.parse(nextStartAt) - now.getTime()) / 60_000)
    : undefined;
  if (typeof nextInMin === 'number' && Number.isFinite(nextInMin) && nextInMin > 0 && nextInMin <= 45 && nextTitle) {
    return {
      actionable: true,
      extraLine: `刚出门，${nextInMin} 分钟后有「${nextTitle}」，需要我帮你看下路况吗？`,
    };
  }
  return { actionable: false };
}

function hasActionableEnterSignal(event: ContextEventEnvelope): boolean {
  const parcels = Number(event.payload?.parcels ?? 0);
  return Number.isFinite(parcels) && parcels > 0;
}

/** Per-event base tier when nothing is blocking. */
function baseTier(
  event: ContextEventEnvelope,
  snapshot: LiveContextSnapshot | null,
  settings: ProactivitySettings,
  rainSummary?: string,
): DeliveryTier {
  switch (event.type) {
    case 'device.battery_low':
      return 2;
    case 'geofence.exit': {
      // Composite trigger: don't buzz on sunny, charged, clear-calendar departures
      // unless the user explicitly chose "proactive" mode.
      const exitSignal = hasActionableExitSignal(snapshot, rainSummary);
      if (exitSignal.actionable) return 2;
      return settings.level === 'proactive' ? 1 : 0;
    }
    case 'geofence.enter': {
      // Composite trigger: buzz only when there is a real pickup/errand attached.
      if (hasActionableEnterSignal(event)) return 2;
      return settings.level === 'proactive' ? 1 : 0;
    }
    case 'location.city_changed':
      return 2;
    case 'location.significant_move':
      return 1;
    case 'activity.ended':
      return 2;
    case 'health.sleep_synced':
      // Sleep recap belongs in morning Feed/Ideas silently unless proactive.
      return settings.level === 'proactive' ? 2 : 1;
    case 'health.sedentary_alert':
      return 2;
    case 'input.screenshot_shared':
    case 'input.clipboard_detected':
    case 'parking.detected':
      return 1;
    case 'heartbeat.periodic':
      return 0;
    case 'nfc.tag_scanned':
      return 2;
    default:
      return 1;
  }
}

function describeEvent(
  event: ContextEventEnvelope,
  snapshot: LiveContextSnapshot | null,
  extra: { rainSummary?: string },
): { title: string; body: string } {
  const payload = event.payload ?? {};
  switch (event.type) {
    case 'geofence.exit': {
      const place = String(payload.label ?? '家');
      const exitSignal = hasActionableExitSignal(snapshot, extra.rainSummary);
      return {
        title: `离开${place}`,
        body: exitSignal.extraLine ?? `已离开${place}，状态已更新。`,
      };
    }
    case 'geofence.enter': {
      const place = String(payload.label ?? '常去的地点');
      const parcels = Number(payload.parcels ?? 0);
      return {
        title: parcels > 0 ? `到${place}顺路取件` : `到达${place}`,
        body:
          parcels > 0
            ? `刚到${place}，本地记录到 ${parcels} 个待取快递${
                payload.pickupCode ? `（取件码 ${String(payload.pickupCode)}）` : ''
              }，顺路别忘了取。`
            : `已到达「${place}」。`,
      };
    }
    case 'location.significant_move': {
      const to = String(payload.toPlace ?? payload.district ?? payload.city ?? '新地点');
      return {
        title: '位置已更新',
        body: `位置变化至「${to}」（移动约 ${String(payload.distanceMeters ?? 0)} 米）。`,
      };
    }
    case 'location.city_changed':
      return {
        title: '跨城抵达',
        body: `刚到${String(payload.to ?? '新城市')}。需要我把当地天气、酒店和接下来的行程整理到一起吗？`,
      };
    case 'parking.detected':
      return {
        title: '停车位已记录',
        body: `检测到下车步行，已记住附近停车点${payload.note ? `：${String(payload.note)}` : ''}。`,
      };
    case 'activity.ended':
      return {
        title: '运动完成',
        body: `本次${String(payload.activity ?? '运动')} ${String(payload.durationMinutes ?? 0)} 分钟，已更新运动记录。`,
      };
    case 'health.sleep_synced':
      return {
        title: '睡眠建议',
        body: `昨晚睡了 ${String(payload.sleepHours ?? '—')} 小时，今天建议适当放缓节奏。`,
      };
    case 'health.sedentary_alert':
      return {
        title: '久坐提醒',
        body: `已连续静止 ${String(payload.minutes ?? 0)} 分钟，起来活动 2 分钟喝口水吧。`,
      };
    case 'device.battery_low':
      return { title: '电量预警', body: '电量低于 18%，建议现在充电，避免外出失联。' };
    case 'input.screenshot_shared':
      return { title: '截屏已识别', body: '识别到可处理的内容，已整理进灵感与上下文。' };
    case 'input.clipboard_detected':
      return {
        title: '识别到单号',
        body: `剪贴板里是 ${String(payload.match ?? '一个单号')}，要开始盯动态吗？`,
      };
    case 'nfc.tag_scanned':
      return { title: '晚安流程', body: '已切换晚安模式：核对闹钟、生成明日简报。' };
    default:
      return { title: 'Muse', body: '有一条新的上下文变化。' };
  }
}

export function decideProactive(input: {
  event: ContextEventEnvelope;
  snapshot: LiveContextSnapshot | null;
  settings: ProactivitySettings;
  /** eventType → epoch ms of last delivered notification (or future mute-until ms). */
  lastDelivered: Record<string, number>;
  rainSummary?: string;
  now?: Date;
}): ProactiveDecision {
  const { event, snapshot, settings, lastDelivered, rainSummary } = input;
  const now = input.now ?? new Date();
  const base: ProactiveDecision = { eventId: event.eventId, tier: 0, suppressed: true };
  const critical =
    CRITICAL_TYPES.has(event.type) ||
    (event.type === 'geofence.enter' && hasActionableEnterSignal(event));
  const described = describeEvent(event, snapshot, { rainSummary });

  if (settings.level === 'off' && !critical) {
    return { ...base, reason: 'proactivity_off' };
  }

  // --- Negative-feedback backoff & cooldown gate ---
  const last = lastDelivered[event.type] ?? 0;
  if (last > now.getTime() && !critical) {
    return { ...base, reason: 'user_muted_backoff', ...described };
  }
  const cooldown = COOLDOWN_MINUTES[event.type];
  if (cooldown && now.getTime() - last < cooldown * 60_000) {
    return { ...base, reason: `cooldown_${cooldown}m`, ...described };
  }

  // --- Context gate ---
  const blockedBy = evaluateContextBlock(snapshot, settings, now);
  if (blockedBy && !critical) {
    // Tier 1 + `context_*` tells proactiveDelivery to park this in the deferred
    // queue rather than buzzing mid-meeting or dropping it forever.
    return { ...base, tier: 1, reason: `context_${blockedBy}`, ...described };
  }

  if (settings.level === 'urgent_only' && !critical) {
    return { ...base, tier: 1, reason: 'urgent_only_downgrade', ...described };
  }

  let tier = baseTier(event, snapshot, settings, rainSummary);
  if (settings.level === 'balanced' && tier > 2 && !critical) tier = 2;

  if (tier === 0) return { ...base, tier: 0, reason: 'silent_only', ...described };

  return {
    eventId: event.eventId,
    tier,
    suppressed: false,
    critical,
    ...described,
  };
}
