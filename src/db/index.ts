import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';

import * as schema from './schema.js';

/**
 * Business database connection.
 *
 * The same LibSQL client is handed to both Drizzle (typed repository queries)
 * and the few places that still need raw SQL (Mastra knowledge store, schema
 * bootstrap). One connection per process keeps writes serialized.
 */
const url =
  process.env.DATABASE_URL ??
  process.env.EVENTS_DB_URL ??
  process.env.KNOWLEDGE_DB_URL ??
  'file:./knowledge.db';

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
