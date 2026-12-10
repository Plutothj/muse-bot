import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  TTS_MAX_CHARS,
  deepseekTtsEnabled,
  splitForSpeech,
  synthesizeSpeech,
  type TtsFormat,
  type TtsVoice,
} from '../services/deepseekTts.js';
import { deepseekSearch, deepseekSearchEnabled } from '../mastra/tools/deepseek-search.js';
import {
  AMAP_TYPES,
  amapEnabled,
  estimateRoute,
  geocodeAddress,
  getLocalWeather,
  reverseGeocode,
  searchNearby,
  toGcj02,
} from '../services/amap.js';
import { inferPlaceTag } from '../services/placeTag.js';
import { deletePlace, findPlace, listPlaces, savePlace, defaultRadiusForPlace } from '../storage/places.js';
import { pushToClients } from '../services/serverPush.js';
import { suggestPlaces } from '../services/amap.js';

/**
 * Voice and search endpoints.
 *
 * Audio never goes through the agent: `POST /v1/tts` returns the raw `audio/wav`
 * (or PCM) stream so the app can play it directly, and long text is split into
 * speakable chunks rather than failing the request.
 */
const DEEPSEEK_BASE = process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com';
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY ?? '';

const tools = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

/** Capability probe so the app can hide voice/search UI instead of erroring. */
tools.get('/capabilities', (c) =>
  c.json({
    search: deepseekSearchEnabled,
    asr: deepseekSearchEnabled,
    tts: deepseekTtsEnabled,
    amap: amapEnabled,
    ttsMaxChars: TTS_MAX_CHARS,
    voices: ['stella', 'tide'],
  }),
);

/**
 * Synthesizes speech and streams audio back.
 *
 * `?chunk=N` returns one chunk of a long text plus metadata, so the client can
 * play sequentially; omitting it returns the whole text when it fits in one call.
 */
tools.post('/tts', async (c) => {
  if (!deepseekTtsEnabled) {
    return c.json({ error: 'TTS 未配置：需要设置 DEEPSEEK_API_KEY' }, 503);
  }

  const body = await c.req
    .json<{
      text?: string;
      voice?: TtsVoice;
      format?: TtsFormat;
      filterMarkdown?: boolean;
      chunk?: number;
    }>()
    .catch(() => ({}) as { text?: string; voice?: TtsVoice; format?: TtsFormat });

  const text = body.text?.trim();
  if (!text) return c.json({ error: 'text is required' }, 400);

  const voice: TtsVoice = body.voice === 'tide' ? 'tide' : 'stella';
  const format: TtsFormat = body.format === 'pcm' ? 'pcm' : 'wav';

  try {
    const chunks = splitForSpeech(text);
    if (chunks.length === 0) return c.json({ error: 'text is empty' }, 400);

    // Metadata-only request: let the client plan playback before downloading.
    if (c.req.query('plan') === '1') {
      return c.json({
        chunks: chunks.length,
        totalChars: text.length,
        chunkChars: chunks.map((chunk) => chunk.length),
      });
    }

    const index = Number(c.req.query('chunk') ?? '0');
    const selected = chunks[Number.isFinite(index) ? Math.min(Math.max(index, 0), chunks.length - 1) : 0];

    const result = await synthesizeSpeech({ text: selected, voice, format });
    // Uint8Array is a valid BodyInit at runtime; the DOM typing here is
    // narrower than undici's, so hand it a plain ArrayBuffer slice.
    return new Response(result.audio.buffer as ArrayBuffer, {
      headers: {
        'Content-Type': result.contentType,
        'Content-Length': String(result.audio.byteLength),
        'X-Muse-Chunks': String(chunks.length),
        // Exposed so the app can prefetch the next chunk without guessing.
        'Access-Control-Expose-Headers': 'X-Muse-Chunks',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'TTS 失败';
    return c.json({ error: message }, 502);
  }
});

/**
 * Transcodes an arbitrary audio upload to 16-bit PCM mono WAV.
 *
 * DeepSeek's ASR only accepts `16-bit PCM WAV` or `Ogg Opus`, mono. The phone
 * cannot produce either: `expo-audio` on Android exposes only mpeg4/3gp/amr/
 * aac_adts/webm output formats and has no PCM encoder. Rather than push a
 * transcoder into the app, the server normalises whatever arrives — which also
 * covers iOS (m4a) and web (webm) in one place.
 *
 * Two details are load-bearing:
 *
 *  - the input is written to a temp **file**, never piped in. Android's m4a is
 *    an MP4 container whose `moov` atom frequently sits at the end of the file;
 *    ffmpeg cannot seek a pipe and fails with "moov atom not found".
 *  - the output goes to `pipe:1` and is collected in memory, so no second temp
 *    file is created for a clip that is only a few hundred KB.
 */
function resolveFfmpegPath(): string {
  // Explicit override first: ffmpeg-static downloads a platform binary at
  // install time, which can fail behind a restrictive network. Falling back to
  // an env var lets a deployment point at a system ffmpeg instead.
  const override = process.env.FFMPEG_PATH;
  if (override && override.trim()) return override.trim();
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const bundled = require('ffmpeg-static') as string | null;
    if (bundled) return bundled;
  } catch {
    // Not installed; fall through to the PATH lookup.
  }
  return 'ffmpeg';
}

async function transcodeToWav(input: Buffer): Promise<Buffer> {
  const ffmpegPath = resolveFfmpegPath();
  const tmpInput = join(tmpdir(), `muse-asr-${randomUUID()}.bin`);

  // A few hundred KB written once; this is far cheaper than teaching the client
  // to encode PCM.
  await fs.writeFile(tmpInput, input);

  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(
        ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          // Read from the file, not stdin: see the moov-atom note above.
          '-i',
          tmpInput,
          '-ac',
          '1',
          '-ar',
          '16000',
          '-acodec',
          'pcm_s16le',
          '-f',
          'wav',
          'pipe:1',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      const chunks: Buffer[] = [];
      let stderr = '';

      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => {
        // Bounded: a pathological file can produce a lot of noise.
        if (stderr.length < 4000) stderr += chunk.toString();
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          resolve(Buffer.concat(chunks));
          return;
        }
        reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
      });
    });
  } finally {
    await fs.unlink(tmpInput).catch(() => undefined);
  }
}

