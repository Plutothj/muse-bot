import { getLiveSnapshot } from './liveContext.js';

/**
 * Compact context for sub-agent prompts.
 *
 * Sub-agents run outside the chat turn, so they never receive the dynamic
 * context block the supervisor gets. Without the current time a planner cannot
 * back-calculate "leave by", and without the city a research lane cannot tell
 * "附近" from another city. Keep the block small: time and place only — battery,
 * health and motion are irrelevant to a lane and go stale mid-run.
 */
export function buildSubAgentContext(now = new Date()): string {
  const snapshot = getLiveSnapshot();
  const timezone = snapshot?.timezone ?? 'Asia/Shanghai';

  let formatted: string;
  try {
    formatted = new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'long',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now);
  } catch {
    formatted = now.toLocaleString('zh-CN');
  }

  const location = snapshot?.location;
  const place = [location?.city, location?.district, location?.placeName]
    .filter((part) => Boolean(part))
    .join(' · ');

  const lines = ['## 当前上下文', `- 现在：${formatted}（时区 ${timezone}）`];
  if (place) lines.push(`- 位置：${place}`);
  return lines.join('\n');
}

/** Prefixes a lane's prompt with the shared context block. */
export function withSubAgentContext(prompt: string, now = new Date()): string {
  return `${buildSubAgentContext(now)}\n\n${prompt}`;
}
