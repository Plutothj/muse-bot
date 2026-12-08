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
