import { and, asc, eq, lte } from 'drizzle-orm';

import { db } from '../db/index.js';
import { proactiveCooldowns, proactiveDailyBudget, proactiveDeferred } from '../db/schema.js';

/**
 * Durable state for the proactive engine.
 *
 * Everything here used to live in module-scope variables, which meant a dev
 * reload (`tsx watch`) or a redeploy silently reset the cooldown table and the
 * day's interruption count. The user-visible symptom was duplicate pushes for
 * the same event minutes apart — the exact thing the Silence Gate exists to
 * prevent.
 */

function todayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Cooldown map in the shape `decideProactive` expects. */
export async function loadCooldowns(): Promise<Record<string, number>> {
  const rows = await db.select().from(proactiveCooldowns);
  const out: Record<string, number> = {};
  for (const row of rows) out[row.eventType] = row.lastDeliveredAt;
  return out;
}

export async function recordCooldown(eventType: string, at = Date.now()): Promise<void> {
  await db
    .insert(proactiveCooldowns)
    .values({ eventType, lastDeliveredAt: at })
    .onConflictDoUpdate({
      target: proactiveCooldowns.eventType,
      set: { lastDeliveredAt: at },
    });
}

export type DailyBudgetState = {
  dateKey: string;
  interruptions: number;
  limit: number;
  exhausted: boolean;
};

function budgetLimit(): number {
  // Spec default is 4 interruptions/day. Eight was a placeholder that let the
  // assistant talk over the user more than the "懂分寸" contract allows.
  return Number(process.env.PROACTIVE_DAILY_BUDGET ?? 4);
}

export async function readDailyBudget(now = new Date()): Promise<DailyBudgetState> {
  const dateKey = todayKey(now);
  const rows = await db
    .select()
    .from(proactiveDailyBudget)
    .where(eq(proactiveDailyBudget.dateKey, dateKey));
  const interruptions = rows[0]?.interruptions ?? 0;
  const limit = budgetLimit();
  return { dateKey, interruptions, limit, exhausted: interruptions >= limit };
}

/**
 * Claims one interruption slot, or returns null when the day's budget is spent.
 *
 * Read-then-write instead of a check-then-act at the call site: two events
 * arriving in the same tick would otherwise both pass the check and together
 * exceed the budget.
 */
export async function claimInterruptionSlot(now = new Date()): Promise<DailyBudgetState | null> {
  const next = await db.transaction(async (tx) => {
    const dateKey = todayKey(now);
    const rows = await tx
      .select()
      .from(proactiveDailyBudget)
      .where(eq(proactiveDailyBudget.dateKey, dateKey));
    const current = rows[0]?.interruptions ?? 0;
    const limit = budgetLimit();
    if (current >= limit) return null;

    const interruptions = current + 1;
    await tx
      .insert(proactiveDailyBudget)
      .values({ dateKey, interruptions, updatedAt: now.toISOString() })
      .onConflictDoUpdate({
        target: proactiveDailyBudget.dateKey,
        set: { interruptions, updatedAt: now.toISOString() },
      });
    return { dateKey, interruptions, limit, exhausted: interruptions >= limit };
  });

  return next;
}

// ---------------------------------------------------------------------------
// Deferred queue
// ---------------------------------------------------------------------------

export type DeferredNotice = {
  id: string;
  eventType: string;
  title: string;
  body: string;
  reason: string;
  deliverAfter: string;
};

/**
 * Parks a notice until the blocking context clears.
 *
 * A meeting is not a reason to forget the "快递到了" reminder, only a reason not
 * to buzz during it. `deliverAfter` is a floor, not a promise — the drain still
 * runs the normal Silence Gate, so a still-silent context defers it again.
 */
export async function deferNotice(input: {
  eventType: string;
  title: string;
  body: string;
  reason: string;
  deliverAfter: Date;
}): Promise<void> {
  await db.insert(proactiveDeferred).values({
    id: `defer-${crypto.randomUUID()}`,
    eventType: input.eventType,
    title: input.title,
    body: input.body,
    reason: input.reason,
    deliverAfter: input.deliverAfter.toISOString(),
    createdAt: new Date().toISOString(),
  });
}

export async function dueNotices(now = new Date(), limit = 5): Promise<DeferredNotice[]> {
  const rows = await db
    .select()
    .from(proactiveDeferred)
    .where(lte(proactiveDeferred.deliverAfter, now.toISOString()))
    .orderBy(asc(proactiveDeferred.deliverAfter))
    .limit(limit);
  return rows.map((row) => ({
    id: row.id,
    eventType: row.eventType,
    title: row.title,
    body: row.body,
    reason: row.reason,
    deliverAfter: row.deliverAfter,
  }));
}

export async function removeDeferred(id: string): Promise<void> {
  await db.delete(proactiveDeferred).where(eq(proactiveDeferred.id, id));
}

/** Pushes a still-blocked deferred notice forward instead of firing into a meeting. */
export async function rescheduleDeferred(id: string, deliverAfter: Date): Promise<void> {
  await db
    .update(proactiveDeferred)
    .set({ deliverAfter: deliverAfter.toISOString() })
    .where(eq(proactiveDeferred.id, id));
}

/**
 * Records explicit or tray-button user feedback to tune the Silence Gate:
 *  - `snooze_30m`: parks the notice for 30 minutes;
 *  - `mute_type`: sets a 24h future backoff in `proactiveCooldowns` so that
 *    event type stops nagging without requiring a schema migration;
 *  - `helpful`: clears any artificial mute backoff for that event type.
 */
export async function recordProactiveFeedback(input: {
  action: 'snooze_30m' | 'mute_type' | 'helpful';
  eventType?: string;
  title?: string;
  body?: string;
}): Promise<{ ok: boolean; action: string }> {
  const eventType = input.eventType?.trim() || 'proactive.general';
  if (input.action === 'snooze_30m') {
    await deferNotice({
      eventType,
      title: input.title || 'Muse 提醒',
      body: input.body || '你稍后让我再次提醒的事项',
      reason: 'user_snooze',
      deliverAfter: new Date(Date.now() + 30 * 60_000),
    });
    return { ok: true, action: 'snooze_30m' };
  }
  if (input.action === 'mute_type') {
    // Setting `lastDeliveredAt` 24h in the future causes `decideProactive` to
    // return `user_muted_backoff` until the backoff window expires.
    await recordCooldown(eventType, Date.now() + 24 * 3600_000);
    return { ok: true, action: 'mute_type' };
  }
  if (input.action === 'helpful') {
    // Reset any future mute penalty back to now.
    await recordCooldown(eventType, Date.now());
    return { ok: true, action: 'helpful' };
  }
  return { ok: false, action: input.action };
}

/** Drops notices older than a day — a late reminder is worse than none. */
export async function pruneDeferred(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - 864e5).toISOString();
  const stale = await db
    .select({ id: proactiveDeferred.id })
    .from(proactiveDeferred)
    .where(and(lte(proactiveDeferred.deliverAfter, cutoff)));
  for (const row of stale) await removeDeferred(row.id);
  return stale.length;
}
