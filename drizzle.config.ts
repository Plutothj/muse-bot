import { defineConfig } from 'drizzle-kit';

/**
 * Kept in sync with `src/db/index.ts`: the business database is separate from
 * Mastra's own `mastra.db` so `drizzle-kit push` never touches internal tables.
 */
export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'turso',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? process.env.EVENTS_DB_URL ?? 'file:./knowledge.db',
    authToken: process.env.DATABASE_AUTH_TOKEN,
  },
});
