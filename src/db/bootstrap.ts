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
  // Per-connector read/write switches (see userSettings in schema.ts).
  await ensureColumn('user_settings', 'connectors_json', "TEXT DEFAULT '{}'");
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
