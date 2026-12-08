import type { LiveContextSnapshot } from '../types/context.js';
import { readSnapshot, writeSnapshot } from '../storage/events.js';

/**
 * Live snapshot storage.
 *
 * Two different copies of the same snapshot exist on purpose:
 *
 *  - `latest` (in memory) keeps the exact coordinate, because reverse geocoding,
 *    nearby search and route estimates all need it. The device sends it for
 *    exactly that purpose.
 *  - The persisted row is **redacted** according to the user's location
 *    precision setting: `city` keeps the city/district and drops the coordinate,
 *    `off` drops the location block entirely.
 *
 * That split is what resolves the earlier contradiction where "only city" both
 * discarded the coordinate and tried to use it to resolve an address, so nearby
 * search silently never worked for privacy-conscious users.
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
  void persist(redactForStorage(snapshot));
}

/**
 * Strips location detail that the user chose not to persist.
 *
 * Precision semantics:
 *   exact — full coordinate is stored
 *   city  — city/district/placeName kept, lat/lng removed
 *   off   — the whole location block is removed
 */
export function redactForStorage(snapshot: LiveContextSnapshot): LiveContextSnapshot {
  const precision = snapshot.location?.precision ?? 'city';

  if (precision === 'off') {
    const { location: _location, ...rest } = snapshot;
    return rest;
  }

  if (precision === 'exact') return snapshot;

  return {
    ...snapshot,
    location: {
      ...snapshot.location,
      // Keep the human-readable result, drop the raw coordinate.
      lat: undefined,
      lng: undefined,
    },
  };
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

/**
 * The coordinate to use for Amap lookups.
 *
 * In-memory first (exact, freshest), falling back to a persisted coordinate when
 * the user allows it. Returns null when the user has not authorised location at
 * all — callers must not guess.
 */
export function getUsableCoordinate(): { lat: number; lng: number } | null {
  const lat = latest?.location?.lat;
  const lng = latest?.location?.lng;
  if (lat === undefined || lng === undefined) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}
