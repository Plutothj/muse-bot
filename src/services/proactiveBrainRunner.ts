import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { defaultModel, fastModel } from '../mastra/config.js';
import {
  proactiveBrainDecisionSchema,
  type ProactiveBrainDecision,
} from '../mastra/agents/proactive-brain.js';
import {
  createApproval,
  getGoalRow,
  patchGoal,
  upsertFeed,
  upsertIdea,
} from '../storage/spaces.js';
import type { IdeaRecord } from '../types/spaces.js';
import { deliverToUser } from '../ws/deviceHub.js';
import {
  buildAtomicWorldState,
  formatWorldStatePrompt,
  importantDateContextIsCurrent,
  type AtomicWorldState,
  type BrainTrigger,
} from './atomicContextBuilder.js';
import { pendingApprovalCount } from './approvalBroker.js';
import { setPendingApprovalCount } from './agentStatus.js';
import { decideProactive, evaluateContextBlock } from './proactiveEngine.js';
import {
  claimInterruptionSlot,
  claimProactiveDraftApprovalSlot,
  deferNotice,
  getLastBrainRunFingerprint,
  isTopicInCooldown,
  loadCooldowns,
  recordBrainRun,
  recordCooldown,
  recordTopicCooldown,
  type BrainRunRecord,
} from './proactiveState.js';
import { recordAction } from './rollbackEngine.js';
import { pushToClients } from './serverPush.js';
import { isProactiveBudgetPaused, recordProactiveUsage } from './tokenBudget.js';
import { getRainOutlook } from './weather.js';
import { importantDatesFingerprint } from './importantDates.js';

/**
 * Two-stage Proactive Perception Brain runner.
 *
 * Pipeline:
 *   1. Hard Physics Gate (zero LLM cost): heartbeat filter, `off` mode,
 *      separate 30% proactive budget cap, and no-delta fingerprint short-circuit
 *      for routine patrols.
 *   2. Stage 1 (`proactiveBrainAgent` on `fastModel`, max 3 tool steps):
 *      cross-references atomic world state + optional read-only verification tools.
 *   3. Code-enforced Guardrails: semantic topic dedup, `balanced` confidence
 *      gate (>=0.72), `draft_approval` high-bar gate (>=0.85, max 2/day,
 *      physical context check), and Shadow Mode / dry-run holdback.
 *   4. Stage 2 (`proactiveRefinerAgent` on `defaultModel`): invoked ONLY when
 *      actually delivering high-value briefs, alerts, or draft approvals.
 *   5. 3-Tier Execution + full trace persisted to `proactive_brain_runs`.
 */

const STAGE1_TIMEOUT_MS = Number(process.env.PROACTIVE_BRAIN_TIMEOUT_MS ?? 18_000);
const STAGE2_TIMEOUT_MS = Number(process.env.PROACTIVE_REFINER_TIMEOUT_MS ?? 12_000);

const refinedCopySchema = z.object({
  title: z.string(),
  message: z.string(),
  summaryBullets: z.array(z.string()).optional(),
  details: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  executionInstruction: z.string().optional(),
});

export type BrainRunResult = {
  skipped: boolean;
  reason?: string;
  outcome: string;
  decision?: ProactiveBrainDecision;
  run?: BrainRunRecord;
  worldSummary?: {
    localTimeText: string;
    city?: string;
    placeName?: string;
    activity?: string;
    noticesCount: number;
    missedCallsCount: number;
    activeGoalsCount: number;
    fingerprint: string;
  };
};

type AgentGenerateResult = {
  object?: unknown;
  text?: string;
  toolCalls?: Array<{ toolName?: string; payload?: { toolName?: string } }>;
  steps?: Array<{
    toolCalls?: Array<{ toolName?: string; payload?: { toolName?: string } }>;
  }>;
  totalUsage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number };
  usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number };
};

/** Serializes automatic background runs so burst sensor events don't overlap. */
let autoRunQueue: Promise<unknown> = Promise.resolve();

function extractToolsUsed(result: AgentGenerateResult): string[] {
  const names = new Set<string>();
  for (const call of result.toolCalls ?? []) {
    const name = call.toolName ?? call.payload?.toolName;
    if (name) names.add(name);
  }
  for (const step of result.steps ?? []) {
    for (const call of step.toolCalls ?? []) {
      const name = call.toolName ?? call.payload?.toolName;
      if (name) names.add(name);
    }
  }
  return [...names];
}

