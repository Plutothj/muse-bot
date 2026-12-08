import { z } from 'zod';
import { createTool } from '@mastra/core/tools';

/**
 * DeepSeek web search (`POST /v1/tools/search`).
 *
 * The API returns ranked, structured results with a long `summary` written for a
 * model to read, which is far more useful than scraping a results page. Content
 * bodies are opt-in (`need_content`) because they are the expensive part.
 */
const DEEPSEEK_BASE = process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com';
const apiKey = process.env.DEEPSEEK_API_KEY;

export const deepseekSearchEnabled = Boolean(apiKey);

export type DeepSeekSearchResult = {
  title: string;
  url: string;
  snippet: string;
  summary: string;
  content: string;
  siteName: string | null;
  date: string | null;
  rerankScore: number;
  authority: number;
};

type RawResult = {
  rerank_score?: number;
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  site_name?: string | null;
  date?: string | null;
  authority?: number;
};

export async function deepseekSearch(input: {
  query: string;
  count?: number;
  needContent?: boolean;
  oriQuestion?: string;
}): Promise<DeepSeekSearchResult[]> {
  if (!apiKey) throw new Error('DEEPSEEK_API_KEY 未配置，无法使用网页搜索');

  const response = await fetch(`${DEEPSEEK_BASE}/v1/tools/search`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      query: input.query.slice(0, 128),
      count: Math.min(Math.max(input.count ?? 8, 1), 50),
      need_content: Boolean(input.needContent),
      ...(input.oriQuestion ? { ori_question: input.oriQuestion.slice(0, 128) } : {}),
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`DeepSeek search ${response.status}: ${detail.slice(0, 200)}`);
  }

  const payload = (await response.json()) as { results?: RawResult[] };
  return (payload.results ?? []).map((raw) => ({
    title: String(raw.title ?? ''),
    url: String(raw.url ?? ''),
    snippet: String(raw.snippet ?? ''),
    summary: String(raw.summary ?? ''),
    content: String(raw.content ?? ''),
    siteName: raw.site_name ?? null,
    date: raw.date ?? null,
    rerankScore: Number(raw.rerank_score ?? 0),
    authority: Number(raw.authority ?? -1),
  }));
}

/** Only results DeepSeek itself rates as high quality. */
export function highQuality(results: DeepSeekSearchResult[]): DeepSeekSearchResult[] {
  return results.filter((result) => result.rerankScore >= 1.5);
}

export const webSearchTool = createTool({
  id: 'web_search',
  description:
    'Search the web and get ranked results with a model-readable summary of each page. Use this for anything time-sensitive, factual, or beyond your training data instead of guessing.',
  inputSchema: z.object({
    query: z.string().describe('Search query, supports site: and quoted phrases, max 128 chars'),
    count: z.number().min(1).max(20).default(8).describe('How many results to return'),
    needContent: z
      .boolean()
      .default(false)
      .describe('Also fetch full page content (slower and pricier); prefer summaries'),
    reason: z.string().optional().describe('Why this search is needed, shown in progress UI'),
  }),
  outputSchema: z.object({
    query: z.string(),
    results: z.array(
      z.object({
        title: z.string(),
        url: z.string(),
        snippet: z.string(),
        summary: z.string(),
        siteName: z.string().nullable(),
        date: z.string().nullable(),
        score: z.number(),
      }),
    ),
    note: z.string().optional(),
  }),
  execute: async (input) => {
    if (!apiKey) {
      return {
        query: input.query,
        results: [],
        note: '网页搜索未配置：需要设置 DEEPSEEK_API_KEY。请告知用户当前无法联网检索，不要编造结果。',
      };
    }

    try {
      const results = await deepseekSearch({
        query: input.query,
        count: input.count,
        needContent: input.needContent,
      });

      return {
        query: input.query,
        results: results.map((result) => ({
          title: result.title,
          url: result.url,
          // Summary is written for a model; snippet is for display.
          snippet: result.snippet,
          summary: result.summary || result.content.slice(0, 1_200),
          siteName: result.siteName,
          date: result.date,
          score: result.rerankScore,
        })),
      };
    } catch (error) {
      return {
        query: input.query,
        results: [],
        note: `搜索失败：${error instanceof Error ? error.message : '未知错误'}。请如实告知用户，不要编造结果。`,
      };
    }
  },
});
