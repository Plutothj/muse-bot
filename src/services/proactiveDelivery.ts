import type { ContextEventEnvelope } from '../types/context.js';
import { decideProactive, type ProactiveDecision } from './proactiveEngine.js';
import { readProactivity } from './proactiveSettings.js';
import { getLiveSnapshot } from './liveContext.js';
import { getRainOutlook } from './weather.js';
import { upsertFeed, upsertIdea } from '../storage/spaces.js';
import { deliverToUser } from '../ws/deviceHub.js';
import { randomUUID } from 'node:crypto';

import {
  claimInterruptionSlot,
  deferNotice,
  dueNotices,
  loadCooldowns,
  recordCooldown,
  removeDeferred,
} from './proactiveState.js';
import { isBackgroundBudgetPaused } from './tokenBudget.js';

/**
 * Turns context events into user-visible actions through the Silence Gate.
 *
 * Tier 0 → nothing leaves the server.
 * Tier 1 → written silently to Feed (or Ideas for suggestion-shaped events).
 * Tier 2 → chat bubble + WS/push.
 * Tier 3 → same as 2 for now; voice delivery is a client capability.
 *
 * All gate state (cooldowns, daily interruption budget, deferred queue) lives in
 * SQLite. It used to be an in-memory `Record`, which meant every `tsx watch`
 * reload reset the cooldowns and the user got the same reminder twice.
 */

/** Debug view of persisted cooldowns. */
export async function deliveryHistory(): Promise<Record<string, number>> {
  return loadCooldowns();
}

async function rainSummaryFor(event: ContextEventEnvelope): Promise<string | undefined> {
  // "Left home" is the only event where precipitation changes the answer today.
  if (event.type !== 'geofence.exit') return undefined;
  const snapshot = getLiveSnapshot();
  const payloadCity =
    typeof event.payload?.city === 'string' && event.payload.city.trim()
      ? event.payload.city.trim()
      : undefined;
  const city = payloadCity ?? snapshot?.location?.city;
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
  // Spend gate: when the day's token budget is exhausted, background reasoning
  // stops entirely. Foreground chat stays available — the user is right there
  // and can decide for themselves.
  if (await isBackgroundBudgetPaused()) {
    return {
      decision: { eventId: event.eventId, tier: 0, suppressed: true, reason: 'budget_paused' },
      delivered: 'none',
    };
  }

  const settings = await readProactivity();
  const cooldowns = await loadCooldowns();
  const rainSummary = await rainSummaryFor(event);
  const decision = decideProactive({
    event,
    snapshot: getLiveSnapshot(),
    settings,
    lastDelivered: cooldowns,
    rainSummary,
  });

  if (decision.suppressed) {
    console.log(`[proactive] ${event.type} suppressed: ${decision.reason ?? 'unknown'}`);
    return { decision, delivered: 'none' };
  }

  const text = decision.body ?? decision.title ?? '';

  // Deferred, not dropped: the user is in a meeting or driving, so this waits
  // for the block to clear instead of nagging now or vanishing forever.
  const contextBlocked =
    decision.reason?.startsWith('context_') && decision.tier <= 1 && Boolean(decision.title);
  if (contextBlocked) {
    await deferNotice({
      eventType: event.type,
      title: decision.title ?? 'Muse',
      body: text,
      reason: decision.reason!.replace('context_', ''),
      // Re-check in 30 minutes; the drain still runs the full gate, so a
      // still-blocked context simply defers it again.
      deliverAfter: new Date(Date.now() + 30 * 60_000),
    });
    return { decision, delivered: 'deferred' };
  }

  await recordCooldown(event.type);

  // Tier 1 stays silent: it is written to Feed/Ideas and never interrupts.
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

  // Tier 2+: a real interruption, so it must fit today's budget. The claim is
  // atomic — two events in the same tick must not both slip through a
  // read-then-write check.
  const budget = await claimInterruptionSlot();
  if (!budget) {
    await deferNotice({
      eventType: event.type,
      title: decision.title ?? 'Muse',
      body: text,
      reason: 'daily_budget',
      deliverAfter: new Date(Date.now() + 6 * 3600_000),
    });
    return {
      decision: { ...decision, suppressed: true, reason: 'daily_budget_exhausted' },
      delivered: 'deferred',
    };
  }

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

/**
 * Drains notices whose blocking context has cleared.
 *
 * Called by the scheduler. Re-runs the cooldown and budget gates, so a deferred
 * item still cannot bypass the silence rules — it just gets a second chance at a
 * moment when speaking is acceptable.
 */
export async function drainDeferredNotices(): Promise<{ delivered: number; requeued: number }> {
  const due = await dueNotices();
  if (due.length === 0) return { delivered: 0, requeued: 0 };

  let delivered = 0;
  let requeued = 0;
  for (const notice of due) {
    const budget = await claimInterruptionSlot();
    if (!budget) break;

    const result = await deliverToUser(
      {
        type: 'thread_message',
        threadId: 'main',
        messageId: `proactive-${randomUUID()}`,
        parts: [
          {
            type: 'data-proactive-notice',
            data: { text: notice.body, title: notice.title, source: notice.eventType },
          },
          { type: 'text', text: notice.body },
        ],
        createdAt: new Date().toISOString(),
      },
      { title: notice.title, body: notice.body },
    );

    if (result.delivered > 0 || result.pushed) {
      await removeDeferred(notice.id);
      await recordCooldown(notice.eventType);
      delivered += 1;
    } else {
      requeued += 1;
    }
  }
  return { delivered, requeued };
}