function extractUsage(result: AgentGenerateResult): {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
} {
  const src = result.totalUsage ?? result.usage ?? {};
  return {
    inputTokens: Number(src.inputTokens ?? 0) || 0,
    outputTokens: Number(src.outputTokens ?? 0) || 0,
    cachedTokens: Number(src.cachedInputTokens ?? 0) || 0,
  };
}

function parseLooseDecision(text: string): ProactiveBrainDecision | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return proactiveBrainDecisionSchema.parse(JSON.parse(text.slice(start, end + 1)));
  } catch {
    return null;
  }
}

function mapIdeaCategory(raw?: string): IdeaRecord['category'] {
  switch (raw) {
    case 'health':
      return 'health';
    case 'finance':
      return 'finance';
    case 'life':
      return 'daily';
    case 'shopping':
      return 'shopping';
    default:
      return 'productivity';
  }
}

function mapApprovalActionType(kind?: string): string {
  switch (kind) {
    case 'send_sms_draft':
      return 'send_sms';
    case 'place_call_draft':
      return 'place_call';
    case 'reply_notification_draft':
      return 'reply_notification';
    case 'calendar_write_draft':
      return 'calendar_write';
    default:
      return 'other';
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Pure guardrail evaluation exported for unit tests as well as runtime enforcement.
 */
export function applyBrainPolicyGuardrails(input: {
  decision: ProactiveBrainDecision;
  level: AtomicWorldState['settings']['level'];
  contextBlockedReason: string | null;
  draftApprovalsExhausted: boolean;
  topicInCooldown: boolean;
  isManualProbe: boolean;
}): {
  effectiveAction: ProactiveBrainDecision['action'];
  guardrailNote?: string;
} {
  const { decision, level, contextBlockedReason, draftApprovalsExhausted, topicInCooldown, isManualProbe } = input;

  if (decision.action === 'silent') {
    return { effectiveAction: 'silent' };
  }

  if (!isManualProbe && topicInCooldown) {
    return { effectiveAction: 'silent', guardrailNote: 'deduped_topic' };
  }

  // `urgent_only` only allows high/critical alerts with high confidence.
  if (level === 'urgent_only') {
    const isUrgent =
      (decision.urgency === 'critical' || decision.urgency === 'high') && decision.confidence >= 0.85;
    if (!isUrgent && (decision.action === 'notify_user' || decision.action === 'draft_approval')) {
      return { effectiveAction: 'write_feed', guardrailNote: 'downgraded_urgent_only' };
    }
  }

  // `draft_approval` strict restraint: confidence >= 0.85, max 2/day, never pierce physical quiet/meeting/call/driving.
  if (decision.action === 'draft_approval') {
    if (decision.confidence < 0.85) {
      return { effectiveAction: 'create_idea', guardrailNote: 'downgraded_draft_low_confidence' };
    }
    if (draftApprovalsExhausted) {
      return { effectiveAction: 'create_idea', guardrailNote: 'downgraded_draft_daily_cap' };
    }
    if (contextBlockedReason) {
      return { effectiveAction: 'create_idea', guardrailNote: `downgraded_draft_${contextBlockedReason}` };
    }
    return { effectiveAction: 'draft_approval' };
  }

  // `balanced` confidence threshold for direct interruptions (Decision #5).
  // Patrol `checkin_` openers are exempt: a caring opener is low-stakes by
  // design (no fact claim to be wrong about beyond its hook), and the hook
  // topic cooldown + daily interruption budget still bound them.
  const isCheckin = decision.dedupTopic?.startsWith('checkin_') ?? false;
  if (
    level === 'balanced' &&
    !isCheckin &&
    decision.action === 'notify_user' &&
    decision.urgency !== 'critical' &&
    decision.confidence < 0.72
  ) {
    return { effectiveAction: 'write_feed', guardrailNote: 'downgraded_low_confidence_feed' };
  }

  // Physical context gate for direct interruptions.
  if (decision.action === 'notify_user' && decision.urgency !== 'critical' && contextBlockedReason) {
    return { effectiveAction: 'defer_until_free', guardrailNote: `deferred_${contextBlockedReason}` };
  }

  return { effectiveAction: decision.action };
}

/**
 * Stage 2 refiner on `defaultModel`: polishes copy & action details only when
 * the Brain actually commits to an impactful delivery.
 */
async function refineWithDefaultModel(
  world: AtomicWorldState,
  decision: ProactiveBrainDecision,
  effectiveAction: ProactiveBrainDecision['action'],
): Promise<{ decision: ProactiveBrainDecision; costCny: number }> {
  const needsRefine =
    effectiveAction === 'draft_approval' ||
    world.trigger.kind === 'morning_brief' ||
    world.trigger.kind === 'evening_recap' ||
    (defaultModel !== fastModel &&
      (effectiveAction === 'notify_user' || effectiveAction === 'auto_execute_reversible'));

  if (!needsRefine) return { decision, costCny: 0 };

  try {
    const { mastra } = await import('../mastra/index.js');
    const refiner = mastra.getAgent('proactiveRefinerAgent') as unknown as {
      generate: (
        prompt: string,
        options?: { structuredOutput?: { schema: typeof refinedCopySchema } },
      ) => Promise<AgentGenerateResult>;
    };

    const prompt = [
      `触发来源：${world.triggerSummary}`,
      `行动类型：${effectiveAction}`,
      `Stage-1 推理：${decision.reasoning}`,
      `Stage-1 草案：${JSON.stringify({
        title: decision.title,
        message: decision.message,
        summaryBullets: decision.summaryBullets,
        proposedAction: decision.proposedAction,
      })}`,
      '请润色标题、正文与明细参数，保持管家克制口吻，不编造任何未给出的信息。',
    ].join('\n');

    const res = await withTimeout(
      refiner.generate(prompt, { structuredOutput: { schema: refinedCopySchema } }),
      STAGE2_TIMEOUT_MS,
      'proactive-refiner',
    );
    const usage = extractUsage(res);
    const { costCny } = await recordProactiveUsage(usage);

    const refined = res.object as z.infer<typeof refinedCopySchema> | undefined;
    if (!refined) return { decision, costCny };

    return {
      costCny,
      decision: {
        ...decision,
        title: refined.title || decision.title,
        message: refined.message || decision.message,
        summaryBullets: refined.summaryBullets?.length ? refined.summaryBullets : decision.summaryBullets,
        proposedAction: decision.proposedAction
          ? {
              ...decision.proposedAction,
              details: refined.details?.length ? refined.details : decision.proposedAction.details,
              executionInstruction:
                refined.executionInstruction || decision.proposedAction.executionInstruction,
            }
          : undefined,
      },
    };
  } catch (error) {
    console.warn('[proactiveBrain] stage-2 refiner failed, keeping stage-1 copy', error);
    return { decision, costCny: 0 };
  }
}

/**
 * Minimal deterministic fallback used ONLY when Stage 1 LLM errors or times out.
 */
async function fallbackRuleOnError(
  world: AtomicWorldState,
  elapsedMs: number,
  errorReason: string,
): Promise<BrainRunResult> {
  if (world.trigger.kind !== 'event') {
    const run = await recordBrainRun({
      triggerKind: world.trigger.kind,
      triggerSummary: world.triggerSummary,
      inputFingerprint: world.fingerprint,
      toolsUsed: [],
      action: 'silent',
      urgency: 'low',
      confidence: 0,
      reasoning: `大脑调用异常已安全静默：${errorReason}`,
      outcome: 'fallback_error',
      elapsedMs,
      estimatedCostCny: 0,
    });
    return { skipped: false, outcome: 'fallback_error', run };
  }

  const event = world.trigger.event;
  let rainSummary: string | undefined;
  if (event.type === 'geofence.exit') {
    const city =
      (typeof event.payload?.city === 'string' && event.payload.city.trim()) ||
      world.snapshot?.location?.city;
    if (city) {
      const rain = await getRainOutlook({
        city,
        hours: 2,
        threshold: 60,
        lat: world.snapshot?.location?.lat,
        lng: world.snapshot?.location?.lng,
      }).catch(() => null);
      if (rain?.willRain) rainSummary = `刚出门，${rain.summary}，记得带伞。`;
    }
  }

  const cooldowns = await loadCooldowns();
  const rule = decideProactive({
    event,
    snapshot: world.snapshot,
    settings: world.settings,
    lastDelivered: cooldowns,
    rainSummary,
  });

  if (rule.suppressed || rule.tier < 2 || world.settings.shadowMode) {
    const run = await recordBrainRun({
      triggerKind: world.trigger.kind,
      triggerSummary: world.triggerSummary,
      inputFingerprint: world.fingerprint,
      toolsUsed: [],
      action: 'silent',
      urgency: 'low',
      confidence: 0,
      reasoning: `大脑调用异常(${errorReason})，兜底规则判定静默(${rule.reason ?? 'none'})`,
      outcome: world.settings.shadowMode ? 'shadow_fallback' : 'fallback_silent',
      elapsedMs,
      estimatedCostCny: 0,
    });
    return { skipped: false, outcome: run.outcome, run };
  }

  const slot = await claimInterruptionSlot();
  if (!slot) {
    const run = await recordBrainRun({
      triggerKind: world.trigger.kind,
      triggerSummary: world.triggerSummary,
      inputFingerprint: world.fingerprint,
      toolsUsed: [],
      action: 'silent',
      urgency: 'medium',
      confidence: 0.7,
      reasoning: `大脑异常降级兜底，但今日打扰预算已满`,
      outcome: 'fallback_budget_exhausted',
      elapsedMs,
      estimatedCostCny: 0,
    });
    return { skipped: false, outcome: run.outcome, run };
  }

  const text = rule.body ?? rule.title ?? '';
  const title = rule.title ?? 'Muse';
  await recordCooldown(event.type);
  await deliverToUser(
    {
      type: 'thread_message',
      threadId: 'main',
      messageId: `proactive-${randomUUID()}`,
      parts: [
        { type: 'data-proactive-notice', data: { text, title, tier: rule.tier, source: event.type } },
        { type: 'text', text },
      ],
      createdAt: new Date().toISOString(),
    },
    { title, body: text, data: { kind: 'proactive', eventType: event.type, threadId: 'main' } },
  );

  const run = await recordBrainRun({
    triggerKind: world.trigger.kind,
    triggerSummary: world.triggerSummary,
    inputFingerprint: world.fingerprint,
    toolsUsed: [],
    action: 'notify_user',
    urgency: 'high',
    confidence: 0.75,
    dedupTopic: `fallback_${event.type}`,
    reasoning: `大脑调用异常(${errorReason})，触发安全兜底提醒`,
    title,
    message: text,
    outcome: 'fallback_delivered',
    elapsedMs,
    estimatedCostCny: 0,
  });
  return { skipped: false, outcome: 'fallback_delivered', run };
}

async function executeBrainCore(
  trigger: BrainTrigger,
  options: { dryRun?: boolean } = {},
): Promise<BrainRunResult> {
  const startedAt = Date.now();
  const isManualProbe = trigger.kind === 'manual_probe';

  // Hard Physics Gate 1: ignore periodic heartbeat noise completely.
  if (trigger.kind === 'event' && trigger.event.type === 'heartbeat.periodic') {
    return { skipped: true, reason: 'heartbeat_ignored', outcome: 'skipped_heartbeat' };
  }

  // Hard Physics Gate 2: independent proactive daily compute budget (30% cap).
  if (!isManualProbe && (await isProactiveBudgetPaused())) {
    return { skipped: true, reason: 'proactive_budget_paused', outcome: 'skipped_budget' };
  }

  const world = await buildAtomicWorldState(trigger);
  const worldSummary = {
    localTimeText: world.localTimeText,
    city: world.snapshot?.location?.city,
    placeName: world.snapshot?.location?.placeName,
    activity: world.snapshot?.motion?.currentActivity,
    noticesCount: world.snapshot?.localSignals?.recentNotices?.length ?? 0,
    missedCallsCount: world.snapshot?.localSignals?.missedCalls?.length ?? 0,
    activeGoalsCount: world.activeGoalsList.length,
    fingerprint: world.fingerprint,
  };

  // Hard Physics Gate 3: user turned proactivity off.
  if (!isManualProbe && world.settings.level === 'off') {
    return { skipped: true, reason: 'proactivity_off', outcome: 'skipped_off', worldSummary };
  }

  // Hard Physics Gate 4: routine patrol with identical atomic facts -> zero LLM cost.
  if (trigger.kind === 'patrol') {
    const prevFingerprint = await getLastBrainRunFingerprint();
    if (prevFingerprint && prevFingerprint === world.fingerprint) {
      return { skipped: true, reason: 'no_world_delta', outcome: 'skipped_no_delta', worldSummary };
    }
  }

  // --- Stage 1: fastModel Proactive Brain with read-only verification tools ---
  let stage1Decision: ProactiveBrainDecision | null = null;
  let toolsUsed: string[] = [];
  let totalCostCny = 0;

  try {
    const { mastra } = await import('../mastra/index.js');
    const brain = mastra.getAgent('proactiveBrainAgent') as unknown as {
      generate: (
        prompt: string,
        options?: {
          maxSteps?: number;
          structuredOutput?: { schema: typeof proactiveBrainDecisionSchema };
        },
      ) => Promise<AgentGenerateResult>;
    };

    const prompt = formatWorldStatePrompt(world);
    const result = await withTimeout(
      brain.generate(prompt, {
        maxSteps: 3,
        structuredOutput: { schema: proactiveBrainDecisionSchema },
      }),
      STAGE1_TIMEOUT_MS,
      'proactive-brain-stage1',
    );

    toolsUsed = extractToolsUsed(result);
    const usage = extractUsage(result);
    const charged = await recordProactiveUsage(usage);
    totalCostCny += charged.costCny;

    stage1Decision =
      (result.object as ProactiveBrainDecision | undefined) ??
      (result.text ? parseLooseDecision(String(result.text)) : null);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn('[proactiveBrain] stage-1 failed:', msg);
    return fallbackRuleOnError(world, Date.now() - startedAt, msg);
  }

  if (!stage1Decision) {
    return fallbackRuleOnError(world, Date.now() - startedAt, 'unparsable_decision');
  }

  // --- Code-enforced Restraint Guardrails ---
  const now = new Date();
  const contextBlockedReason = evaluateContextBlock(world.snapshot, world.settings, now);
  const topicInCooldown = await isTopicInCooldown(stage1Decision.dedupTopic);

  const { effectiveAction, guardrailNote } = applyBrainPolicyGuardrails({
    decision: stage1Decision,
    level: world.settings.level,
    contextBlockedReason,
    draftApprovalsExhausted: world.budget.draftApprovalsExhausted,
    topicInCooldown,
    isManualProbe,
  });

  // Shadow Mode OR dry-run probe: record complete reasoning trace without touching user surfaces!
  const holdInShadow = world.settings.shadowMode || Boolean(options.dryRun);
  if (holdInShadow) {
    const outcome = options.dryRun ? 'dry_run_probe' : 'shadow';
    const run = await recordBrainRun({
      triggerKind: world.trigger.kind,
      triggerSummary: world.triggerSummary,
      inputFingerprint: world.fingerprint,
      toolsUsed,
      action: effectiveAction,
      urgency: stage1Decision.urgency,
      confidence: stage1Decision.confidence,
      dedupTopic: stage1Decision.dedupTopic,
      reasoning: guardrailNote
        ? `${stage1Decision.reasoning} [护栏: ${guardrailNote}]`
        : stage1Decision.reasoning,
      title: stage1Decision.title,
      message: stage1Decision.message,
      outcome,
      elapsedMs: Date.now() - startedAt,
      estimatedCostCny: totalCostCny,
    });
    return { skipped: false, outcome, decision: stage1Decision, run, worldSummary };
  }

  // Silent or deduped -> record trace and return cheaply.
  if (effectiveAction === 'silent') {
    const outcome = guardrailNote ?? 'silent';
    const run = await recordBrainRun({
      triggerKind: world.trigger.kind,
      triggerSummary: world.triggerSummary,
      inputFingerprint: world.fingerprint,
      toolsUsed,
      action: 'silent',
      urgency: stage1Decision.urgency,
      confidence: stage1Decision.confidence,
      dedupTopic: stage1Decision.dedupTopic,
      reasoning: guardrailNote
        ? `${stage1Decision.reasoning} [护栏: ${guardrailNote}]`
        : stage1Decision.reasoning,
      title: stage1Decision.title,
      message: stage1Decision.message,
      outcome,
      elapsedMs: Date.now() - startedAt,
      estimatedCostCny: totalCostCny,
    });
    return { skipped: false, outcome, decision: stage1Decision, run, worldSummary };
  }

  // --- Stage 2: Escalate to defaultModel for high-value deliveries ---
  const refined = await refineWithDefaultModel(world, stage1Decision, effectiveAction);
  const decision = refined.decision;
  totalCostCny += refined.costCny;

  // User edits, opt-outs and forgetting during either model call invalidate its date evidence.
  if (!(await importantDateContextIsCurrent(world.importantDates))) {
    return { skipped: true, reason: 'important_dates_changed', outcome: 'skipped_stale_memory', worldSummary };
  }

  const title = decision.title?.trim() || 'Muse';
  const body = decision.message?.trim() || title;
  const sourceEventType =
    world.trigger.kind === 'event' ? world.trigger.event.type : `brain.${world.trigger.kind}`;

  // --- Execute 3-Tier Actions ---
  let outcome = 'silent';

  if (effectiveAction === 'write_feed') {
    const feedId =
      world.trigger.kind === 'morning_brief'
        ? `feed-morning-${now.toLocaleDateString('en-CA')}`
        : world.trigger.kind === 'evening_recap'
          ? `feed-evening-${now.toLocaleDateString('en-CA')}`
          : `feed-brain-${randomUUID()}`;
    const editionLabel =
      world.trigger.kind === 'morning_brief'
        ? `早安简报 · ${now.toLocaleDateString('zh-CN')}`
        : world.trigger.kind === 'evening_recap'
          ? `晚安复盘 · ${now.toLocaleDateString('zh-CN')}`
          : now.toLocaleDateString('zh-CN');
    const bullets =
      decision.summaryBullets && decision.summaryBullets.length > 0
        ? decision.summaryBullets
        : [body].filter(Boolean);

    await upsertFeed({ id: feedId, title, editionLabel, summaryBullets: bullets });
    const shouldNotifyBrief =
      world.trigger.kind === 'morning_brief' || world.trigger.kind === 'evening_recap';
    const feedPreview = bullets.join(' · ').slice(0, 140) || body;
    await deliverToUser(
      {
        type: 'thread_message',
        threadId: 'main',
        messageId: feedId,
        parts: [
          {
            type: 'data-feed-updated',
            data: {
              feedId,
              kind: world.trigger.kind,
              title,
              body: feedPreview,
              notify: shouldNotifyBrief,
            },
          },
        ],
        createdAt: now.toISOString(),
      },
      {
        title,
        body: feedPreview,
        data: { kind: 'briefing', feedId },
        identifier: `briefing-${feedId}`,
      },
    );
    await recordTopicCooldown(decision.dedupTopic, decision.cooldownHours);
    outcome = guardrailNote ? `feed (${guardrailNote})` : 'feed';
  } else if (effectiveAction === 'create_idea') {
    const ideaId = `idea-brain-${randomUUID()}`;
    await upsertIdea({
      id: ideaId,
      title,
      description: body,
      category: mapIdeaCategory(decision.ideaCategory),
      isDaily: false,
      contextHint: decision.dedupTopic,
      promptToRun: decision.suggestedPrompt?.trim() || body,
    });
    await recordTopicCooldown(decision.dedupTopic, decision.cooldownHours);
    outcome = guardrailNote ? `idea (${guardrailNote})` : 'idea';
  } else if (effectiveAction === 'auto_execute_reversible') {
    const proposed = decision.proposedAction;
    let executedSummary = '';
    let auditId = '';

    if (proposed?.kind === 'goal_progress_note' && proposed.goalId && proposed.stepText) {
      const prior = await getGoalRow(proposed.goalId);
      if (prior) {
        const nextSteps = [
          ...prior.steps,
          { id: `brain-step-${Date.now().toString(36)}`, text: proposed.stepText, done: false },
        ];
        await patchGoal(prior.id, { steps: nextSteps });
        const audit = await recordAction({
          runId: `proactive-brain:${decision.dedupTopic}`,
          actionType: 'goal_step',
          summary: `主动更新目标「${prior.title}」：${proposed.stepText}`,
          before: { goalId: prior.id, steps: prior.steps, fullRestore: true },
          after: { goalId: prior.id, steps: nextSteps },
          reversible: true,
        });
        auditId = audit.id;
        executedSummary = `已顺手帮你把「${proposed.stepText}」记入目标「${prior.title}」`;
        outcome = 'auto_executed_goal';
      }
    }

    if (!executedSummary) {
      // Safe reversible fallback: write to Feed with rollback audit entry.
      const feedId = `feed-auto-${randomUUID()}`;
      await upsertFeed({
        id: feedId,
        title,
        editionLabel: `Muse 自动记录 · ${now.toLocaleDateString('zh-CN')}`,
        summaryBullets: decision.summaryBullets?.length ? decision.summaryBullets : [body],
      });
      const audit = await recordAction({
        runId: `proactive-brain:${decision.dedupTopic}`,
        actionType: 'feed_write',
        summary: `主动记录动态「${title}」`,
        before: { id: feedId },
        after: { id: feedId, title },
        reversible: true,
      });
      auditId = audit.id;
      executedSummary = body;
      outcome = 'auto_executed_feed';
    }

    // Quietly notify the chat surface with a reversible receipt (never noisy alarm).
    pushToClients({
      type: 'thread_message',
      threadId: 'main',
      messageId: `auto-receipt-${randomUUID()}`,
      parts: [
        {
          type: 'data-proactive-notice',
          data: {
            text: `${executedSummary}（可在活动记录中一键撤销）`,
            title: title || 'Muse 已顺手处理',
            source: sourceEventType,
            dedupTopic: decision.dedupTopic,
            auditId,
          },
        },
        { type: 'text', text: `${executedSummary}（可在活动记录中一键撤销）` },
      ],
      createdAt: now.toISOString(),
    });
    await recordTopicCooldown(decision.dedupTopic, decision.cooldownHours);
  } else if (effectiveAction === 'draft_approval') {
    const slot = await claimProactiveDraftApprovalSlot(now);
    if (!slot) {
      // Race-condition safety: downgrade to Idea if cap hit concurrently.
      await upsertIdea({
        id: `idea-brain-${randomUUID()}`,
        title,
        description: body,
        category: mapIdeaCategory(decision.ideaCategory),
        isDaily: false,
        contextHint: decision.dedupTopic,
        promptToRun: decision.suggestedPrompt?.trim() || decision.proposedAction?.executionInstruction || body,
      });
      await recordTopicCooldown(decision.dedupTopic, decision.cooldownHours);
      outcome = 'idea (draft_cap_race)';
    } else {
      const approvalId = `proactive-apr-${randomUUID()}`;
      const proposed = decision.proposedAction;
      const riskLevel: 'medium' | 'high' =
        proposed?.riskLevel === 'high' ||
        proposed?.kind === 'send_sms_draft' ||
        proposed?.kind === 'place_call_draft' ||
        proposed?.kind === 'reply_notification_draft'
          ? 'high'
          : 'medium';
      const actionType = mapApprovalActionType(proposed?.kind);
      const serviceName = proposed?.serviceName?.trim() || 'Muse 主动建议';
      const details =
        proposed?.details && proposed.details.length > 0
          ? proposed.details
          : [{ label: '建议说明', value: body }];

      const payload: Record<string, unknown> = {
        approvalId,
        threadId: 'main',
        actionType,
        serviceName,
        title,
        riskLevel,
        details,
        allowedScopes: riskLevel === 'high' ? ['once'] : ['once', 'task'],
        selectedScope: 'once',
        proactiveOrigin: true,
        proactiveReason: decision.reasoning,
        dedupTopic: decision.dedupTopic,
        executionInstruction: proposed?.executionInstruction || decision.suggestedPrompt || body,
      };

      await createApproval({
        id: approvalId,
        threadId: 'main',
        actionType,
        payload,
        scope: 'once',
      });
      setPendingApprovalCount(pendingApprovalCount() + 1);

      await deliverToUser(
        { type: 'approval_request', approvalId, threadId: 'main', payload },
        {
          title: `Muse 主动建议：${title}`,
          body,
          data: {
            kind: 'approval',
            approvalId,
            riskLevel,
            proactiveOrigin: true,
            dedupTopic: decision.dedupTopic,
            threadId: 'main',
          },
        },
      );
      await recordTopicCooldown(decision.dedupTopic, decision.cooldownHours);
      outcome = 'draft_approval_sent';
    }
  } else if (effectiveAction === 'defer_until_free') {
    const expiresAt = new Date(now.getTime() + (decision.expiresInMinutes ?? 180) * 60_000);
    await deferNotice({
      eventType: sourceEventType,
      title,
      body,
      reason: contextBlockedReason ?? 'brain_deferred',
      dedupTopic: decision.dedupTopic,
      importantDateFingerprint: importantDatesFingerprint(world.importantDates),
      deliverAfter: new Date(now.getTime() + 20 * 60_000),
      expiresAt,
    });
    await recordTopicCooldown(decision.dedupTopic, Math.min(decision.cooldownHours, 3));
    outcome = guardrailNote ? `deferred (${guardrailNote})` : 'deferred';
  } else if (effectiveAction === 'notify_user') {
    const slot = await claimInterruptionSlot(now);
    if (!slot) {
      // Interruption budget exhausted -> preserve silently in Feed rather than dropping.
      const feedId = `feed-budget-${randomUUID()}`;
      await upsertFeed({
        id: feedId,
        title,
        editionLabel: now.toLocaleDateString('zh-CN'),
        summaryBullets: decision.summaryBullets?.length ? decision.summaryBullets : [body],
      });
      await recordTopicCooldown(decision.dedupTopic, decision.cooldownHours);
      outcome = 'feed (daily_interruption_budget_exhausted)';
    } else {
      const messageId = `proactive-${randomUUID()}`;
      const delivered = await deliverToUser(
        {
          type: 'thread_message',
          threadId: 'main',
          messageId,
          parts: [
            {
              type: 'data-proactive-notice',
              data: {
                text: body,
                title,
                tier: decision.urgency === 'critical' ? 3 : 2,
                source: sourceEventType,
                dedupTopic: decision.dedupTopic,
              },
            },
            { type: 'text', text: body },
          ],
          createdAt: now.toISOString(),
        },
        {
          title,
          body,
          data: {
            kind: 'proactive',
            eventType: sourceEventType,
            dedupTopic: decision.dedupTopic,
            threadId: 'main',
          },
        },
      );
      await recordTopicCooldown(decision.dedupTopic, decision.cooldownHours);
      if (world.trigger.kind === 'event') await recordCooldown(world.trigger.event.type);
      outcome =
        delivered.delivered > 0 ? 'notified_socket' : delivered.pushed ? 'notified_push' : 'notified_stored';
    }
  }

  const run = await recordBrainRun({
    triggerKind: world.trigger.kind,
    triggerSummary: world.triggerSummary,
    inputFingerprint: world.fingerprint,
    toolsUsed,
    action: effectiveAction,
    urgency: decision.urgency,
    confidence: decision.confidence,
    dedupTopic: decision.dedupTopic,
    reasoning: guardrailNote ? `${decision.reasoning} [护栏: ${guardrailNote}]` : decision.reasoning,
    title: decision.title,
    message: decision.message,
    outcome,
    elapsedMs: Date.now() - startedAt,
    estimatedCostCny: totalCostCny,
  });

  console.log(
    `[proactiveBrain] ${world.trigger.kind} -> action=${effectiveAction} conf=${decision.confidence.toFixed(2)} topic=${decision.dedupTopic} outcome=${outcome} tools=[${toolsUsed.join(',')}] (${run.elapsedMs}ms)`,
  );

  return { skipped: false, outcome, decision, run, worldSummary };
}

/**
 * Public entry point. Manual probes run immediately; automatic background
 * wakeups serialize through a lightweight queue so sensor bursts never collide.
 */
export function runProactiveBrain(
  trigger: BrainTrigger,
  options: { dryRun?: boolean } = {},
): Promise<BrainRunResult> {
  if (trigger.kind === 'manual_probe') {
    return executeBrainCore(trigger, options);
  }
  const task = autoRunQueue.then(() => executeBrainCore(trigger, options));
  autoRunQueue = task.catch(() => undefined);
  return task;
}
