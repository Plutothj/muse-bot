/**
 * DeepSeek text-to-speech (`POST /v1/tools/tts`).
 *
 * Returns audio bytes, not text, so it is not a Mastra tool — tools would have
 * to base64 the blob into the model context. Instead the app streams audio over
 * `POST /v1/tts` and plays it locally.
 *
 * Voices: `stella` (female) and `tide` (male). Formats: `wav` or raw 16-bit
 * mono PCM at 24kHz.
 */
const DEEPSEEK_BASE = process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com';
const apiKey = process.env.DEEPSEEK_API_KEY;

export const deepseekTtsEnabled = Boolean(apiKey);

export type TtsVoice = 'stella' | 'tide';
export type TtsFormat = 'wav' | 'pcm';

/** DeepSeek caps a single request; longer text has to be split client-side. */
export const TTS_MAX_CHARS = Number(process.env.DEEPSEEK_TTS_MAX_CHARS ?? 4_000);

export type TtsResult = {
  audio: Uint8Array;
  contentType: string;
  voice: TtsVoice;
  format: TtsFormat;
};

export async function synthesizeSpeech(input: {
  text: string;
  voice?: TtsVoice;
  format?: TtsFormat;
  filterMarkdown?: boolean;
}): Promise<TtsResult> {
  if (!apiKey) throw new Error('DEEPSEEK_API_KEY 未配置，无法合成语音');

  const text = input.text.trim();
  if (!text) throw new Error('文本为空');
  if (text.length > TTS_MAX_CHARS) {
    throw new Error(`文本超过 ${TTS_MAX_CHARS} 字符上限，请分段合成`);
  }

  const format = input.format ?? 'wav';
  const voice = input.voice ?? 'stella';

  const response = await fetch(`${DEEPSEEK_BASE}/v1/tools/tts`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      text,
      voice_id: voice,
      format,
      // Markdown markers should not be read aloud ("**bold**" → "bold").
      filter_markdown: input.filterMarkdown ?? true,
    }),
    signal: AbortSignal.timeout(60_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`DeepSeek TTS ${response.status}: ${detail.slice(0, 200)}`);
  }

  const audio = new Uint8Array(await response.arrayBuffer());
  return {
    audio,
    contentType: format === 'pcm' ? 'audio/pcm' : 'audio/wav',
    voice,
    format,
  };
}

/**
 * Splits long text into speakable chunks on sentence boundaries.
 *
 * Naive slicing cuts mid-word and produces audible artifacts, so this prefers
 * CJK/latin sentence terminators and falls back to a hard cut only when a single
 * sentence exceeds the cap.
 */
export function splitForSpeech(text: string, maxChars = TTS_MAX_CHARS): string[] {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean ? [clean] : [];

  const chunks: string[] = [];
  let current = '';

  for (const sentence of clean.match(/[^。！？.!?\n]+[。！？.!?\n]*/g) ?? [clean]) {
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let i = 0; i < sentence.length; i += maxChars) {
        chunks.push(sentence.slice(i, i + maxChars));
      }
      continue;
    }
    if (current.length + sentence.length > maxChars) {
      chunks.push(current);
      current = sentence;
    } else {
      current += sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks.filter((chunk) => chunk.trim().length > 0);
}
