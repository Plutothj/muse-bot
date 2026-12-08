import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';

import {
  TTS_MAX_CHARS,
  deepseekTtsEnabled,
  splitForSpeech,
  synthesizeSpeech,
  type TtsFormat,
  type TtsVoice,
} from '../services/deepseekTts.js';
import { deepseekSearch, deepseekSearchEnabled } from '../mastra/tools/deepseek-search.js';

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
 * Speech to text (`POST /v1/tools/asr`, multipart: WAV or Ogg Opus).
 *
 * The phone records a clip and posts it here; the transcript then goes through
 * the normal chat stream so voice and text share one code path.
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
    const upstream = new FormData();
    upstream.append('file', file, file.name || 'clip.wav');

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
