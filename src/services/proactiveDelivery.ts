import type { ContextEventEnvelope } from '../types/context.js';
import {
  decideProactive,
  evaluateContextBlock,
  type ProactiveDecision,
} from './proactiveEngine.js';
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
  rescheduleDeferred,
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
 * SQLite.
 */

/** Max age before a deferred time-sensitive departure reminder is discarded. */
const STALE_DEPARTURE_MS = 90 * 60_000;

/** Debug view of persisted cooldowns. */
export async function deliveryHistory(): Promise<Record<string, number>> {
  return loadCooldowns();
}

async function rainSummaryFor(event: ContextEventEnvelope): Promise<string | undefined> {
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

  const text = decision.body ?? decision.title ?? '';

  // IMPORTANT: Check `contextBlocked` BEFORE returning on `decision.suppressed`!
  // Previously the early return on `decision.suppressed` made `deferNotice()`
  // unreachable dead code, silently dropping notices blocked by meetings/calls.
  const contextBlocked =
    decision.reason?.startsWith('context_') && decision.tier === 1 && Boolean(decision.title) && Boolean(text);
  if (contextBlocked) {
    await deferNotice({
      eventType: event.type,
      title: decision.title ?? 'Muse',
      body: text,
      reason: decision.reason!.replace('context_', ''),
      // Re-check in 20 minutes; `drainDeferredNotices` re-runs the full context gate.
      deliverAfter: new Date(Date.now() + 20 * 60_000),
    });
    console.log(`[proactive] ${event.type} deferred (${decision.reason})`);
    return { decision, delivered: 'deferred' };
  }

  if (decision.suppressed) {
    console.log(`[proactive] ${event.type} suppressed: ${decision.reason ?? 'unknown'}`);
    return { decision, delivered: 'none' };
  }

  await recordCooldown(event.type);

  // Tier 1 stays silent: written to Feed/Ideas and never interrupts.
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

  // Tier 2+: a real interruption, so it must fit today's budget atomically.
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
    {
      title: decision.title ?? 'Muse',
      body: text,
      data: { kind: 'proactive', eventType: event.type, threadId },
    },
  );

  return { decision, delivered: delivery.delivered > 0 ? 'socket' : delivery.pushed ? 'push' : 'none' };
}

/**
 * Drains notices whose blocking context has cleared.
 *
 * Re-checks the live Context Gate (meeting / driving / call / quiet hours) and
 * discards stale departure notices so we never buzz in a meeting or tell the
 * user to bring an umbrella 3 hours after they left.
 */
export async function drainDeferredNotices(): Promise<{ delivered: number; requeued: number }> {
  const due = await dueNotices();
  if (due.length === 0) return { delivered: 0, requeued: 0 };

  const settings = await readProactivity();
  const snapshot = getLiveSnapshot();
  const now = new Date();
  const stillBlocked = evaluateContextBlock(snapshot, settings, now);

  let delivered = 0;
  let requeued = 0;
  for (const notice of due) {
    // Time-sensitive departure alerts expire if postponed too long.
    const dueTime = new Date(notice.deliverAfter).getTime();
    if (
      notice.eventType === 'geofence.exit' &&
      Number.isFinite(dueTime) &&
      now.getTime() - dueTime > STALE_DEPARTURE_MS
    ) {
      await removeDeferred(notice.id);
      continue;
    }

    // Still in meeting / call / driving / quiet hours (and not an explicit user snooze)?
    // Re-defer another 20 minutes instead of interrupting!
    if (stillBlocked && notice.reason !== 'user_snooze') {
      await rescheduleDeferred(notice.id, new Date(now.getTime() + 20 * 60_000));
      requeued += 1;
      continue;
    }

    const budget = await claimInterruptionSlot(now);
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
        createdAt: now.toISOString(),
      },
      {
        title: notice.title,
        body: notice.body,
        data: { kind: 'proactive', eventType: notice.eventType, threadId: 'main' },
      },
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
