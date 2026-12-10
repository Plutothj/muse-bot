import { and, eq } from 'drizzle-orm';

import { db } from '../db/index.js';
import { memoryFacts } from '../db/schema.js';
import { listFacts, upsertFact } from './memory.js';

/**
 * Places the agent can compute routes to.
 *
 * Route math needs a coordinate, but the profile stores things the user typed
 * ("公司：望京 SOHO") which Amap cannot route from without a geocode round-trip
 * every single turn. This keeps resolved coordinates for the handful of places
 * that actually repeat — home, office, gym, airport — so an itinerary can be
 * planned without guessing or re-geocoding.
 *
 * Stored as facts under a reserved prefix so they persist with everything else
 * and show up in the memory console, where the user can delete them.
 */

export type SavedPlace = {
  key: string;
  label: string;
  address?: string;
  lat: number;
  lng: number;
  /** Where the coordinate came from, for the UI and for trust. */
  source: 'user' | 'geocoded' | 'geofence';
  updatedAt: string;
};

const PREFIX = 'place:';

/** Reserved keys the itinerary planner looks up by name. */
export const PLACE_KEYS = {
  home: 'place:home',
  office: 'place:office',
  gym: 'place:gym',
} as const;

export const DEFAULT_PLACE_RADIUS: Record<string, number> = {
  home: 200,
  office: 250,
  gym: 200,
  default: 200,
};

export function defaultRadiusForPlace(key: string): number {
  const normalized = key.replace(/^place:/, '');
  return DEFAULT_PLACE_RADIUS[normalized] ?? DEFAULT_PLACE_RADIUS.default;
}

const FACT_TO_PLACE_META: Record<string, { key: string; label: string }> = {
  home_address: { key: 'place:home', label: '家' },
  home_location: { key: 'place:home', label: '家' },
  home: { key: 'place:home', label: '家' },
  work_location: { key: 'place:office', label: '公司' },
  office_location: { key: 'place:office', label: '公司' },
  company_address: { key: 'place:office', label: '公司' },
  office: { key: 'place:office', label: '公司' },
  gym_location: { key: 'place:gym', label: '健身房' },
  gym: { key: 'place:gym', label: '健身房' },
};

export function mapFactKeyToPlaceMeta(factKey: string): { key: string; label: string } | null {
  const normalized = factKey.trim().toLowerCase();
  if (FACT_TO_PLACE_META[normalized]) return FACT_TO_PLACE_META[normalized];
  if (normalized.startsWith(PREFIX)) {
    const bare = normalized.slice(PREFIX.length);
    return {
      key: normalized,
      label: bare === 'home' ? '家' : bare === 'office' ? '公司' : bare === 'gym' ? '健身房' : bare,
    };
  }
  return null;
}

/**
 * Resolves a learned memory address ("work_location", "home_address", etc.) via Amap
 * into the unified `place:*` coordinate table and notifies connected clients so
 * default-radius geofences refresh automatically without manual UI setup.
 */
export async function syncMemoryFactToPlace(factKey: string, content: string): Promise<boolean> {
  const meta = mapFactKeyToPlaceMeta(factKey);
  const address = content.trim();
  if (!meta || !address) return false;
  if (factKey.trim().toLowerCase().startsWith(PREFIX)) return false;

  const { amapEnabled, geocodeAddress, suggestPlaces } = await import('../services/amap.js');
  if (!amapEnabled) return false;

  const { pushToClients } = await import('../services/serverPush.js');
  const geocoded = await geocodeAddress(address).catch(() => null);
  let resolved: { lat: number; lng: number; address: string } | null = geocoded
    ? { lat: geocoded.lat, lng: geocoded.lng, address: geocoded.address }
    : null;
  if (!resolved) {
    const hits = await suggestPlaces({ query: address, limit: 1 }).catch(() => []);
    if (hits[0]) {
      resolved = {
        lat: hits[0].lat,
        lng: hits[0].lng,
        address: hits[0].address || hits[0].name,
      };
    }
  }
  if (!resolved) return false;

  await savePlace({
    key: meta.key,
    label: meta.label,
    lat: resolved.lat,
    lng: resolved.lng,
    address: resolved.address || address,
    source: 'geocoded',
  });
  pushToClients({ type: 'places_updated', updatedAt: new Date().toISOString() });
  return true;
}

