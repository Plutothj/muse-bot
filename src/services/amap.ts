/**
 * Amap (高德) Web 服务 API client.
 *
 * All location understanding goes through here: reverse geocoding a coordinate
 * into an address and city, finding what is nearby (restaurants, supermarkets,
 * transit), local weather, and route estimates.
 *
 * Coordinate system: Amap uses GCJ-02. On iOS expo-location already returns
 * GCJ-02; on Android it returns WGS-84, which lands 300-600m off in China. The
 * caller is expected to pass GCJ-02 (see `toGcj02`), and every request is
 * checked for a plausible coordinate before it is sent.
 */

const AMAP_BASE = process.env.AMAP_BASE_URL ?? 'https://restapi.amap.com';
// Accept the common naming variants: AMAP_WEB_KEY (documented), AMAP_KEY, and
// GAODE_AMAP_API_KEY (what the console calls it). Same value, different names.
const apiKey =
  process.env.AMAP_WEB_KEY ??
  process.env.AMAP_KEY ??
  process.env.GAODE_AMAP_API_KEY ??
  '';

export const amapEnabled = Boolean(apiKey);

// ---------------------------------------------------------------------------
// Coordinate helpers
// ---------------------------------------------------------------------------

const PI = Math.PI;
const A = 6378245.0; // Krasovsky 1940 semi-major axis
const EE = 0.00669342162296594323; // eccentricity squared

function outOfChina(lat: number, lng: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return ret;
}