/**
 * Speech to text (`POST /v1/tools/asr`).
 *
 * The phone records a clip and posts it here; the transcript then goes through
 * the normal chat stream so voice and text share one code path. Any input format
 * is accepted and normalised to WAV before forwarding.
 */
tools.post('/asr', async (c) => {
  if (!deepseekSearchEnabled) {
    return c.json({ error: '语音识别未配置：需要设置 DEEPSEEK_API_KEY' }, 503);
  }

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: 'expected multipart/form-data with an audio file' }, 400);
  }

  const file = form.get('file');
  if (!(file instanceof File)) return c.json({ error: 'file field is required' }, 400);

  const maxBytes = Number(process.env.ASR_MAX_MB ?? 25) * 1024 * 1024;
  if (file.size > maxBytes) return c.json({ error: 'audio file too large' }, 413);

  try {
    // Normalise to WAV regardless of what the client sent: the phone uploads
    // m4a/AAC, the browser uploads webm, and DeepSeek accepts neither.
    const source = Buffer.from(await file.arrayBuffer());
    let wav: Buffer;
    try {
      wav = await transcodeToWav(source);
    } catch (error) {
      return c.json(
        {
          error: `音频转码失败：${error instanceof Error ? error.message : 'unknown'}`,
          hint: '服务器需要可用的 ffmpeg（FFMPEG_PATH 或 ffmpeg-static）',
        },
        502,
      );
    }

    const upstream = new FormData();
    // Name and MIME must describe the *converted* bytes, not the upload.
    // `Buffer` is typed against `ArrayBufferLike` (which includes
    // SharedArrayBuffer) and is not a valid `BlobPart`, so copy into a plain
    // Uint8Array backed by its own ArrayBuffer.
    const wavBytes = new Uint8Array(wav.byteLength);
    wavBytes.set(wav);
    upstream.append('file', new Blob([wavBytes], { type: 'audio/wav' }), 'clip.wav');

    const response = await fetch(`${DEEPSEEK_BASE}/v1/tools/asr`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${DEEPSEEK_API_KEY}` },
      body: upstream,
      signal: AbortSignal.timeout(120_000),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      return c.json({ error: `ASR ${response.status}: ${detail.slice(0, 200)}` }, 502);
    }

    const payload = (await response.json()) as { text?: string; duration_ms?: number };
    return c.json({ text: payload.text ?? '', durationMs: payload.duration_ms ?? 0 });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'ASR 失败' }, 502);
  }
});

/** Direct search, used by the app when the agent does not need to reason about it. */
tools.get('/web-search', async (c) => {
  if (!deepseekSearchEnabled) {
    return c.json({ error: '网页搜索未配置：需要设置 DEEPSEEK_API_KEY' }, 503);
  }
  const query = (c.req.query('q') ?? '').trim();
  if (!query) return c.json({ error: 'q is required' }, 400);

  try {
    const results = await deepseekSearch({
      query,
      count: Number(c.req.query('limit') ?? 8),
      needContent: c.req.query('content') === '1',
    });
    return c.json({ query, results });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '搜索失败' }, 502);
  }
});

export default tools;

// ---------------------------------------------------------------------------
// Amap: location resolution, nearby search, routing, weather
// ---------------------------------------------------------------------------

function parseCoord(latText?: string, lngText?: string): { lat: number; lng: number } | null {
  const lat = Number(latText);
  const lng = Number(lngText);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}

/**
 * Resolves a coordinate into an address plus a semantic place tag.
 *
 * This is the call the phone makes after every meaningful location change; the
 * result feeds `snapshot.location` so the proactive gate has something real to
 * reason about instead of `placeTag: 'unknown'`.
 */
tools.get('/location/resolve', async (c) => {
  if (!amapEnabled) return c.json({ error: '高德未配置：需要设置 AMAP_WEB_KEY' }, 503);

  const raw = parseCoord(c.req.query('lat'), c.req.query('lng'));
  if (!raw) return c.json({ error: 'lat and lng are required' }, 400);

  // expo-location returns WGS-84 on Android and GCJ-02 on iOS. `crs=wgs84`
  // tells this endpoint the caller is aware and wants the conversion applied.
  const coord = c.req.query('crs') === 'wgs84' ? toGcj02(raw.lat, raw.lng) : raw;

  try {
    const place = await reverseGeocode({ lat: coord.lat, lng: coord.lng });
    if (!place) return c.json({ found: false }, 200);

    const tag = await inferPlaceTag({
      lat: coord.lat,
      lng: coord.lng,
      poiType: place.poiType,
      poiName: place.poiName,
    });

    return c.json({
      found: true,
      address: place.address,
      city: place.city,
      district: place.district,
      poiName: place.poiName,
      adcode: place.adcode,
      placeTag: tag.tag,
      tagReason: tag.reason,
      coord,
    });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '解析失败' }, 502);
  }
});

/** Nearby places by keyword or Amap category code. */
tools.get('/location/nearby', async (c) => {
  if (!amapEnabled) return c.json({ error: '高德未配置：需要设置 AMAP_WEB_KEY' }, 503);

  const raw = parseCoord(c.req.query('lat'), c.req.query('lng'));
  if (!raw) return c.json({ error: 'lat and lng are required' }, 400);
  const coord = c.req.query('crs') === 'wgs84' ? toGcj02(raw.lat, raw.lng) : raw;

  const category = c.req.query('category') as keyof typeof AMAP_TYPES | undefined;
  const keywords = c.req.query('q');
  if (!keywords && !category) return c.json({ error: 'q or category is required' }, 400);

  try {
    const results = await searchNearby({
      lat: coord.lat,
      lng: coord.lng,
      keywords,
      types: category && category in AMAP_TYPES ? AMAP_TYPES[category] : undefined,
      radius: Number(c.req.query('radius') ?? 2000),
      limit: Number(c.req.query('limit') ?? 10),
    });
    return c.json({ results });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '搜索失败' }, 502);
  }
});

/** Route estimate from a coordinate to an address or place name. */
tools.get('/location/route', async (c) => {
  if (!amapEnabled) return c.json({ error: '高德未配置：需要设置 AMAP_WEB_KEY' }, 503);

  const raw = parseCoord(c.req.query('lat'), c.req.query('lng'));
  const destination = (c.req.query('to') ?? '').trim();
  if (!raw || !destination) return c.json({ error: 'lat, lng and to are required' }, 400);
  const coord = c.req.query('crs') === 'wgs84' ? toGcj02(raw.lat, raw.lng) : raw;

  try {
    const target = await geocodeAddress(destination);
    if (!target) return c.json({ found: false, error: '找不到该地点' }, 200);
    const route = await estimateRoute({
      from: coord,
      to: { lat: target.lat, lng: target.lng },
      mode: c.req.query('mode') === 'walking' ? 'walking' : 'driving',
    });
    return c.json({ found: Boolean(route), target, route });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '路线规划失败' }, 502);
  }
});

/** Local weather by adcode or city name. */
tools.get('/location/weather', async (c) => {
  if (!amapEnabled) return c.json({ error: '高德未配置：需要设置 AMAP_WEB_KEY' }, 503);
  try {
    const weather = await getLocalWeather({
      adcode: c.req.query('adcode'),
      city: c.req.query('city'),
    });
    if (!weather) return c.json({ found: false }, 200);
    return c.json({ found: true, weather });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '天气查询失败' }, 502);
  }
});

// ---------------------------------------------------------------------------
// Saved places (home / office / gym …) used by the trip planner
// ---------------------------------------------------------------------------

tools.get('/places', async (c) => {
  const places = await listPlaces();
  return c.json({
    places: places.map((place) => ({
      ...place,
      defaultRadius: defaultRadiusForPlace(place.key),
    })),
  });
});

/**
 * Saves a place in two ways:
 *  - with lat/lng, when the app already has a fix (fence capture),
 *  - with `address` only, which is geocoded server-side.
 *
 * Geocoded results are stored with lower confidence so a user-confirmed
 * coordinate is never silently replaced by a guess.
 */
tools.post('/places', async (c) => {
  const body = await c.req
    .json<{ key?: string; label?: string; lat?: number; lng?: number; address?: string }>()
    .catch(() => ({}) as { key?: string; label?: string; lat?: number; lng?: number; address?: string });

  if (!body.key || !body.label) return c.json({ error: 'key and label are required' }, 400);

  if (Number.isFinite(body.lat) && Number.isFinite(body.lng)) {
    const place = await savePlace({
      key: body.key,
      label: body.label,
      lat: Number(body.lat),
      lng: Number(body.lng),
      address: body.address,
      source: 'user',
    });
    pushToClients({ type: 'places_updated', updatedAt: new Date().toISOString() });
    return c.json(place, 201);
  }

  if (!body.address) {
    return c.json({ error: 'provide lat/lng or an address to geocode' }, 400);
  }
  if (!amapEnabled) return c.json({ error: '高德未配置：无法解析地址' }, 503);

  const resolved = await geocodeAddress(body.address);
  if (!resolved) return c.json({ error: `找不到地址：${body.address}` }, 404);

  const place = await savePlace({
    key: body.key,
    label: body.label,
    lat: resolved.lat,
    lng: resolved.lng,
    address: resolved.address,
    source: 'geocoded',
  });
  pushToClients({ type: 'places_updated', updatedAt: new Date().toISOString() });
  return c.json(place, 201);
});

tools.delete('/places/:key', async (c) => {
  const removed = await deletePlace(c.req.param('key'));
  if (removed) {
    pushToClients({ type: 'places_updated', updatedAt: new Date().toISOString() });
  }
  return c.json({ removed });
});

/**
 * Typed-ahead place suggestions for the picker.
 *
 * Several matches, not one: "望京SOHO" / "望京 SOHO 塔 1" / "望京SOHO T2" are all
 * plausible, and picking the wrong one puts the commute plan hundreds of metres
 * off. Letting the user choose beats guessing.
 */
tools.get('/places/suggest', async (c) => {
  if (!amapEnabled) return c.json({ error: '高德未配置：需要 AMAP_WEB_KEY' }, 503);
  const q = (c.req.query('q') ?? '').trim();
  if (!q) return c.json({ results: [] });

  try {
    const results = await suggestPlaces({
      query: q,
      city: c.req.query('city'),
      limit: Number(c.req.query('limit') ?? 6),
    });
    return c.json({ results });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '搜索失败' }, 502);
  }
});

/** Resolve a name to coordinates, for the app's own pickers. */
tools.get('/places/resolve', async (c) => {
  const query = (c.req.query('q') ?? '').trim();
  if (!query) return c.json({ error: 'q is required' }, 400);

  const saved = await findPlace(query);
  if (saved) return c.json({ found: true, cached: true, place: saved });

  if (!amapEnabled) return c.json({ found: false }, 200);
  const resolved = await geocodeAddress(query);
  return c.json({ found: Boolean(resolved), cached: false, place: resolved });
});