/**
 * Backwards-compatible alias.
 *
 * The connection moved to `src/db/index.ts` when Drizzle took over the data
 * layer; repository modules still import `db` from here.
 */
export { db, libsqlClient, databaseUrl, schema } from '../db/index.js';
export const dbLocation = process.env.DATABASE_URL ?? process.env.EVENTS_DB_URL ?? 'file:./knowledge.db';
