/**
 * Weather helpers backed by Open-Meteo (no API key required).
 *
 * The proactive engine uses `getRainOutlook()` directly for the "left home, rain
 * coming" rule; chat weather comes from the Amap `local_weather` tool.
 */
type GeocodeResult = { latitude: number; longitude: number; name: string };

const geocodeCache = new Map<string, GeocodeResult>();

export async function geocode(city: string): Promise<GeocodeResult | null> {
  const key = city.trim().toLowerCase();
  if (!key) return null;
  const cached = geocodeCache.get(key);
  if (cached) return cached;

  const response = await fetch(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh`,
  );
  if (!response.ok) return null;
  const data = (await response.json()) as { results?: Array<{ latitude: number; longitude: number; name: string }> };
  const first = data.results?.[0];
  if (!first) return null;
  const result = { latitude: first.latitude, longitude: first.longitude, name: first.name };
  geocodeCache.set(key, result);

  return result;
}

export type RainOutlook = {
  location: string;
  nextHours: number;
  maxPrecipitationProbability: number;
  willRain: boolean;
  summary: string;
};

/**
 * Looks ahead `hours` hours and returns the highest precipitation probability.
 * Threshold defaults to 60% per the product spec for "take an umbrella".
 */
export async function getRainOutlook(input: {
  city: string;
  hours?: number;
  threshold?: number;
  lat?: number;
  lng?: number;
}): Promise<RainOutlook | null> {
  const hours = Math.min(Math.max(input.hours ?? 2, 1), 24);
  const threshold = input.threshold ?? 60;

  let latitude = input.lat;
  let longitude = input.lng;
  let location = input.city;

  if (latitude === undefined || longitude === undefined) {
    const place = await geocode(input.city);
    if (!place) return null;
    latitude = place.latitude;
    longitude = place.longitude;
    location = place.name;
  }

  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.searchParams.set('latitude', String(latitude));
  url.searchParams.set('longitude', String(longitude));
  url.searchParams.set('hourly', 'precipitation_probability,precipitation,weather_code');
  url.searchParams.set('forecast_days', '2');
  url.searchParams.set('timezone', 'auto');

  const response = await fetch(url);
  if (!response.ok) return null;
  const data = (await response.json()) as {
    hourly?: {
      time: string[];
      precipitation_probability: number[];
    };
  };
  const times = data.hourly?.time ?? [];
  const probabilities = data.hourly?.precipitation_probability ?? [];
  const nowMs = Date.now();
  const cutoff = nowMs + hours * 3600_000;

  let max = 0;
  for (let index = 0; index < times.length; index += 1) {
    const at = new Date(times[index]).getTime();
    if (Number.isNaN(at) || at < nowMs - 3600_000 || at > cutoff) continue;
    const probability = probabilities[index] ?? 0;
    if (probability > max) max = probability;
  }

  const willRain = max >= threshold;
  return {
    location,
    nextHours: hours,
    maxPrecipitationProbability: max,
    willRain,
    summary: willRain
      ? `未来 ${hours} 小时${location}降水概率最高 ${max}%`
      : `未来 ${hours} 小时${location}降水概率约 ${max}%`,
  };
}
