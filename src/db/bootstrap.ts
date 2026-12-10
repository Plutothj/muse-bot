import { sql } from 'drizzle-orm';

import { db, libsqlClient } from './index.js';

/**
 * Boot-time schema bootstrap.
 *
 * Drizzle owns the typed table definitions; this module keeps the physical
 * schema in step using `CREATE TABLE IF NOT EXISTS`. That is deliberate:
 *
 * - `drizzle-kit push` would rewrite existing tables and could drop the user's
 *   real data;
 * - an existing install upgraded from the pre-Drizzle code already has most
 *   tables, and only the new ones (memory, skills, audit, budget) need adding;
 * - every statement is idempotent, so this is safe to run on every boot.
 *
 * Generate migration diffs with `pnpm db:generate` when the schema changes.
 */
const statements: string[] = [
  // ---- Legacy, still used by notification fallbacks ----
  `CREATE TABLE IF NOT EXISTS device_tokens (
    token TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS notification_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    reference TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  // ---- Devices & sensing ----
  `CREATE TABLE IF NOT EXISTS user_devices (
    device_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL DEFAULT 'owner',
    platform TEXT NOT NULL,
    expo_push_token TEXT,
    is_primary INTEGER DEFAULT 1,
    last_seen_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS live_snapshots (
    user_id TEXT PRIMARY KEY,
    snapshot_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS context_events (
    event_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    occurred_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_context_events_kind_time ON context_events(kind, occurred_at)`,
  `CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY,
    proactivity TEXT NOT NULL DEFAULT 'balanced',
    quiet_hours_json TEXT NOT NULL,
    connectors_json TEXT DEFAULT '{}',
    model_preference_json TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cloud_models (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    tier TEXT NOT NULL DEFAULT 'standard',
    supports_thinking INTEGER NOT NULL DEFAULT 1,
    supports_vision INTEGER NOT NULL DEFAULT 0,
    cost_hint TEXT NOT NULL DEFAULT '',
    is_preset INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`,

  // ---- Threads, messages, approvals ----
  `CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    is_main INTEGER DEFAULT 0,
    status TEXT DEFAULT 'idle',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    role TEXT NOT NULL,
    parts_json TEXT NOT NULL,
    seq INTEGER DEFAULT 0,
    status TEXT DEFAULT 'done',
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_time ON chat_messages(thread_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS chat_message_events (
    message_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    chunk_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (message_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    action_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    scope TEXT DEFAULT 'once',
    status TEXT DEFAULT 'pending',
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,

  // ---- Spaces ----
  `CREATE TABLE IF NOT EXISTS ideas (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    is_daily INTEGER DEFAULT 0,
    context_hint TEXT,
    prompt_to_run TEXT NOT NULL,
    status TEXT DEFAULT 'active',
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS goals (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    progress INTEGER DEFAULT 0,
    status TEXT DEFAULT 'active',
    schedule_label TEXT,
    steps_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS feed_editions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    edition_label TEXT NOT NULL,
    bullets_json TEXT NOT NULL,
    is_read INTEGER DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    type TEXT NOT NULL,
    summary TEXT NOT NULL,
    html_content TEXT,
    file_url TEXT,
    goal_id TEXT,
    version INTEGER DEFAULT 1,
    updated_at TEXT NOT NULL
  )`,

  // ---- Layered memory ----
  `CREATE TABLE IF NOT EXISTS memory_episodes (
    id TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    category TEXT NOT NULL,
    source_thread_id TEXT,
    importance INTEGER DEFAULT 2,
    occurred_at TEXT NOT NULL,
    expires_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS memory_facts (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    fact_key TEXT NOT NULL,
    content TEXT NOT NULL,
    confidence REAL DEFAULT 0.8,
    visibility TEXT DEFAULT 'private',
    source_ref TEXT,
    status TEXT DEFAULT 'active',
    superseded_by TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_facts_active ON memory_facts(status, category)`,
  `CREATE TABLE IF NOT EXISTS memory_files (
    name TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // ---- Workflows ----
  `CREATE TABLE IF NOT EXISTS user_workflows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    definition_json TEXT NOT NULL,
    enabled INTEGER DEFAULT 0,
    consecutive_failures INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS workflow_runs (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    status TEXT NOT NULL,
    logs_json TEXT NOT NULL DEFAULT '[]',
    output_ref TEXT,
    mastra_run_id TEXT,
    suspended_step_id TEXT,
    workflow_name TEXT,
    pending_approval_id TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow ON workflow_runs(workflow_id, started_at)`,

  // ---- Self-evolution & rollback ----
  `CREATE TABLE IF NOT EXISTS execution_traces (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    intent_summary TEXT NOT NULL,
    tool_sequence_json TEXT NOT NULL,
    step_count INTEGER NOT NULL,
    had_user_correction INTEGER DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS user_skills (
    id TEXT PRIMARY KEY,
    slug TEXT UNIQUE NOT NULL,
    slash_command TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    trigger_hints_json TEXT NOT NULL,
    instructions_md TEXT NOT NULL,
    required_tools_json TEXT NOT NULL,
    status TEXT DEFAULT 'candidate',
    version INTEGER DEFAULT 1,
    usage_count INTEGER DEFAULT 0,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS action_audit_log (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    action_type TEXT NOT NULL,
    summary TEXT NOT NULL,
    is_reversible INTEGER NOT NULL,
    before_snapshot_json TEXT,
    after_snapshot_json TEXT,
    rollback_status TEXT DEFAULT 'none',
    created_at TEXT NOT NULL,
    rolled_back_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_created ON action_audit_log(created_at)`,

  // ---- Budget ledger ----
  `CREATE TABLE IF NOT EXISTS daily_token_usage (
    date_key TEXT PRIMARY KEY,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cached_tokens INTEGER DEFAULT 0,
    estimated_cost_cny REAL DEFAULT 0,
    background_paused INTEGER DEFAULT 0,
    updated_at TEXT NOT NULL
  )`,

  // ---- Proactive delivery state ----
  `CREATE TABLE IF NOT EXISTS proactive_cooldowns (
    event_type TEXT PRIMARY KEY,
    last_delivered_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS proactive_daily_budget (
    date_key TEXT PRIMARY KEY,
    interruptions INTEGER DEFAULT 0,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS proactive_deferred (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    reason TEXT NOT NULL,
    dedup_topic TEXT,
    deliver_after TEXT NOT NULL,
    expires_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_proactive_deferred_due ON proactive_deferred(deliver_after)`,
  `CREATE TABLE IF NOT EXISTS proactive_brain_runs (
    id TEXT PRIMARY KEY,
    trigger_kind TEXT NOT NULL,
    trigger_summary TEXT NOT NULL,
    input_fingerprint TEXT NOT NULL,
    tools_used_json TEXT NOT NULL DEFAULT '[]',
    action TEXT NOT NULL,
    urgency TEXT NOT NULL DEFAULT 'low',
    confidence REAL NOT NULL DEFAULT 0,
    dedup_topic TEXT,
    reasoning TEXT NOT NULL,
    title TEXT,
    message TEXT,
    outcome TEXT NOT NULL,
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    estimated_cost_cny REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_brain_runs_created ON proactive_brain_runs(created_at)`,
  `CREATE TABLE IF NOT EXISTS proactive_feedback_log (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    event_type TEXT NOT NULL,
    dedup_topic TEXT,
    summary TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_proactive_feedback_created ON proactive_feedback_log(created_at)`,

  // ---- Parallel plans ----
  // Index + latest card snapshot only. Per-lane progress is snapshotted by the
  // engine into mastra.db; duplicating that here would be the second state
  // machine this migration removes.
  `CREATE TABLE IF NOT EXISTS parallel_plan_runs (
    plan_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    goal_summary TEXT NOT NULL,
    mastra_run_id TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    state_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_parallel_plan_thread ON parallel_plan_runs(thread_id, updated_at)`,

  // ---- Interaction answers (choice / input / takeover) ----
  // Approvals gate execution and live in their own table. These do not gate
  // anything server-side; the row exists so an answer survives long enough to
  // be delivered, and so a workflow step waiting on it can be resumed.
  `CREATE TABLE IF NOT EXISTS interactions (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    value_json TEXT,
    display_label TEXT,
    workflow_name TEXT,
    mastra_run_id TEXT,
    suspended_step_id TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_interactions_thread ON interactions(thread_id, created_at)`,

  // ---- Durable Harness Scheduler ----
  `CREATE TABLE IF NOT EXISTS scheduler_jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    cron_expr TEXT NOT NULL,
    timezone TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at TEXT,
    last_run_at TEXT,
    last_status TEXT,
    last_error TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    retry_at TEXT,
    lease_owner TEXT,
    lease_until INTEGER,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_scheduler_jobs_due ON scheduler_jobs(enabled, next_run_at)`,
];

let initialized: Promise<void> | null = null;

async function run(): Promise<void> {
  for (const statement of statements) {
    await libsqlClient.execute(statement);
  }

  // Columns added after the first release: older databases predate them, and
  // SQLite has no `ADD COLUMN IF NOT EXISTS`.
  await ensureColumn('artifacts', 'version', 'INTEGER DEFAULT 1');
  await ensureColumn('user_workflows', 'description', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn('user_workflows', 'consecutive_failures', 'INTEGER DEFAULT 0');
  await ensureColumn('user_workflows', 'timezone', 'TEXT');
  await ensureColumn('user_workflows', 'next_run_at', 'TEXT');
  // Per-connector read/write switches & custom budget (see userSettings in schema.ts).
  await ensureColumn('user_settings', 'connectors_json', "TEXT DEFAULT '{}'");
  await ensureColumn('user_settings', 'shadow_mode', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('user_settings', 'daily_budget_cny', 'REAL');
  await ensureColumn('user_settings', 'model_preference_json', 'TEXT');
  // Independent proactive brain spend & draft-approval caps + deferred TTLs.
  await ensureColumn('daily_token_usage', 'proactive_cost_cny', 'REAL DEFAULT 0');
  await ensureColumn('proactive_daily_budget', 'proactive_draft_approvals', 'INTEGER DEFAULT 0');
  await ensureColumn('proactive_deferred', 'dedup_topic', 'TEXT');
  await ensureColumn('proactive_deferred', 'expires_at', 'TEXT');
  // Native-workflow linkage (see workflowRuns in schema.ts): without these the
  // engine run id is lost on restart and a suspended approval can never resume.
  await ensureColumn('workflow_runs', 'mastra_run_id', 'TEXT');
  await ensureColumn('workflow_runs', 'suspended_step_id', 'TEXT');
  await ensureColumn('workflow_runs', 'workflow_name', 'TEXT');
  await ensureColumn('workflow_runs', 'pending_approval_id', 'TEXT');
  // Indexed after the column exists: an upgraded database gets the column in
  // the same boot, and `CREATE INDEX` on a missing column aborts the whole
  // bootstrap before the ALTER could run.
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS idx_workflow_runs_approval ON workflow_runs(pending_approval_id)`,
  );

  await recoverInterruptedStreams();
}

/**
 * Marks chat turns that were mid-stream when the process died.
 *
 * A row stuck at `status = 'streaming'` renders as a permanently loading bubble:
 * the client sees a message with no final parts and waits for chunks that will
 * never arrive. Nothing is going to resume it — the model loop died with the
 * process — so boot flips it to `interrupted` and appends a note to the parts so
 * the transcript explains itself instead of looking broken.
 *
 * Runs on every boot and is idempotent: a healthy run never leaves a streaming
 * row behind, because `finalizeMessage` always flips the status in `finally`.
 */
async function recoverInterruptedStreams(): Promise<void> {
  try {
    const rows = await db.all<{ id: string; parts_json: string }>(
      sql`SELECT id, parts_json FROM chat_messages WHERE status = 'streaming'`,
    );
    if (!rows || rows.length === 0) return;

    const note =
      '（服务重启，本次回复在此中断。可以让我继续，或重新提问。）';
    for (const row of rows) {
      let parts: unknown[] = [];
      try {
        parts = JSON.parse(row.parts_json) as unknown[];
      } catch {
        parts = [];
      }
      // Only append when there is real content: an empty streaming row was a
      // request that never produced anything, and a lone note reads as noise.
      const nextParts =
        parts.length > 0 ? [...parts, { type: 'text', text: `\n\n${note}` }] : parts;

      await db.run(sql`
        UPDATE chat_messages
        SET status = 'interrupted', parts_json = ${JSON.stringify(nextParts)}
        WHERE id = ${row.id} AND status = 'streaming'
      `);
    }

    // A thread whose turn died must not keep the header spinning.
    await db.run(sql`UPDATE threads SET status = 'idle' WHERE status = 'running'`);
    console.log(`[boot] recovered ${rows.length} interrupted chat stream(s)`);
  } catch (error) {
    // Recovery is best-effort: a failure here must never stop the server booting.
    console.warn('[boot] interrupted stream recovery failed', error);
  }
}

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  try {
    await db.run(sql.raw(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`));
  } catch {
    // Already present — expected on every boot after the first.
  }
}

/** Initializes every table exactly once per process. */
export function initSchema(): Promise<void> {
  initialized ??= run().catch((error) => {
    initialized = null;
    throw error;
  });
  return initialized;
}