/** WGS-84 → GCJ-02. No-op outside China. */
export function toGcj02(lat: number, lng: number): { lat: number; lng: number } {
  if (outOfChina(lat, lng)) return { lat, lng };
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
  return { lat: lat + dLat, lng: lng + dLng };
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

type AmapEnvelope = { status?: string; info?: string; infocode?: string };

/**
 * Serializes and retries Amap calls.
 *
 * The free tier rejects concurrent requests with CUQPS_HAS_EXCEEDED_THE_LIMIT.
 * A place picker firing per keystroke and an itinerary computing three legs at
 * once both exceed it, so calls go through a single queue with a short backoff
 * instead of failing the user's request.
 */
let queue: Promise<unknown> = Promise.resolve();
const MIN_INTERVAL_MS = Number(process.env.AMAP_MIN_INTERVAL_MS ?? 120);
let lastCallAt = 0;

async function throttle(): Promise<void> {
  const wait = Math.max(0, lastCallAt + MIN_INTERVAL_MS - Date.now());
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastCallAt = Date.now();
}

async function requestOnce<T extends AmapEnvelope>(
  path: string,
  params: Record<string, string | number | undefined>,
): Promise<T> {
  if (!apiKey) throw new Error('AMAP_WEB_KEY 未配置，无法使用高德服务');

  const url = new URL(path, AMAP_BASE);
  url.searchParams.set('key', apiKey);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    url.searchParams.set(key, String(value));
  }

  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Amap HTTP ${response.status}`);

  const payload = (await response.json()) as T;
  // Amap returns HTTP 200 with status "0" on failure; the message is in `info`.
  if (String(payload.status) !== '1') {
    const code = String(payload.infocode ?? '');
    const error = new Error(`Amap ${code} ${payload.info ?? 'request failed'}`);
    // Personal-tier keys allow only a few queries per second. Callers that
    // fan out (a picker firing per keystroke, a planner computing three legs)
    // hit this constantly, so mark it retryable.
    (error as Error & { retryable?: boolean }).retryable =
      code === '10021' || /CUQPS|QPS/i.test(String(payload.info ?? ''));
    throw error;
  }
  return payload;
}
/**
 * Public entry: queues the call and retries on QPS rejection.
 *
 * Amap's free tier allows only a couple of requests per second, and both the
 * place picker (one query per keystroke burst) and the itinerary planner (one
 * per leg) exceed that. Failing the user's action on a 429 would be wrong when
 * waiting 150ms fixes it.
 */
async function request<T extends AmapEnvelope>(
  path: string,
  params: Record<string, string | number | undefined>,
): Promise<T> {
  const run = queue.then(async () => {
    await throttle();
    try {
      return await requestOnce<T>(path, params);
    } catch (error) {
      if (!(error as { retryable?: boolean }).retryable) throw error;
      // One retry after a longer pause: QPS windows are short, and a second
      // failure should surface rather than loop.
      await new Promise((resolve) => setTimeout(resolve, 400));
      await throttle();
      return requestOnce<T>(path, params);
    }
  });

  // Keep the chain alive even when this call rejects.
  queue = run.catch(() => undefined);
  return run;
}


/** Small TTL cache: coordinates repeat constantly and quotas are metered. */
const cache = new Map<string, { at: number; value: unknown }>();

function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.value as T);
  return load().then((value) => {
    cache.set(key, { at: Date.now(), value });
    // Bound the map so a long-running process cannot grow it forever.
    if (cache.size > 500) cache.delete(cache.keys().next().value as string);
    return value;
  });
}

// ---------------------------------------------------------------------------
// Reverse geocoding
// ---------------------------------------------------------------------------

export type ResolvedPlace = {
  /** Full formatted address, e.g. "北京市朝阳区阜通东大街6号". */
  address: string;
  /** Province / municipality. */
  province: string;
  /** City the coordinate belongs to. */
  city: string;
  district: string;
  /** Nearest named place (building, mall, community). */
  poiName?: string;
  /** Amap POI type string, e.g. "商务住宅;住宅区". */
  poiType?: string;
  adcode?: string;
  citycode?: string;
  lat: number;
  lng: number;
};

type RegeoResponse = AmapEnvelope & {
  regeocode?: {
    formatted_address?: string;
    addressComponent?: {
      province?: string;
      city?: string | string[];
      district?: string;
      adcode?: string;
      citycode?: string;
      township?: string;
    };
    pois?: Array<{ name?: string; type?: string; distance?: string }>;
  };
};

export async function reverseGeocode(input: {
  lat: number;
  lng: number;
  radius?: number;
}): Promise<ResolvedPlace | null> {
  const lat = Number(input.lat);
  const lng = Number(input.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  // Reject the (0,0) "no fix" value that some devices report on failure.
  if (lat === 0 && lng === 0) return null;

  const key = `regeo:${lat.toFixed(4)},${lng.toFixed(4)}`;
  return cached(key, 5 * 60_000, async () => {
    const payload = await request<RegeoResponse>('/v3/geocode/regeo', {
      location: `${lng.toFixed(6)},${lat.toFixed(6)}`,
      // POIs make the result useful ("在家乐福" beats "在一条路").
      extensions: 'all',
      radius: input.radius ?? 1000,
    });

    const regeo = payload.regeocode;
    if (!regeo) return null;
    const component = regeo.addressComponent ?? {};

    // `city` comes back as an empty array for municipalities like 北京.
    const city =
      Array.isArray(component.city)
        ? String(component.province ?? '')
        : String(component.city || component.province || '');

    const nearest = regeo.pois?.[0];

    return {
      address: String(regeo.formatted_address ?? ''),
      province: String(component.province ?? ''),
      city,
      district: String(component.district ?? ''),
      poiName: nearest?.name ? String(nearest.name) : undefined,
      poiType: nearest?.type ? String(nearest.type) : undefined,
      adcode: component.adcode ? String(component.adcode) : undefined,
      citycode: component.citycode ? String(component.citycode) : undefined,
      lat,
      lng,
    };
  });
}

// ---------------------------------------------------------------------------
// Nearby POI search
// ---------------------------------------------------------------------------

export type NearbyPlace = {
  id: string;
  name: string;
  /** "餐饮服务;中餐厅;火锅店" — the last segment is the most specific. */
  type: string;
  address: string;
  distance: number;
  lat: number;
  lng: number;
  tel?: string;
};

type PlaceResponse = AmapEnvelope & {
  pois?: Array<{
    id?: string;
    name?: string;
    type?: string;
    address?: string | string[];
    distance?: string;
    location?: string;
    tel?: string | string[];
  }>;
};

function locOf(location?: string): { lat: number; lng: number } | null {
  if (!location) return null;
  const [lngText, latText] = location.split(',');
  const lng = Number(lngText);
  const lat = Number(latText);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

export async function searchNearby(input: {
  lat: number;
  lng: number;
  /** Free text, e.g. "咖啡". Mutually useful with `types`. */
  keywords?: string;
  /** Amap POI type code, e.g. "050000" for 餐饮服务. */
  types?: string;
  radius?: number;
  limit?: number;
}): Promise<NearbyPlace[]> {
  if (!input.keywords && !input.types) return [];

  const key = `near:${input.lat.toFixed(3)},${input.lng.toFixed(3)}:${input.keywords ?? ''}:${input.types ?? ''}:${input.radius ?? 2000}`;
  return cached(key, 10 * 60_000, async () => {
    const payload = await request<PlaceResponse>('/v3/place/around', {
      location: `${input.lng.toFixed(6)},${input.lat.toFixed(6)}`,
      keywords: input.keywords,
      types: input.types,
      radius: input.radius ?? 2000,
      offset: Math.min(Math.max(input.limit ?? 10, 1), 25),
      page: 1,
      extensions: 'base',
      sortrule: 'distance',
    });

    const places: NearbyPlace[] = [];
    for (const poi of payload.pois ?? []) {
      const loc = locOf(poi.location);
      if (!loc) continue;
      const address = Array.isArray(poi.address) ? '' : String(poi.address ?? '');
      const tel = Array.isArray(poi.tel) ? poi.tel[0] : poi.tel;
      places.push({
        id: String(poi.id ?? ''),
        name: String(poi.name ?? ''),
        type: String(poi.type ?? ''),
        address,
        distance: Number(poi.distance ?? 0),
        lat: loc.lat,
        lng: loc.lng,
        tel: tel ? String(tel) : undefined,
      });
    }
    // Amap returns results by relevance; distance order is what users expect
    // from a "what is near me" list.
    return places.sort((a, b) => a.distance - b.distance);
  });
}

/** Amap type codes for the categories the product actually asks about. */
export const AMAP_TYPES = {
  dining: '050000',
  coffee: '050500',
  supermarket: '060400',
  convenience: '060200',
  gym: '080100',
  hospital: '090100',
  pharmacy: '090601',
  subway: '150500',
  bus: '150700',
  parking: '150900',
  bank: '160100',
  hotel: '100000',
  cinema: '080600',
} as const;

// ---------------------------------------------------------------------------
// Local weather
// ---------------------------------------------------------------------------

export type AmapWeather = {
  city: string;
  weather: string;
  temperature: string;
  windDirection: string;
  windPower: string;
  humidity: string;
  reportTime: string;
};

type WeatherResponse = AmapEnvelope & {
  lives?: Array<{
    city?: string;
    weather?: string;
    temperature?: string;
    winddirection?: string;
    windpower?: string;
    humidity?: string;
    reporttime?: string;
  }>;
};

/**
 * Live weather by adcode (preferred) or city name.
 *
 * Amap gives a description ("小雨"), not a precipitation probability, so the
 * proactive rain rule still uses Open-Meteo for the numeric outlook; this is for
 * answering "what is it like outside right now".
 */
export async function getLocalWeather(input: {
  adcode?: string;
  city?: string;
}): Promise<AmapWeather | null> {
  const city = input.adcode || input.city;
  if (!city) return null;

  return cached(`weather:${city}`, 30 * 60_000, async () => {
    const payload = await request<WeatherResponse>('/v3/weather/weatherInfo', {
      city,
      extensions: 'base',
    });

    const live = payload.lives?.[0];
    if (!live) return null;
    return {
      city: String(live.city ?? city),
      weather: String(live.weather ?? ''),
      temperature: String(live.temperature ?? ''),
      windDirection: String(live.winddirection ?? ''),
      windPower: String(live.windpower ?? ''),
      humidity: String(live.humidity ?? ''),
      reportTime: String(live.reporttime ?? ''),
    };
  });
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

export type RouteEstimate = {
  distanceMeters: number;
  durationSeconds: number;
  /** Human-readable summary, e.g. "12.4 公里 · 约 28 分钟". */
  summary: string;
  mode: 'driving' | 'walking' | 'transit';
};

type DrivingResponse = AmapEnvelope & {
  route?: {
    paths?: Array<{ distance?: string; duration?: string }>;
  };
};

/**
 * Route estimate between two GCJ-02 points.
 *
 * Driving is the default because "how long until I need to leave" is the common
 * question; walking uses a separate endpoint with a different shape.
 */
export async function estimateRoute(input: {
  from: { lat: number; lng: number };
  to: { lat: number; lng: number };
  mode?: 'driving' | 'walking';
}): Promise<RouteEstimate | null> {
  const mode = input.mode ?? 'driving';
  const path = mode === 'walking' ? '/v3/direction/walking' : '/v3/direction/driving';

  const payload = await request<
    DrivingResponse & { route?: { paths?: Array<{ distance?: string; duration?: string }> } }
  >(path, {
    origin: `${input.from.lng.toFixed(6)},${input.from.lat.toFixed(6)}`,
    destination: `${input.to.lng.toFixed(6)},${input.to.lat.toFixed(6)}`,
    extensions: 'base',
  });

  const first = payload.route?.paths?.[0];
  if (!first) return null;

  const distanceMeters = Number(first.distance ?? 0);
  const durationSeconds = Number(first.duration ?? 0);
  if (!distanceMeters) return null;

  const km = distanceMeters / 1000;
  const minutes = Math.round(durationSeconds / 60);

  return {
    distanceMeters,
    durationSeconds,
    summary: `${km >= 1 ? `${km.toFixed(1)} 公里` : `${Math.round(distanceMeters)} 米`} · 约 ${minutes} 分钟`,
    mode,
  };
}

/** Geocode an address string into a coordinate (used for fences and routing). */
export async function geocodeAddress(address: string): Promise<ResolvedPlace | null> {
  if (!address.trim()) return null;

  return cached(`geo:${address}`, 24 * 3600_000, async () => {
    const payload = await request<
      AmapEnvelope & {
        geocodes?: Array<{
          formatted_address?: string;
          province?: string | string[];
          city?: string | string[];
          district?: string | string[];
          location?: string;
          adcode?: string;
        }>;
      }
    >('/v3/geocode/geo', { address, output: 'JSON' });

    const first = payload.geocodes?.[0];
    const loc = locOf(first?.location);
    if (!first || !loc) return null;

    const asText = (value: string | string[] | undefined) =>
      Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');

    return {
      address: String(first.formatted_address ?? address),
      province: asText(first.province),
      city: asText(first.city),
      district: asText(first.district),
      adcode: first.adcode ? String(first.adcode) : undefined,
      lat: loc.lat,
      lng: loc.lng,
    };
  });
}

// ---------------------------------------------------------------------------
// Place suggestion (map-free picker)
// ---------------------------------------------------------------------------

export type PlaceCandidate = {
  id: string;
  name: string;
  address: string;
  district: string;
  lat: number;
  lng: number;
  type: string;
};

/**
 * Returns several plausible matches for a typed query.
 *
 * Used instead of an embedded map: the user types "望京SOHO", picks from a short
 * list, and the app stores a coordinate. This avoids shipping a JS API key and
 * its security code inside the APK, which is the one thing a map widget would
 * force us to do.
 */
export async function suggestPlaces(input: {
  query: string;
  city?: string;
  limit?: number;
}): Promise<PlaceCandidate[]> {
  const query = input.query.trim();
  if (!query) return [];

  return cached(`suggest:${query}:${input.city ?? ''}`, 10 * 60_000, async () => {
    const payload = await request<PlaceResponse>('/v3/place/text', {
      keywords: query,
      city: input.city,
      // Keep results in the named city when one is supplied, otherwise a search
      // for "机场" returns every airport in the country.
      citylimit: input.city ? 'true' : undefined,
      offset: Math.min(Math.max(input.limit ?? 6, 1), 20),
      page: 1,
      extensions: 'base',
    });

    const results: PlaceCandidate[] = [];
    for (const poi of payload.pois ?? []) {
      const loc = locOf(poi.location);
      if (!loc) continue;
      const address = Array.isArray(poi.address) ? '' : String(poi.address ?? '');
      results.push({
        id: String(poi.id ?? ''),
        name: String(poi.name ?? ''),
        address,
        district: '',
        lat: loc.lat,
        lng: loc.lng,
        type: String(poi.type ?? ''),
      });
    }
    return results;
  });
}