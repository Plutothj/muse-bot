import type { ContextEventEnvelope, LiveContextSnapshot } from '../types/context.js';
import type { ProactivitySettings } from './proactiveSettings.js';

/**
 * Proactive delivery gate ("Silence Gate").
 *
 * Three layers decide whether an event may interrupt the user:
 *   1. Context gate  — meeting / driving / quiet hours downgrade everything
 *                      except critical events to a silent write.
 *   2. Cooldown gate — the same signal cannot nag again within its window.
 *   3. Value tier    — what the user actually sees (Tier 0..3).
 *
 * The engine is pure so it can be unit-tested and driven by the mock simulator.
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

const CRITICAL_TYPES = new Set(['device.battery_low', 'geofence.enter']);

const COOLDOWN_MINUTES: Record<string, number> = {
  'geofence.exit': 30,
  'geofence.enter': 30,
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

/** Per-event base tier when nothing is blocking. */
function baseTier(event: ContextEventEnvelope): DeliveryTier {
  switch (event.type) {
    case 'device.battery_low':
      return 2;
    case 'geofence.exit':
    case 'geofence.enter':
    case 'location.city_changed':
      return 2;
    case 'location.significant_move':
      return 1;
    case 'activity.ended':
    case 'health.sleep_synced':
    case 'health.sedentary_alert':
      return 2;
    case 'input.screenshot_shared':
    case 'input.clipboard_detected':
      return 1;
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

function isQuietHours(quietHours: ProactivitySettings['quietHours'], at = new Date()): boolean {
  if (!quietHours.enabled) return false;
  const [startHour, startMinute] = quietHours.start.split(':').map(Number);
  const [endHour, endMinute] = quietHours.end.split(':').map(Number);
  const minutes = at.getHours() * 60 + at.getMinutes();
  const start = startHour * 60 + (startMinute || 0);
  const end = endHour * 60 + (endMinute || 0);
  // Quiet hours normally wrap midnight (23:00 → 07:30).
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

function describeEvent(
  event: ContextEventEnvelope,
  extra: { rainSummary?: string },
): { title: string; body: string } {
  const payload = event.payload ?? {};
  switch (event.type) {
    case 'geofence.exit': {
      const place = String(payload.label ?? '家');
      return {
        title: `离开${place}`,
        body: extra.rainSummary ?? `刚离开${place}，需要我关注路上的天气和路况吗？`,
      };
    }
    case 'geofence.enter': {
      const place = String(payload.label ?? '常去的地点');
      return {
        title: `到达${place}`,
        body: payload.parcels
          ? `快到${place}了，驿站有 ${String(payload.parcels)} 个快递待取${
              payload.pickupCode ? `（取件码 ${String(payload.pickupCode)}）` : ''
            }。`
          : `已到达「${place}」，需要我帮你核对待办或顺路清单吗？`,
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
        title: '跨城提醒',
        body: `刚到${String(payload.to ?? '新城市')}。要我把酒店、车程和附近联系人都整理出来吗？`,
      };
    case 'parking.detected':
      return {
        title: '停车位已记录',
        body: `已记住停车点${payload.note ? `：${String(payload.note)}` : ''}。`,
      };
    case 'activity.ended':
      return {
        title: '运动完成',
        body: `本次${String(payload.activity ?? '运动')} ${String(payload.durationMinutes ?? 0)} 分钟，已更新目标进度。`,
      };
    case 'health.sleep_synced':
      return {
        title: '睡眠提醒',
        body: `昨晚只睡了 ${String(payload.sleepHours ?? '—')} 小时，今天建议降低训练强度。`,
      };
    case 'health.sedentary_alert':
      return {
        title: '久坐提醒',
        body: `已连续静止 ${String(payload.minutes ?? 0)} 分钟，起来喝口水吧。`,
      };
    case 'device.battery_low':
      return { title: '电量预警', body: '电量低于 18%，建议现在充电，避免外出失联。' };
    case 'input.screenshot_shared':
      return { title: '截屏已识别', body: '识别到餐厅/收据内容，要加入清单或写入日历吗？' };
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
  /** eventType → epoch ms of last delivered notification */
  lastDelivered: Record<string, number>;
  rainSummary?: string;
  now?: Date;
}): ProactiveDecision {
  const { event, snapshot, settings, lastDelivered, rainSummary } = input;
  const now = input.now ?? new Date();
  const base: ProactiveDecision = { eventId: event.eventId, tier: 0, suppressed: true };
  const critical = CRITICAL_TYPES.has(event.type);
  const described = describeEvent(event, { rainSummary });

  if (settings.level === 'off' && !critical) {
    return { ...base, reason: 'proactivity_off' };
  }

  // --- Cooldown gate ---
  const cooldown = COOLDOWN_MINUTES[event.type];
  if (cooldown) {
    const last = lastDelivered[event.type] ?? 0;
    if (now.getTime() - last < cooldown * 60_000) {
      return { ...base, reason: `cooldown_${cooldown}m`, ...described };
    }
  }

  // --- Context gate ---
  const inMeeting = snapshot?.calendarHint?.isInMeetingNow === true;
  const driving = snapshot?.motion?.currentActivity === 'automotive';
  const onCall =
    snapshot?.device?.call?.inCall === true ||
    snapshot?.device?.call?.ringing === true ||
    snapshot?.device?.isOnPhoneCall === true;
  const quiet = isQuietHours(settings.quietHours, now);
  const blockedBy = inMeeting ? 'meeting' : driving ? 'driving' : onCall ? 'on_call' : quiet ? 'quiet_hours' : null;

  if (blockedBy && !critical) {
    // Tier 1 = silent: it shows up in Feed/Ideas, never buzzes.
    return { ...base, tier: 1, reason: `context_${blockedBy}`, ...described };
  }

  if (settings.level === 'urgent_only' && !critical) {
    return { ...base, tier: 1, reason: 'urgent_only_downgrade', ...described };
  }

  let tier = baseTier(event);
  // Balanced mode keeps everything below a full ping unless it is urgent.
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
