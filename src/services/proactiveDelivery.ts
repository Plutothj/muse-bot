import type { ContextEventEnvelope } from '../types/context.js';
import { decideProactive, type ProactiveDecision } from './proactiveEngine.js';
import { readProactivity } from './proactiveSettings.js';
import { getLiveSnapshot } from './liveContext.js';
import { getRainOutlook } from './weather.js';
import { upsertFeed, upsertIdea } from '../storage/spaces.js';
import { deliverToUser } from '../ws/deviceHub.js';
import { randomUUID } from 'node:crypto';

import { isBackgroundBudgetPaused } from './tokenBudget.js';

/**
 * Turns context events into user-visible actions through the Silence Gate.
 *
 * Tier 0 → nothing leaves the server.
 * Tier 1 → written silently to Feed (or Ideas for suggestion-shaped events).
 * Tier 2 → chat bubble + WS/push.
 * Tier 3 → same as 2 for now; voice delivery is a client capability.
 */

const lastDelivered: Record<string, number> = {};

/** Exposed for tests and diagnostics. */
export function deliveryHistory(): Record<string, number> {
  return { ...lastDelivered };
}

export function resetDeliveryHistory(): void {
  for (const key of Object.keys(lastDelivered)) delete lastDelivered[key];
}

async function rainSummaryFor(event: ContextEventEnvelope): Promise<string | undefined> {
  // "Left home" is the only event where precipitation changes the answer today.
  if (event.type !== 'geofence.exit') return undefined;
  const snapshot = getLiveSnapshot();
  const city = snapshot?.location?.city;
  if (!city) return undefined;
  try {
    const outlook = await getRainOutlook({ city, hours: 2, threshold: 60 });
    if (!outlook?.willRain) return undefined;
    return `刚出门，${outlook.summary}，记得带伞。`;
  } catch (error) {
    console.warn('[proactive] rain lookup failed', error);
    return undefined;
  }
}

export async function evaluateAndDeliver(
  event: ContextEventEnvelope,
): Promise<{ decision: ProactiveDecision; delivered: string }> {
  // Budget gate: when the day's spend ceiling is hit, background reasoning stops
  // entirely. Foreground chat stays available — the user is right there.
  if (await isBackgroundBudgetPaused()) {
    return {
      decision: { eventId: event.eventId, tier: 0, suppressed: true, reason: 'budget_paused' },
      delivered: 'none',
    };
  }

  const settings = await readProactivity();
  const rainSummary = await rainSummaryFor(event);
  const decision = decideProactive({
    event,
    snapshot: getLiveSnapshot(),
    settings,
    lastDelivered,
    rainSummary,
  });

  if (decision.suppressed) {
    console.log(`[proactive] ${event.type} suppressed: ${decision.reason ?? 'unknown'}`);
    return { decision, delivered: 'none' };
  }

  lastDelivered[event.type] = Date.now();

  if (decision.tier <= 1) {
    const now = new Date();
    const id = `feed-${randomUUID()}`;
    const looksLikeSuggestion =
      event.type === 'input.screenshot_shared' ||
      event.type === 'input.clipboard_detected' ||
      event.type === 'health.sleep_synced';

    if (looksLikeSuggestion) {
      await upsertIdea({
        id: `idea-${randomUUID()}`,
        title: decision.title ?? 'Muse 建议',
        description: decision.body ?? '',
        category: event.type.startsWith('health') ? 'health' : 'productivity',
        isDaily: false,
        contextHint: decision.reason,
        promptToRun: decision.body ?? decision.title ?? '',
      });
      return { decision, delivered: 'idea' };
    }

    await upsertFeed({
      id,
      title: decision.title ?? 'Muse',
      editionLabel: now.toISOString().slice(0, 10),
      summaryBullets: [decision.body ?? ''].filter(Boolean),
    });
    return { decision, delivered: 'feed' };
  }

  // Tier 2+: real reach-out. The live socket is preferred; Expo push is the
  // fallback when the app is not connected.
  const text = decision.body ?? decision.title ?? '';
  const threadId = 'main';
  const messageId = `proactive-${randomUUID()}`;
  const delivery = await deliverToUser(
    {
      type: 'thread_message',
      threadId,
      messageId,
      parts: [
        {
          type: 'data-proactive-notice',
          data: { text, title: decision.title, tier: decision.tier, source: event.type },
        },
        { type: 'text', text },
      ],
      createdAt: new Date().toISOString(),
    },
    { title: decision.title ?? 'Muse', body: text },
  );

  return { decision, delivered: delivery.delivered > 0 ? 'socket' : delivery.pushed ? 'push' : 'none' };
}
