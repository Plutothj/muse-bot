// One-off migration: copy business tables from the old shared knowledge.db into
// the new dedicated muse.db. Mastra's internal tables are intentionally skipped.
//
// Usage: node --env-file=.env scripts/migrate-business-db.mjs
import { createClient } from '@libsql/client';

const SOURCE = process.env.MIGRATE_FROM ?? 'file:./knowledge.db';
const TARGET = process.env.DATABASE_URL ?? 'file:./muse.db';

/** Business tables only; everything prefixed `mastra_` stays behind. */
const TABLES = [
  'threads',
  'chat_messages',
  'chat_message_events',
  'approvals',
  'ideas',
  'goals',
  'feed_editions',
  'artifacts',
  'live_snapshots',
  'context_events',
  'user_devices',
  'user_settings',
  'device_tokens',
  'notification_events',
  'memory_episodes',
  'memory_facts',
  'memory_files',
  'user_workflows',
  'workflow_runs',
  'execution_traces',
  'user_skills',
  'action_audit_log',
  'daily_token_usage',
];

const source = createClient({ url: SOURCE });
const target = createClient({ url: TARGET });

const targetUrl = TARGET;
if (!targetUrl.startsWith('file:')) {
  console.error('Refusing to run: target is not a local file database.');
  process.exit(1);
}

// Ensure the destination tables exist before copying.
const { initSchema } = await import('../dist/storage/schema.js').catch(async () => {
  console.error('Build first: pnpm build (dist/ is required for the schema bootstrap).');
  process.exit(1);
});
await initSchema();

let copied = 0;
let skipped = 0;

for (const table of TABLES) {
  const exists = await source.execute(
    `SELECT name FROM sqlite_master WHERE type='table' AND name=?`,
    [table],
  );
  if (exists.rows.length === 0) {
    skipped += 1;
    continue;
  }

  const rows = await source.execute(`SELECT * FROM ${table}`);
  if (rows.rows.length === 0) continue;

  const columns = rows.columns;
  const placeholders = columns.map(() => '?').join(', ');
  const columnList = columns.map((name) => `"${name}"`).join(', ');
  const sql = `INSERT INTO ${table} (${columnList}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;

  for (const row of rows.rows) {
    const args = columns.map((name) => {
      const value = row[name];
      // libsql accepts null/number/string; anything else is serialized.
      if (value === null || typeof value === 'number' || typeof value === 'string') return value;
      return JSON.stringify(value);
    });
    await target.execute({ sql, args });
  }

  console.log(`${table}: ${rows.rows.length} rows`);
  copied += rows.rows.length;
}

console.log(`done — ${copied} rows copied, ${skipped} tables absent in source`);
process.exit(0);
