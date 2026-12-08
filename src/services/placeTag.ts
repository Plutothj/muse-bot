import type { PlaceSemanticTag } from '../types/context.js';
import { AMAP_TYPES, searchNearby, type NearbyPlace } from './amap.js';

/**
 * Infers what kind of place the user is at.
 *
 * Every rule in the proactive engine keys off `placeTag` ("left home", "near the
 * supermarket"), but it was hardcoded to 'unknown' because a coordinate alone
 * says nothing semantic. Amap's POI type strings do, so this classifies:
 *
 *   1. a user-defined geofence always wins — they told us what that spot is;
 *   2. otherwise, a nearby POI's type string decides;
 *   3. otherwise 'unknown', never a guess.
 */

type Classified = {
  tag: PlaceSemanticTag;
  reason: string;
  /** Nearest matching POI, for the prompt and for display. */
  anchor?: { name: string; type: string; distance: number };
};

/**
 * Amap type strings are hierarchical and semicolon-separated, e.g.
 * `餐饮服务;中餐厅;火锅店`. Matching on the prefix is more stable than exact
 * codes because Amap adds sub-categories over time.
 */
const TYPE_RULES: Array<{ tag: PlaceSemanticTag; prefixes: string[] }> = [
  { tag: 'home', prefixes: ['商务住宅;住宅区', '商务住宅;住宅区;住宅小区', '120302', '1203'] },
  { tag: 'office', prefixes: ['公司企业', '商务住宅;楼宇', '120201', '1202'] },
  { tag: 'supermarket', prefixes: ['购物服务;超级市场', '购物服务;便利店', '0604', '0602'] },
  { tag: 'gym', prefixes: ['体育休闲服务;运动场馆', '0801'] },
  { tag: 'transit', prefixes: ['交通设施服务;地铁站', '交通设施服务;公交车站', '1505', '1507'] },
];

function classifyByType(type: string): PlaceSemanticTag | null {
  for (const rule of TYPE_RULES) {
    if (rule.prefixes.some((prefix) => type.includes(prefix))) return rule.tag;
  }
  return null;
}

const CACHE_TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; value: Classified }>();

function cacheKey(lat: number, lng: number): string {
  // ~50m grid: moving a few metres does not change what the place is.
  return `${lat.toFixed(3)},${lng.toFixed(3)}`;
}

/**
 * Resolves the semantic tag for a coordinate.
 *
 * `fences` is the user's own list; passing it means an explicit "home" always
 * beats a POI that happens to be a residential building next door.
 */
export async function inferPlaceTag(input: {
  lat: number;
  lng: number;
  /** Reverse-geocoded POI type from the regeo call, if the caller already has it. */
  poiType?: string;
  poiName?: string;
  fences?: Array<{ id: string; tag: PlaceSemanticTag; latitude: number; longitude: number; radius: number }>;
  /** Skip the nearby search when the caller only wants the cheap path. */
  allowSearch?: boolean;
}): Promise<Classified> {
  const { lat, lng } = input;

  // 1. A geofence the user defined is authoritative.
  if (input.fences?.length) {
    for (const fence of input.fences) {
      const distance = haversine(lat, lng, fence.latitude, fence.longitude);
      if (distance <= fence.radius) {
        return {
          tag: fence.tag,
          reason: `geofence:${fence.id}`,
          anchor: { name: fence.tag, type: 'user-geofence', distance: Math.round(distance) },
        };
      }
    }
  }

  // 2. The nearest POI from reverse geocoding, already in hand.
  if (input.poiType) {
    const tag = classifyByType(input.poiType);
    if (tag) {
      return {
        tag,
        reason: `regeo-poi:${input.poiType}`,
        anchor: input.poiName
          ? { name: input.poiName, type: input.poiType, distance: 0 }
          : undefined,
      };
    }
  }

  // 3. Ask Amap what is around. Cached, so a stationary user costs one call.
  if (input.allowSearch === false) {
    return { tag: 'unknown', reason: 'no-signal' };
  }

  const key = cacheKey(lat, lng);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  try {
    // One combined query is cheaper than several typed ones.
    const nearby = await searchNearby({
      lat,
      lng,
      types: [
        AMAP_TYPES.supermarket,
        AMAP_TYPES.gym,
        AMAP_TYPES.subway,
        AMAP_TYPES.bus,
      ].join('|'),
      radius: 300,
      limit: 10,
    });

    const match = pickAnchor(nearby);
    const value: Classified = match
      ? {
          tag: match.tag,
          reason: `nearby:${match.poi.type}`,
          anchor: { name: match.poi.name, type: match.poi.type, distance: match.poi.distance },
        }
      : { tag: 'unknown', reason: 'no-nearby-match' };

    cache.set(key, { at: Date.now(), value });
    return value;
  } catch (error) {
    console.warn('[placeTag] nearby search failed', error);
    return { tag: 'unknown', reason: 'search-failed' };
  }
}

/** Closest POI whose type maps to a semantic tag. */
function pickAnchor(pois: NearbyPlace[]): { tag: PlaceSemanticTag; poi: NearbyPlace } | null {
  for (const poi of pois) {
    const tag = classifyByType(poi.type);
    if (tag) return { tag, poi };
  }
  return null;
}

/** Haversine distance in metres. */
export function haversine(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export { classifyByType };