/** Soft-deletes any derived place when the user deletes the underlying memory fact. */
export async function removePlaceLinkedToFact(factKey: string): Promise<boolean> {
  const meta = mapFactKeyToPlaceMeta(factKey);
  if (!meta) return false;
  const removed = await deletePlace(meta.key);
  if (removed) {
    const { pushToClients } = await import('../services/serverPush.js');
    pushToClients({ type: 'places_updated', updatedAt: new Date().toISOString() });
  }
  return removed;
}

function factKeyFor(key: string): string {
  return key.startsWith(PREFIX) ? key : `${PREFIX}${key}`;
}

function parsePlace(fact: { factKey: string; content: string; updatedAt: string }): SavedPlace | null {
  try {
    const payload = JSON.parse(fact.content) as Partial<SavedPlace>;
    if (!Number.isFinite(payload.lat) || !Number.isFinite(payload.lng)) return null;
    return {
      key: fact.factKey,
      label: payload.label ?? fact.factKey.replace(PREFIX, ''),
      address: payload.address,
      lat: Number(payload.lat),
      lng: Number(payload.lng),
      source: payload.source ?? 'user',
      updatedAt: fact.updatedAt,
    };
  } catch {
    return null;
  }
}

/**
 * Saves a place. `source` matters: a coordinate the user confirmed should not be
 * silently replaced by a geocode guess later.
 */
export async function savePlace(input: {
  key: string;
  label: string;
  lat: number;
  lng: number;
  address?: string;
  source?: SavedPlace['source'];
}): Promise<SavedPlace> {
  const key = factKeyFor(input.key);
  const place: SavedPlace = {
    key,
    label: input.label,
    address: input.address,
    lat: input.lat,
    lng: input.lng,
    source: input.source ?? 'user',
    updatedAt: new Date().toISOString(),
  };

  await upsertFact({
    category: 'identity',
    factKey: key,
    content: JSON.stringify(place),
    // Coordinates the user confirmed are trustworthy; a geocode is a guess.
    confidence: place.source === 'user' ? 1 : 0.7,
    visibility: 'private',
  });

  return place;
}

export async function listPlaces(): Promise<SavedPlace[]> {
  const facts = await listFacts();
  return facts
    .filter((fact) => fact.factKey.startsWith(PREFIX) && fact.status === 'active')
    .map(parsePlace)
    .filter((place): place is SavedPlace => place !== null);
}

export async function findPlace(keyOrLabel: string): Promise<SavedPlace | null> {
  const places = await listPlaces();
  const needle = keyOrLabel.trim().toLowerCase();
  if (!needle) return null;

  // Exact key first, then label, then a substring match so "公司" finds
  // "公司（望京）" without the caller needing the exact stored string.
  return (
    places.find((place) => place.key === factKeyFor(needle)) ??
    places.find((place) => place.label.toLowerCase() === needle) ??
    places.find((place) => place.label.toLowerCase().includes(needle)) ??
    null
  );
}

export async function findPlaceByKey(key: keyof typeof PLACE_KEYS | string): Promise<SavedPlace | null> {
  const places = await listPlaces();
  const target = PLACE_KEYS[key as keyof typeof PLACE_KEYS] ?? factKeyFor(key);
  return places.find((place) => place.key === target) ?? null;
}

export async function deletePlace(key: string): Promise<boolean> {
  const target = factKeyFor(key);
  const existing = await db
    .select({ id: memoryFacts.id })
    .from(memoryFacts)
    .where(and(eq(memoryFacts.factKey, target), eq(memoryFacts.status, 'active')));
  if (existing.length === 0) return false;

  // Soft delete: the coordinate is not sensitive enough to hard-remove, and an
  // audit trail of what the agent used to know is useful.
  await db
    .update(memoryFacts)
    .set({ status: 'deleted', updatedAt: new Date().toISOString() })
    .where(eq(memoryFacts.id, existing[0].id));
  return true;
}
