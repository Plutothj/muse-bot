import { randomUUID } from 'node:crypto';

import type { ContextEventEnvelope } from '../types/context.js';
import { deliverToUser } from '../ws/deviceHub.js';
import { getLiveSnapshot } from './liveContext.js';
import { runProactiveBrain } from './proactiveBrainRunner.js';
import { evaluateContextBlock, type ProactiveDecision } from './proactiveEngine.js';
import { readProactivity } from './proactiveSettings.js';
import { listFacts } from '../storage/memory.js';
import { importantDatesFingerprint, upcomingImportantDates, stripImportantDateText } from './importantDates.js';
import {
  claimInterruptionSlot,
  dueNotices,
  loadCooldowns,
  recordCooldown,
  recordTopicCooldown,
  removeDeferred,
  rescheduleDeferred,
} from './proactiveState.js';

/**
 * Proactive event delivery facade & deferred queue drainer.
 *
 * Every incoming atomic context event now routes directly into the Agentic
 * Proactive Perception Brain (`runProactiveBrain`), replacing hardcoded
 * single-event rules while preserving the legacy `evaluateAndDeliver` return
 * contract for `contextIngest.ts`.
 */

/** Max age before a deferred time-sensitive departure reminder is discarded. */
const STALE_DEPARTURE_MS = 90 * 60_000;

/** Debug view of persisted cooldowns. */
export async function deliveryHistory(): Promise<Record<string, number>> {
  return loadCooldowns();
}

export async function evaluateAndDeliver(
  event: ContextEventEnvelope,
): Promise<{ decision: ProactiveDecision; delivered: string }> {
  const result = await runProactiveBrain({ kind: 'event', event });
  const brainDecision = result.decision;

  if (result.skipped) {
    return {
      decision: {
        eventId: event.eventId,
        tier: 0,
        suppressed: true,
        reason: result.reason ?? result.outcome,
      },
      delivered: 'none',
    };
  }

  const tier =
    result.outcome.startsWith('notified') || result.outcome === 'draft_approval_sent'
      ? brainDecision?.urgency === 'critical'
        ? 3
        : 2
      : result.outcome.startsWith('feed') ||
          result.outcome.startsWith('idea') ||
          result.outcome.startsWith('auto_executed') ||
          result.outcome.startsWith('deferred')
        ? 1
        : 0;

  const suppressed =
    tier === 0 ||
    result.outcome === 'shadow' ||
    result.outcome === 'dry_run_probe' ||
    result.outcome === 'deduped_topic';

  return {
    decision: {
      eventId: event.eventId,
      tier,
      suppressed,
      reason: result.outcome,
      title: brainDecision?.title,
      body: brainDecision?.message,
    },
    delivered: result.outcome,
  };
}

/**
 * Drains notices whose blocking context has cleared.
 *
 * Re-checks the live Context Gate (meeting / driving / call / quiet hours) and
 * discards expired notices (`expiresAt` set by the Brain or stale departures).
 */
export async function drainDeferredNotices(): Promise<{ delivered: number; requeued: number }> {
  const due = await dueNotices();
  if (due.length === 0) return { delivered: 0, requeued: 0 };

  const settings = await readProactivity();
  if (settings.level === 'off' || settings.shadowMode) {
    return { delivered: 0, requeued: due.length };
  }

  const snapshot = getLiveSnapshot();
  const now = new Date();
  const stillBlocked = evaluateContextBlock(snapshot, settings, now);

  let delivered = 0;
  let requeued = 0;
  for (const notice of due) {
    const currentFacts = await listFacts();
    if (notice.importantDateFingerprint) {
      if (notice.importantDateFingerprint !== importantDatesFingerprint(upcomingImportantDates(currentFacts, now))) {
        await removeDeferred(notice.id);
        continue;
      }
    } else {
      // Legacy date reminders have no verifiable consent/occurrence snapshot.
      const history = await Promise.all([listFacts({ status: 'deleted' }), listFacts({ status: 'superseded' })]);
      const text = `${notice.title}\n${notice.body}\n${notice.dedupTopic ?? ''}`;
      if (stripImportantDateText(text, [...currentFacts, ...history.flat()]) !== text.trim()) {
        await removeDeferred(notice.id);
        continue;
      }
    }
    // Explicit brain-set expiration OR legacy stale departure check.
    if (notice.expiresAt && notice.expiresAt <= now.toISOString()) {
      await removeDeferred(notice.id);
      continue;
    }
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
            data: {
              text: notice.body,
              title: notice.title,
              source: notice.eventType,
              dedupTopic: notice.dedupTopic,
            },
          },
          { type: 'text', text: notice.body },
        ],
        createdAt: now.toISOString(),
      },
      {
        title: notice.title,
        body: notice.body,
        data: {
          kind: 'proactive',
          eventType: notice.eventType,
          dedupTopic: notice.dedupTopic,
          threadId: 'main',
        },
      },
    );

    if (result.delivered > 0 || result.pushed) {
      await removeDeferred(notice.id);
      await recordCooldown(notice.eventType);
      if (notice.dedupTopic) await recordTopicCooldown(notice.dedupTopic, 6);
      delivered += 1;
    } else {
      requeued += 1;
    }
  }
  return { delivered, requeued };
}
