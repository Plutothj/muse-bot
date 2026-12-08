import { DuckDBStore } from '@mastra/duckdb';
import type { ObservabilityStorageDuckDB } from '@mastra/duckdb';

/**
 * Observability storage that cannot take the process down.
 *
 * DuckDB holds an exclusive lock on its file. A second process — a regression
 * run, a second dev server, a stray `tsx watch` — therefore cannot open it, and
 * the failure used to surface as "IO Error: Cannot open file mastra.duckdb" on
 * *every chat write*, so conversations failed because telemetry was busy.
 *
 * Telemetry is never worth failing a user request over, so this tries the real
 * file first and degrades to an in-memory store when the lock is unavailable.
 * Traces are then lost for that process only; chat and persistence are intact.
 */
export type ObservabilityStoreResult = {
  store: ObservabilityStorageDuckDB;
  mode: 'file' | 'memory';
  path: string;
};

export async function createObservabilityStore(
  path = process.env.MASTRA_DUCKDB_PATH ?? 'mastra.duckdb',
): Promise<ObservabilityStoreResult> {
  try {
    const duckdb = new DuckDBStore({ path });
    await duckdb.observability.init();
    console.log(`[observability] DuckDB ready at ${path}`);
    return { store: duckdb.observability, mode: 'file', path };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const locked = /Cannot open file|already open/i.test(message);
    console.warn(
      locked
        ? `[observability] ${path} is locked by another process; using in-memory traces for this process only. Chat and persistence are unaffected.`
        : `[observability] DuckDB unavailable (${message.slice(0, 120)}); using in-memory traces.`,
    );

    const fallback = new DuckDBStore({ path: ':memory:' });
    await fallback.observability.init();
    return { store: fallback.observability, mode: 'memory', path };
  }
}
