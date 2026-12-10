import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Business data schema.
 *
 * This file is the single source of truth for the muse-bot data layer. Every
 * runtime repository query goes through Drizzle so types follow the tables and
 * writes can be wrapped in transactions.
 *
 * JSON columns use `mode: 'json'` so callers never hand-serialize.
 */

// ==================== A. Devices & live sensing ====================

export const userDevices = sqliteTable('user_devices', {
  deviceId: text('device_id').primaryKey(),
  userId: text('user_id').notNull().default('owner'),
  platform: text('platform').notNull(),
  expoPushToken: text('expo_push_token'),
  isPrimary: integer('is_primary', { mode: 'boolean' }).notNull().default(true),
  lastSeenAt: text('last_seen_at').notNull(),
});

export const deviceTokens = sqliteTable('device_tokens', {
  token: text('token').primaryKey(),
  platform: text('platform').notNull(),
  createdAt: text('created_at').notNull(),
});

export const notificationEvents = sqliteTable('notification_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  kind: text('kind').notNull(),
  reference: text('reference').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  createdAt: text('created_at').notNull(),
});

export const liveSnapshots = sqliteTable('live_snapshots', {
  userId: text('user_id').primaryKey(),
  snapshot: text('snapshot_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const contextEvents = sqliteTable(
  'context_events',
  {
    eventId: text('event_id').primaryKey(),
    kind: text('kind').notNull(),
    payload: text('payload_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    occurredAt: text('occurred_at').notNull(),
  },
  (t) => [index('idx_context_events_kind_time').on(t.kind, t.occurredAt)],
);

export const userSettings = sqliteTable('user_settings', {
  userId: text('user_id').primaryKey(),
  proactivity: text('proactivity').notNull().default('balanced'),
  quietHours: text('quiet_hours_json', { mode: 'json' })
    .$type<{ enabled: boolean; start: string; end: string }>()
    .notNull(),
  /**
   * Per-connector read/write switches, keyed by connector id.
   *
   * Lives here rather than in its own table because it is a handful of booleans
   * that the agent reads on every turn; a join per turn would be wasted work.
   */
  connectors: text('connectors_json', { mode: 'json' })
    .$type<Record<string, { read: boolean; write: boolean }>>()
    .default({}),
  shadowMode: integer('shadow_mode', { mode: 'boolean' }).notNull().default(false),
  dailyBudgetCny: real('daily_budget_cny'),
  modelPreference: text('model_preference_json', { mode: 'json' }).$type<{
    mode: 'auto' | 'manual';
    modelId: string | null;
    thinkingLevel: 'off' | 'low' | 'medium' | 'high';
  }>(),
  updatedAt: text('updated_at').notNull(),
});

export const cloudModels = sqliteTable('cloud_models', {
  id: text('id').primaryKey(),
  label: text('label').notNull(),
  description: text('description').notNull().default(''),
  tier: text('tier').notNull().default('standard'),
  supportsThinking: integer('supports_thinking', { mode: 'boolean' }).notNull().default(true),
  supportsVision: integer('supports_vision', { mode: 'boolean' }).notNull().default(false),
  costHint: text('cost_hint').notNull().default(''),
  isPreset: integer('is_preset', { mode: 'boolean' }).notNull().default(false),
  hidden: integer('hidden', { mode: 'boolean' }).notNull().default(false),
  updatedAt: text('updated_at').notNull(),
});

// ==================== B. Threads, approvals, spaces ====================

export const threads = sqliteTable('threads', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  isMain: integer('is_main', { mode: 'boolean' }).notNull().default(false),
  status: text('status').notNull().default('idle'),
  updatedAt: text('updated_at').notNull(),
});

export const chatMessages = sqliteTable(
  'chat_messages',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id').notNull(),
    role: text('role').notNull(),
    parts: text('parts_json', { mode: 'json' }).$type<unknown[]>().notNull(),
    seq: integer('seq').notNull().default(0),
    status: text('status').notNull().default('done'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_chat_messages_thread_time').on(t.threadId, t.createdAt)],
);

export const chatMessageEvents = sqliteTable(
  'chat_message_events',
  {
    messageId: text('message_id').notNull(),
    seq: integer('seq').notNull(),
    chunk: text('chunk_json', { mode: 'json' }).$type<unknown>().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_message_events_seq').on(t.messageId, t.seq)],
);

export const approvals = sqliteTable('approvals', {
  id: text('id').primaryKey(),
  threadId: text('thread_id').notNull(),
  actionType: text('action_type').notNull(),
  payload: text('payload_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  scope: text('scope').notNull().default('once'),
  status: text('status').notNull().default('pending'),
  createdAt: text('created_at').notNull(),
  resolvedAt: text('resolved_at'),
});

export const ideas = sqliteTable('ideas', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  category: text('category').notNull(),
  isDaily: integer('is_daily', { mode: 'boolean' }).notNull().default(false),
  contextHint: text('context_hint'),
  promptToRun: text('prompt_to_run').notNull(),
  status: text('status').notNull().default('active'),
  createdAt: text('created_at').notNull(),
});

export const goals = sqliteTable('goals', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  progress: integer('progress').notNull().default(0),
  status: text('status').notNull().default('active'),
  scheduleLabel: text('schedule_label'),
  steps: text('steps_json', { mode: 'json' })
    .$type<Array<{ id: string; text: string; done: boolean }>>()
    .notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const feedEditions = sqliteTable('feed_editions', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  editionLabel: text('edition_label').notNull(),
  bullets: text('bullets_json', { mode: 'json' }).$type<string[]>().notNull(),
  isRead: integer('is_read', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
});

export const artifacts = sqliteTable('artifacts', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  type: text('type').notNull(),
  summary: text('summary').notNull(),
  htmlContent: text('html_content'),
  fileUrl: text('file_url'),
  goalId: text('goal_id'),
  version: integer('version').notNull().default(1),
  updatedAt: text('updated_at').notNull(),
});

// ==================== C. Layered memory (L1/L2) ====================

export const memoryEpisodes = sqliteTable('memory_episodes', {
  id: text('id').primaryKey(),
  summary: text('summary').notNull(),
  category: text('category').notNull(),
  sourceThreadId: text('source_thread_id'),
  importance: integer('importance').notNull().default(2),
  occurredAt: text('occurred_at').notNull(),
  expiresAt: text('expires_at'),
});

export const memoryFacts = sqliteTable(
  'memory_facts',
  {
    id: text('id').primaryKey(),
    category: text('category').notNull(),
    factKey: text('fact_key').notNull(),
    content: text('content').notNull(),
    confidence: real('confidence').notNull().default(0.8),
    visibility: text('visibility').notNull().default('private'),
    sourceRef: text('source_ref'),
    status: text('status').notNull().default('active'),
    supersededBy: text('superseded_by'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_facts_active').on(t.status, t.category)],
);

export const memoryFiles = sqliteTable('memory_files', {
  name: text('name').primaryKey(),
  content: text('content').notNull(),
  updatedAt: text('updated_at').notNull(),
});

// ==================== D. Workflows, skills, audit, budget ====================

export const userWorkflows = sqliteTable('user_workflows', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  definition: text('definition_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  timezone: text('timezone'),
  nextRunAt: text('next_run_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const schedulerJobs = sqliteTable('scheduler_jobs', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  cronExpr: text('cron_expr').notNull(),
  timezone: text('timezone').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  nextRunAt: text('next_run_at'),
  lastRunAt: text('last_run_at'),
  lastStatus: text('last_status'),
  lastError: text('last_error'),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  retryAt: text('retry_at'),
  leaseOwner: text('lease_owner'),
  leaseUntil: integer('lease_until'),
  updatedAt: text('updated_at').notNull(),
});

export const workflowRuns = sqliteTable(
  'workflow_runs',
  {
    id: text('id').primaryKey(),
    workflowId: text('workflow_id').notNull(),
    status: text('status').notNull(),
    logs: text('logs_json', { mode: 'json' }).$type<unknown[]>().notNull(),
    outputRef: text('output_ref'),
    /**
     * Mastra run id, when this run is backed by a native workflow.
     *
     * The business run id and the engine run id are separate on purpose: the
     * former is what the app polls, the latter is what `resume()` needs. Storing
     * the mapping is what lets an approval posted hours later, after a restart,
     * find the suspended snapshot again.
     */
    mastraRunId: text('mastra_run_id'),
    /** Step the engine is parked on, so resume targets it directly. */
    suspendedStepId: text('suspended_step_id'),
    /**
     * Which registered workflow owns this run.
     *
     * Stored rather than assumed: two engines (automation, parallel plan) share
     * the resume path, and hardcoding one name would silently send the other
     * workflow's approvals to the wrong place.
     */
    workflowName: text('workflow_name'),
    /** Approval currently gating this run; cleared once consumed. */
    pendingApprovalId: text('pending_approval_id'),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
  },
  (t) => [
    index('idx_workflow_runs_workflow').on(t.workflowId, t.startedAt),
    index('idx_workflow_runs_approval').on(t.pendingApprovalId),
  ],
);

export const executionTraces = sqliteTable('execution_traces', {
  id: text('id').primaryKey(),
  threadId: text('thread_id').notNull(),
  intentSummary: text('intent_summary').notNull(),
  toolSequence: text('tool_sequence_json', { mode: 'json' }).$type<string[]>().notNull(),
  stepCount: integer('step_count').notNull(),
  hadUserCorrection: integer('had_user_correction', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
});

export const userSkills = sqliteTable('user_skills', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  slashCommand: text('slash_command').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull(),
  triggerHints: text('trigger_hints_json', { mode: 'json' }).$type<string[]>().notNull(),
  instructionsMd: text('instructions_md').notNull(),
  requiredTools: text('required_tools_json', { mode: 'json' }).$type<string[]>().notNull(),
  status: text('status').notNull().default('candidate'),
  version: integer('version').notNull().default(1),
  usageCount: integer('usage_count').notNull().default(0),
  updatedAt: text('updated_at').notNull(),
});

export const actionAuditLog = sqliteTable('action_audit_log', {
  id: text('id').primaryKey(),
  runId: text('run_id').notNull(),
  actionType: text('action_type').notNull(),
  summary: text('summary').notNull(),
  isReversible: integer('is_reversible', { mode: 'boolean' }).notNull(),
  beforeSnapshot: text('before_snapshot_json', { mode: 'json' }).$type<Record<string, unknown> | null>(),
  afterSnapshot: text('after_snapshot_json', { mode: 'json' }).$type<Record<string, unknown> | null>(),
  rollbackStatus: text('rollback_status').notNull().default('none'),
  createdAt: text('created_at').notNull(),
  rolledBackAt: text('rolled_back_at'),
});

export const dailyTokenUsage = sqliteTable('daily_token_usage', {
  dateKey: text('date_key').primaryKey(),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cachedTokens: integer('cached_tokens').notNull().default(0),
  estimatedCostCny: real('estimated_cost_cny').notNull().default(0),
  proactiveCostCny: real('proactive_cost_cny').notNull().default(0),
  backgroundPaused: integer('background_paused', { mode: 'boolean' }).notNull().default(false),
  updatedAt: text('updated_at').notNull(),
});

// ==================== E. Proactive delivery state ====================

/**
 * Per-signal cooldown bookkeeping.
 *
 * This used to be a plain `Record<string, number>` in module scope, which meant
 * every `tsx watch` reload or redeploy wiped it and the user got the same
 * "出门提醒" again immediately. Persisting it is what makes the cooldown real.
 */
export const proactiveCooldowns = sqliteTable('proactive_cooldowns', {
  /** Event type, e.g. `geofence.exit`. */
  eventType: text('event_type').primaryKey(),
  /** Epoch ms of the last delivery, kept as integer for cheap comparisons. */
  lastDeliveredAt: integer('last_delivered_at').notNull(),
});

/**
 * Daily interruption budget.
 *
 * The spec caps how many times Muse may speak per day; without a stored counter
 * a restart would silently reset the allowance and the "每日打扰预算" promise
 * would not hold.
 */
export const proactiveDailyBudget = sqliteTable('proactive_daily_budget', {
  dateKey: text('date_key').primaryKey(),
  /** Notifications that actually interrupted the user (tier >= 2). */
  interruptions: integer('interruptions').notNull().default(0),
  /** Proactive draft approval cards pushed today (hard capped at 2/day). */
  proactiveDraftApprovals: integer('proactive_draft_approvals').notNull().default(0),
  updatedAt: text('updated_at').notNull(),
});

/**
 * Signals held back while the user was in a meeting, driving, on a call or in
 * quiet hours.
 *
 * These are not discarded: the whole point of a "管家" is to mention the thing
 * later instead of nagging now. The scheduler drains this queue when the block
 * clears.
 */
export const proactiveDeferred = sqliteTable(
  'proactive_deferred',
  {
    id: text('id').primaryKey(),
    eventType: text('event_type').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    /** Why it was deferred: meeting / driving / on_call / quiet_hours. */
    reason: text('reason').notNull(),
    /** Semantic dedup topic chosen by the Proactive Brain. */
    dedupTopic: text('dedup_topic'),
    /** ISO time after which it may be delivered. */
    deliverAfter: text('deliver_after').notNull(),
    /** ISO deadline after which the reminder is stale and dropped silently. */
    expiresAt: text('expires_at'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_proactive_deferred_due').on(t.deliverAfter)],
);

/**
 * Full observability trace for every Proactive Brain wakeup.
 *
 * Lets the user inspect why Muse stayed silent, what read-only verification
 * tools it called, what confidence score it assigned, and whether shadow mode
 * held the delivery back.
 */
export const proactiveBrainRuns = sqliteTable(
  'proactive_brain_runs',
  {
    id: text('id').primaryKey(),
    triggerKind: text('trigger_kind').notNull(),
    triggerSummary: text('trigger_summary').notNull(),
    inputFingerprint: text('input_fingerprint').notNull(),
    toolsUsed: text('tools_used_json', { mode: 'json' }).$type<string[]>().notNull(),
    action: text('action').notNull(),
    urgency: text('urgency').notNull().default('low'),
    confidence: real('confidence').notNull().default(0),
    dedupTopic: text('dedup_topic'),
    reasoning: text('reasoning').notNull(),
    title: text('title'),
    message: text('message'),
    outcome: text('outcome').notNull(),
    elapsedMs: integer('elapsed_ms').notNull().default(0),
    estimatedCostCny: real('estimated_cost_cny').notNull().default(0),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_brain_runs_created').on(t.createdAt)],
);

/**
 * User feedback log feeding `<user_proactive_preferences>` in the Brain prompt.
 */
export const proactiveFeedbackLog = sqliteTable(
  'proactive_feedback_log',
  {
    id: text('id').primaryKey(),
    action: text('action').notNull(),
    eventType: text('event_type').notNull(),
    dedupTopic: text('dedup_topic'),
    summary: text('summary'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_proactive_feedback_created').on(t.createdAt)],
);

/**
 * Live index for multi-lane plans.
 *
 * Only the index and the latest card snapshot live here; per-lane progress
 * snapshots are the engine's job (`LibSQLStore`). Writing a second checkpoint
 * state machine in the business database is exactly what this migration exists
 * to remove.
 */
export const parallelPlanRuns = sqliteTable(
  'parallel_plan_runs',
  {
    planId: text('plan_id').primaryKey(),
    threadId: text('thread_id').notNull(),
    goalSummary: text('goal_summary').notNull(),
    mastraRunId: text('mastra_run_id'),
    status: text('status').notNull().default('running'),
    /** Latest `ParallelPlanState`, so a reconnecting client can re-render. */
    state: text('state_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('idx_parallel_plan_thread').on(t.threadId, t.updatedAt)],
);

/**
 * Zero-risk interaction answers (choice cards, input forms, takeover prompts).
 *
 * Approvals have their own table because they gate execution. These do not gate
 * anything at the server — the answer simply needs to survive long enough to be
 * delivered, and to be resumeable when a workflow step is waiting on it.
 */
export const interactions = sqliteTable(
  'interactions',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('pending'),
    /** Raw answer the client sent back. */
    value: text('value_json', { mode: 'json' }).$type<unknown>(),
    /** Human-readable line shown when the card collapses. */
    displayLabel: text('display_label'),
    /**
     * Set only when a workflow step is parked on this answer. Approvals solved
     * the same problem with `pending_approval_id`; an interaction that nothing
     * is waiting on simply has these null and the client forwards the answer as
     * a normal chat turn.
     */
    workflowName: text('workflow_name'),
    mastraRunId: text('mastra_run_id'),
    suspendedStepId: text('suspended_step_id'),
    createdAt: text('created_at').notNull(),
    resolvedAt: text('resolved_at'),
  },
  (t) => [index('idx_interactions_thread').on(t.threadId, t.createdAt)],
);

export const schema = {
  userDevices,
  deviceTokens,
  notificationEvents,
  liveSnapshots,
  contextEvents,
  userSettings,
  threads,
  chatMessages,
  chatMessageEvents,
  approvals,
  ideas,
  goals,
  feedEditions,
  artifacts,
  memoryEpisodes,
  memoryFacts,
  memoryFiles,
  userWorkflows,
  workflowRuns,
  schedulerJobs,
  executionTraces,
  userSkills,
  actionAuditLog,
  dailyTokenUsage,
  proactiveCooldowns,
  proactiveDailyBudget,
  proactiveDeferred,
  proactiveBrainRuns,
  proactiveFeedbackLog,
};
