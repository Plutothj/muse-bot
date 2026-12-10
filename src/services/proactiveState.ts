import { asc, desc, eq, gte, lte } from 'drizzle-orm';

import { db } from '../db/index.js';
import {
  proactiveBrainRuns,
  proactiveCooldowns,
  proactiveDailyBudget,
  proactiveDeferred,
  proactiveFeedbackLog,
} from '../db/schema.js';

/**
 * Durable state for the Proactive Brain & Silence Gate.
 *
 * Persists:
 *  - Semantic topic cooldowns (`topic:<slug>` -> cooldown expiry epoch ms)
 *  - Legacy event-type cooldowns (`<eventType>` -> last delivered epoch ms)
 *  - Daily interruption budget (default 4/day) & proactive draft approval budget (max 2/day)
 *  - Deferred reminders queue with semantic dedup topic + explicit `expiresAt`
 *  - Proactive Brain observability traces (`proactive_brain_runs`)
 *  - User feedback log (`proactive_feedback_log`) -> synthesized `<user_proactive_preferences>`
 */

function todayKey(now = new Date()): string {
  return now.toLocaleDateString('en-CA');
}

function normalizeTopicKey(topic: string): string {
  return `topic:${topic
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '_')
    .slice(0, 64)}`;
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

/**
 * Semantic topic cooldown: prevents two different triggers (e.g. a geofence
 * event and a 90-min patrol) from delivering the same underlying reminder twice.
 *
 * Stored in `proactive_cooldowns` under `topic:<slug>` with `lastDeliveredAt`
 * holding the exact expiry epoch ms (`now + cooldownHours * 3600_000`).
 */
export async function isTopicInCooldown(topic: string, now = Date.now()): Promise<boolean> {
  const trimmed = topic.trim();
  if (!trimmed) return false;
  const key = normalizeTopicKey(trimmed);
  const rows = await db
    .select()
    .from(proactiveCooldowns)
    .where(eq(proactiveCooldowns.eventType, key));
  const until = rows[0]?.lastDeliveredAt ?? 0;
  return until > now;
}

export async function recordTopicCooldown(
  topic: string,
  cooldownHours: number,
  now = Date.now(),
): Promise<void> {
  const trimmed = topic.trim();
  if (!trimmed) return;
  const hours = Math.min(168, Math.max(0.5, Number.isFinite(cooldownHours) ? cooldownHours : 6));
  const until = Math.round(now + hours * 3600_000);
  await recordCooldown(normalizeTopicKey(trimmed), until);
}

export type DailyBudgetState = {
  dateKey: string;
  interruptions: number;
  limit: number;
  exhausted: boolean;
  proactiveDraftApprovals: number;
  draftApprovalLimit: number;
  draftApprovalsExhausted: boolean;
};

function budgetLimit(): number {
  return Number(process.env.PROACTIVE_DAILY_BUDGET ?? 4);
}

function draftApprovalLimit(): number {
  return Number(process.env.PROACTIVE_DRAFT_APPROVAL_LIMIT ?? 2);
}

export async function readDailyBudget(now = new Date()): Promise<DailyBudgetState> {
  const dateKey = todayKey(now);
  const rows = await db
    .select()
    .from(proactiveDailyBudget)
    .where(eq(proactiveDailyBudget.dateKey, dateKey));
  const interruptions = rows[0]?.interruptions ?? 0;
  const proactiveDraftApprovals = rows[0]?.proactiveDraftApprovals ?? 0;
  const limit = budgetLimit();
  const draftLimit = draftApprovalLimit();
  return {
    dateKey,
    interruptions,
    limit,
    exhausted: interruptions >= limit,
    proactiveDraftApprovals,
    draftApprovalLimit: draftLimit,
    draftApprovalsExhausted: proactiveDraftApprovals >= draftLimit,
  };
}

/**
 * Claims one interruption slot, or returns null when the day's budget is spent.
 */
export async function claimInterruptionSlot(now = new Date()): Promise<DailyBudgetState | null> {
  const next = await db.transaction(async (tx) => {
    const dateKey = todayKey(now);
    const rows = await tx
      .select()
      .from(proactiveDailyBudget)
      .where(eq(proactiveDailyBudget.dateKey, dateKey));
    const current = rows[0]?.interruptions ?? 0;
    const currentDrafts = rows[0]?.proactiveDraftApprovals ?? 0;
    const limit = budgetLimit();
    const draftLimit = draftApprovalLimit();
    if (current >= limit) return null;

    const interruptions = current + 1;
    await tx
      .insert(proactiveDailyBudget)
      .values({
        dateKey,
        interruptions,
        proactiveDraftApprovals: currentDrafts,
        updatedAt: now.toISOString(),
      })
      .onConflictDoUpdate({
        target: proactiveDailyBudget.dateKey,
        set: { interruptions, updatedAt: now.toISOString() },
      });
    return {
      dateKey,
      interruptions,
      limit,
      exhausted: interruptions >= limit,
      proactiveDraftApprovals: currentDrafts,
      draftApprovalLimit: draftLimit,
      draftApprovalsExhausted: currentDrafts >= draftLimit,
    };
  });

  return next;
}

/**
 * Atomically claims one proactive draft-approval slot (max 2/day).
 */
export async function claimProactiveDraftApprovalSlot(
  now = new Date(),
): Promise<DailyBudgetState | null> {
  return db.transaction(async (tx) => {
    const dateKey = todayKey(now);
    const rows = await tx
      .select()
      .from(proactiveDailyBudget)
      .where(eq(proactiveDailyBudget.dateKey, dateKey));
    const currentInterruptions = rows[0]?.interruptions ?? 0;
    const currentDrafts = rows[0]?.proactiveDraftApprovals ?? 0;
    const limit = budgetLimit();
    const draftLimit = draftApprovalLimit();
    if (currentDrafts >= draftLimit) return null;

    const proactiveDraftApprovals = currentDrafts + 1;
    await tx
      .insert(proactiveDailyBudget)
      .values({
        dateKey,
        interruptions: currentInterruptions,
        proactiveDraftApprovals,
        updatedAt: now.toISOString(),
      })
      .onConflictDoUpdate({
        target: proactiveDailyBudget.dateKey,
        set: { proactiveDraftApprovals, updatedAt: now.toISOString() },
      });
    return {
      dateKey,
      interruptions: currentInterruptions,
      limit,
      exhausted: currentInterruptions >= limit,
      proactiveDraftApprovals,
      draftApprovalLimit: draftLimit,
      draftApprovalsExhausted: proactiveDraftApprovals >= draftLimit,
    };
  });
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
  dedupTopic?: string;
  deliverAfter: string;
  expiresAt?: string;
  importantDateFingerprint?: string;
};

export async function deferNotice(input: {
  eventType: string;
  title: string;
  body: string;
  reason: string;
  dedupTopic?: string;
  deliverAfter: Date;
  expiresAt?: Date;
  importantDateFingerprint?: string;
}): Promise<void> {
  await db.insert(proactiveDeferred).values({
    id: `defer-${crypto.randomUUID()}`,
    eventType: input.eventType,
    title: input.title,
    body: input.body,
    reason: input.importantDateFingerprint
      ? JSON.stringify({ reason: input.reason, importantDateFingerprint: input.importantDateFingerprint })
      : input.reason,
    dedupTopic: input.dedupTopic?.trim() || null,
    deliverAfter: input.deliverAfter.toISOString(),
    expiresAt: input.expiresAt ? input.expiresAt.toISOString() : null,
    createdAt: new Date().toISOString(),
  });
}

export async function dueNotices(now = new Date(), limit = 5): Promise<DeferredNotice[]> {
  const nowIso = now.toISOString();
  const rows = await db
    .select()
    .from(proactiveDeferred)
    .where(lte(proactiveDeferred.deliverAfter, nowIso))
    .orderBy(asc(proactiveDeferred.deliverAfter))
    .limit(limit * 2);

  const ready: DeferredNotice[] = [];
  for (const row of rows) {
    if (row.expiresAt && row.expiresAt <= nowIso) {
      // Past its brain-specified relevance window — silently discard.
      await removeDeferred(row.id);
      continue;
    }
    let reason = row.reason;
    let importantDateFingerprint: string | undefined;
    if (reason.startsWith('{')) {
      try {
        const envelope = JSON.parse(reason) as Record<string, unknown>;
        if (typeof envelope.reason === 'string' && typeof envelope.importantDateFingerprint === 'string' && /^[a-f0-9]{24}$/.test(envelope.importantDateFingerprint)) {
          reason = envelope.reason;
          importantDateFingerprint = envelope.importantDateFingerprint;
        }
      } catch { /* Older queue reasons are plain text. */ }
    }
    ready.push({
      id: row.id,
      eventType: row.eventType,
      title: row.title,
      body: row.body,
      reason,
      importantDateFingerprint,
      dedupTopic: row.dedupTopic ?? undefined,
      deliverAfter: row.deliverAfter,
      expiresAt: row.expiresAt ?? undefined,
    });
    if (ready.length >= limit) break;
  }
  return ready;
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

// ---------------------------------------------------------------------------
// Feedback & evolving user preferences
// ---------------------------------------------------------------------------

export type ProactiveFeedbackAction =
  | 'snooze_30m'
  | 'mute_type'
  | 'helpful'
  | 'undone_auto_action'
  | 'rejected_draft_approval';

/**
 * Records explicit, tray-button, rollback, or rejected-approval feedback so the
 * Proactive Brain learns the user's tolerance per topic and action style.
 */
export async function recordProactiveFeedback(input: {
  action: ProactiveFeedbackAction;
  eventType?: string;
  dedupTopic?: string;
  title?: string;
  body?: string;
}): Promise<{ ok: boolean; action: string }> {
  const eventType = input.eventType?.trim() || 'proactive.general';
  const dedupTopic = input.dedupTopic?.trim() || undefined;
  const summary = [input.title, input.body].filter(Boolean).join(' · ').slice(0, 120) || null;

  await db.insert(proactiveFeedbackLog).values({
    id: `pfb-${crypto.randomUUID()}`,
    action: input.action,
    eventType,
    dedupTopic: dedupTopic ?? null,
    summary,
    createdAt: new Date().toISOString(),
  });

  if (input.action === 'snooze_30m') {
    await deferNotice({
      eventType,
      title: input.title || 'Muse 提醒',
      body: input.body || '你稍后让我再次提醒的事项',
      reason: 'user_snooze',
      dedupTopic,
      deliverAfter: new Date(Date.now() + 30 * 60_000),
      expiresAt: new Date(Date.now() + 6 * 3600_000),
    });
    return { ok: true, action: 'snooze_30m' };
  }
  if (input.action === 'mute_type') {
    await recordCooldown(eventType, Date.now() + 24 * 3600_000);
    if (dedupTopic) await recordTopicCooldown(dedupTopic, 48);
    return { ok: true, action: 'mute_type' };
  }
  if (input.action === 'rejected_draft_approval') {
    if (dedupTopic) await recordTopicCooldown(dedupTopic, 48);
    return { ok: true, action: 'rejected_draft_approval' };
  }
  if (input.action === 'undone_auto_action') {
    if (dedupTopic) await recordTopicCooldown(dedupTopic, 72);
    return { ok: true, action: 'undone_auto_action' };
  }
  if (input.action === 'helpful') {
    await recordCooldown(eventType, Date.now());
    return { ok: true, action: 'helpful' };
  }
  return { ok: false, action: input.action };
}

/**
 * Synthesizes recent feedback into a compact preference guide injected into
 * the Proactive Brain's `<user_proactive_preferences>` block.
 */
export async function summarizeProactivePreferences(days = 30): Promise<string> {
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const rows = await db
    .select()
    .from(proactiveFeedbackLog)
    .where(gte(proactiveFeedbackLog.createdAt, since))
    .orderBy(desc(proactiveFeedbackLog.createdAt))
    .limit(80);

  if (rows.length === 0) return '暂无显式反馈记录，请遵循默认克制策略。';

  const helpfulTopics = new Map<string, number>();
  const mutedTopics = new Map<string, number>();
  const rejectedApprovals: string[] = [];
  const undoneAutos: string[] = [];
  let snoozeCount = 0;

  for (const row of rows) {
    const label = row.dedupTopic || row.eventType;
    if (row.action === 'helpful') {
      helpfulTopics.set(label, (helpfulTopics.get(label) ?? 0) + 1);
    } else if (row.action === 'mute_type') {
      mutedTopics.set(label, (mutedTopics.get(label) ?? 0) + 1);
    } else if (row.action === 'snooze_30m') {
      snoozeCount += 1;
    } else if (row.action === 'rejected_draft_approval') {
      rejectedApprovals.push(row.summary || label);
    } else if (row.action === 'undone_auto_action') {
      undoneAutos.push(row.summary || label);
    }
  }

  const lines: string[] = [];
  if (helpfulTopics.size > 0) {
    const top = [...helpfulTopics.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([k, n]) => `${k}(${n}次认可)`);
    lines.push(`- 用户认可的主动提醒主题：${top.join('、')}`);
  }
  if (mutedTopics.size > 0) {
    const top = [...mutedTopics.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([k, n]) => `${k}(${n}次要求少推)`);
    lines.push(`- 用户明确反感/要求减少的主题（请极度克制，优先 silent 或仅写 Feed）：${top.join('、')}`);
  }
  if (rejectedApprovals.length > 0) {
    lines.push(
      `- 用户近期拒绝过的主动行动草稿（避免再次提出类似操作）：${rejectedApprovals.slice(0, 4).join('；')}`,
    );
  }
  if (undoneAutos.length > 0) {
    lines.push(
      `- 用户撤销过的自动静默操作（此类操作请改用 silent 或 create_idea）：${undoneAutos.slice(0, 4).join('；')}`,
    );
  }
  if (snoozeCount >= 3) {
    lines.push(`- 用户近 ${days} 天内 ${snoozeCount} 次点击“稍后提醒”，对非紧急打断的时机较敏感。`);
  }

  return lines.length > 0 ? lines.join('\n') : '暂无显式反馈记录，请遵循默认克制策略。';
}

// ---------------------------------------------------------------------------
// Proactive Brain observability traces
// ---------------------------------------------------------------------------

export type BrainRunRecord = {
  id: string;
  triggerKind: string;
  triggerSummary: string;
  inputFingerprint: string;
  toolsUsed: string[];
  action: string;
  urgency: string;
  confidence: number;
  dedupTopic?: string;
  reasoning: string;
  title?: string;
  message?: string;
  outcome: string;
  elapsedMs: number;
  estimatedCostCny: number;
  createdAt: string;
};

export async function recordBrainRun(input: Omit<BrainRunRecord, 'id' | 'createdAt'>): Promise<BrainRunRecord> {
  const record: BrainRunRecord = {
    id: `brain-${crypto.randomUUID()}`,
    ...input,
    createdAt: new Date().toISOString(),
  };
  await db.insert(proactiveBrainRuns).values({
    id: record.id,
    triggerKind: record.triggerKind,
    triggerSummary: record.triggerSummary,
    inputFingerprint: record.inputFingerprint,
    toolsUsed: record.toolsUsed,
    action: record.action,
    urgency: record.urgency,
    confidence: record.confidence,
    dedupTopic: record.dedupTopic ?? null,
    reasoning: record.reasoning,
    title: record.title ?? null,
    message: record.message ?? null,
    outcome: record.outcome,
    elapsedMs: record.elapsedMs,
    estimatedCostCny: record.estimatedCostCny,
    createdAt: record.createdAt,
  });
  return record;
}

export async function listBrainRuns(limit = 30): Promise<BrainRunRecord[]> {
  const rows = await db
    .select()
    .from(proactiveBrainRuns)
    .orderBy(desc(proactiveBrainRuns.createdAt))
    .limit(Math.min(Math.max(limit, 1), 100));
  return rows.map((row) => ({
    id: row.id,
    triggerKind: row.triggerKind,
    triggerSummary: row.triggerSummary,
    inputFingerprint: row.inputFingerprint,
    toolsUsed: row.toolsUsed ?? [],
    action: row.action,
    urgency: row.urgency,
    confidence: row.confidence,
    dedupTopic: row.dedupTopic ?? undefined,
    reasoning: row.reasoning,
    title: row.title ?? undefined,
    message: row.message ?? undefined,
    outcome: row.outcome,
    elapsedMs: row.elapsedMs,
    estimatedCostCny: row.estimatedCostCny,
    createdAt: row.createdAt,
  }));
}

export async function getLastBrainRunFingerprint(): Promise<string | null> {
  const rows = await db
    .select({ inputFingerprint: proactiveBrainRuns.inputFingerprint })
    .from(proactiveBrainRuns)
    .orderBy(desc(proactiveBrainRuns.createdAt))
    .limit(1);
  return rows[0]?.inputFingerprint ?? null;
}

/** Drops notices older than a day or past their explicit `expiresAt`. */
export async function pruneDeferred(now = new Date()): Promise<number> {
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - 864e5).toISOString();
  const all = await db.select().from(proactiveDeferred);
  let removed = 0;
  for (const row of all) {
    const expired = Boolean(row.expiresAt && row.expiresAt <= nowIso);
    const stale = row.deliverAfter <= cutoff;
    if (expired || stale) {
      await removeDeferred(row.id);
      removed += 1;
    }
  }
  return removed;
}
