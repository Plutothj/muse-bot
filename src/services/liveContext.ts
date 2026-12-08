import type { LiveContextSnapshot } from '../types/context.js';
import { readSnapshot, writeSnapshot } from '../storage/events.js';

/**
 * Live snapshot storage.
 *
 * The snapshot is read on every chat turn (to build the system prompt), so it
 * is cached in memory; LibSQL is the source of truth so a restart does not lose
 * the user's location/activity/battery state.
 */
const USER_ID = 'owner';

let latest: LiveContextSnapshot | null = null;
let hydrated = false;

async function hydrate(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const stored = await readSnapshot(USER_ID);
    if (stored) latest = stored as LiveContextSnapshot;
  } catch (error) {
    console.warn('[liveContext] hydrate failed', error);
  }
}

/** Loads the persisted snapshot into the cache; call once at boot. */
export const liveContextReady: Promise<void> = hydrate();

export function setLiveSnapshot(snapshot: LiveContextSnapshot): void {
  latest = snapshot;
  void persist(snapshot);
}

async function persist(snapshot: LiveContextSnapshot): Promise<void> {
  try {
    await writeSnapshot(snapshot as unknown as Record<string, unknown>, USER_ID);
  } catch (error) {
    console.warn('[liveContext] persist failed', error);
  }
}

export function getLiveSnapshot(): LiveContextSnapshot | null {
  return latest;
}
