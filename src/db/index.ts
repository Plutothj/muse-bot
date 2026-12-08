import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';

import * as schema from './schema.js';

/**
 * Business database connection.
 *
 * The same LibSQL client is handed to both Drizzle (typed repository queries)
 * and the few places that still need raw SQL (schema bootstrap). One connection
 * per process keeps writes serialized.
 *
 * Intentionally NOT `knowledge.db`: that file is Mastra's knowledge/vector store
 * with ~60 internal tables, so sharing it lets `drizzle-kit push` collide with
 * Mastra's own migrations. `KNOWLEDGE_DB_URL` is deliberately not consulted.
 */
const url = process.env.DATABASE_URL ?? process.env.EVENTS_DB_URL ?? 'file:./muse.db';

export const libsqlClient = createClient({
  url,
  authToken: process.env.DATABASE_AUTH_TOKEN ?? process.env.TURSO_AUTH_TOKEN,
});

/**
 * WAL + busy_timeout matter here: SSE chat writes, WS heartbeats, device
 * event batches and cron jobs all hit this file concurrently, and the default
 * rollback journal returns SQLITE_BUSY under that load.
 */
if (url.startsWith('file:')) {
  await libsqlClient.execute('PRAGMA journal_mode = WAL;');
  await libsqlClient.execute('PRAGMA synchronous = NORMAL;');
  await libsqlClient.execute('PRAGMA busy_timeout = 5000;');
  await libsqlClient.execute('PRAGMA foreign_keys = ON;');
}

export const db = drizzle(libsqlClient, { schema });

export { schema };
export const databaseUrl = url;
