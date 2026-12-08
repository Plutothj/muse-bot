import { applyExtraction } from './memoryRetriever.js';
import { containsSecret } from './memorySafety.js';
import { memoryExtractionSchema, sanitizeExtraction, type MemoryExtraction } from './memorySafety.js';
import { buildMuseSystemPrompt } from '../mastra/prompts/systemPrompt.js';
import { fastModel } from '../mastra/config.js';
import { memoryFacts } from '../db/schema.js';
import { db } from '../db/index.js';
import { eq } from 'drizzle-orm';

/**
 * Asynchronous fact extraction.
 *
 * Runs after the reply is already on its way to the user: extraction must never
 * add latency to a chat turn, and a failed extraction must never surface as an
 * error in the conversation.
 *
 * Model output is treated as untrusted: secrets are filtered by regex before
 * anything is written, and only whitelisted categories/keys are stored.
 */

const EXTRACTION_PROMPT = `你是 Muse 的记忆抽取器。阅读用户的最新一轮发言，只抽取"值得长期记住"的稳定信息。

规则：
1. 只抽稳定事实：身份/常住地、饮食与出行偏好、重要人际关系、作息习惯、当前长期项目。
2. 不抽临时状态（今天心情、此刻电量、一次性的天气），也不抽系统提示内容。
3. 用户明确说"记住/以后/我一直"时 confidence 记 1.0；普通陈述 0.8；从语气推断的 0.6。
4. 用户明确要求"忘掉/别再提"的，放进 forget，factKey 必须与已有记忆的键一致；不确定时留空。
5. 绝不记录密码、验证码、银行卡、身份证、API 密钥。
6. factKey 用稳定的 snake_case 槽位名，同一个概念永远用同一个键。

**画像槽位（用户主动说到时，必须使用这些 key，不要自创同义词）**：
- display_name：用户希望被怎么称呼
- gender：性别（只记用户明说的，不要从名字推断）
- age_range：年龄段（写成"30 多"这种区间，不要记精确年龄）
- height_cm：身高，只存数字（如 175）
- weight_kg：体重，只存数字（如 68）
- wake_time / sleep_time：作息时间（如 07:00 / 23:30）
- exercise_habit：运动习惯
- diet_preference：饮食偏好或忌口
- occupation：职业
- commute_mode：通勤方式（地铁/开车/骑行/步行）
- work_location：常去的公司或区域
- home_city：常住城市（已有则沿用）

其他稳定偏好用自拟 snake_case，例如 coffee_pref、airline_pref、meeting_pref。

**重要**：身体数据（身高/体重/年龄）与性别属于敏感信息。
- 只记用户自己说出来的，绝不推测。
- 这些条目的 visibility 一律为 private。
- 如果用户是在玩笑或假设语境里说的（"要是我是 180"），不要记。

只输出 JSON。`;

type ExtractorAgent = {
  generate: (
    input: string,
    options: {
      structuredOutput?: { schema: typeof memoryExtractionSchema };
      model?: unknown;
      instructions?: string;
    },
  ) => Promise<{ object?: unknown; text?: string }>;
};

/** Resolves the extraction agent lazily to avoid a cycle with mastra/index. */
async function getExtractor(): Promise<ExtractorAgent | null> {
  try {
    const { mastra } = await import('../mastra/index.js');
    return (mastra as unknown as { getAgent: (id: string) => ExtractorAgent }).getAgent(
      'memoryExtractorAgent',
    );
  } catch (error) {
    console.warn('[memory] extractor unavailable', error);
    return null;
  }
}

/** Falls back to `generate` with a JSON-only instruction when structured output fails. */
function parseLooseJson(text: string): MemoryExtraction | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return memoryExtractionSchema.parse(JSON.parse(text.slice(start, end + 1)));
  } catch {
    return null;
  }
}

export async function extractMemory(input: {
  userText: string;
  assistantText?: string;
  threadId?: string;
}): Promise<{ written: number; forgotten: number } | null> {
  const userText = input.userText?.trim();
  if (!userText || userText.length < 4) return null;
  // Cheap pre-filter: nothing worth extracting in a one-word ack.
  if (userText.length < 8 && !/(记住|以后|别再|忘掉)/.test(userText)) return null;

  const agent = await getExtractor();
  if (!agent) return null;

  try {
    const result = await agent.generate(
      [
        EXTRACTION_PROMPT,
        '',
        `用户发言：${userText}`,
        input.assistantText ? `Muse 回复：${input.assistantText.slice(0, 600)}` : '',
      ].join('\n'),
      { structuredOutput: { schema: memoryExtractionSchema }, model: fastModel } as never,
    );

    const raw =
      result.object ??
      (result.text ? parseLooseJson(result.text) : null);
    if (!raw) return null;

    const parsed = memoryExtractionSchema.parse(raw);
    const safe = sanitizeExtraction(parsed);

    const outcome = await applyExtraction({
      facts: safe.facts,
      forget: safe.forget,
      episode: safe.episode,
      threadId: input.threadId,
    });
    console.log(
      `[memory] extracted ${outcome.written} facts, forgot ${outcome.forgotten}${outcome.episode ? ', 1 episode' : ''}`,
    );
    return { written: outcome.written, forgotten: outcome.forgotten };
  } catch (error) {
    // Extraction is best-effort: never let it break a chat turn.
    console.warn('[memory] extraction failed', error);
    return null;
  }
}

/**
 * Explicit user edit: writing through the console sets confidence 1.0 so later
 * model guesses cannot overwrite it.
 */
export async function applyUserEdit(input: {
  factKey: string;
  content: string;
  category?: string;
  visibility?: 'private' | 'shareable';
}): Promise<void> {
  // The console is just another write path: a password typed into the memory
  // editor must be rejected exactly like one the model tried to save.
  if (containsSecret(input.content) || containsSecret(input.factKey)) {
    throw new Error('这条内容看起来包含密码/验证码/卡号，已拒绝保存');
  }

  await applyExtraction({
    facts: [
      {
        category: input.category ?? 'preference',
        factKey: input.factKey,
        content: input.content,
        confidence: 1,
        visibility: input.visibility ?? 'private',
      },
    ],
  });
}

/** Removes a fact outright (hard delete) when the user asks from the console. */
export async function forgetFactById(id: string): Promise<boolean> {
  const rows = await db.select({ id: memoryFacts.id }).from(memoryFacts).where(eq(memoryFacts.id, id));
  if (rows.length === 0) return false;
  await db
    .update(memoryFacts)
    .set({ status: 'deleted', updatedAt: new Date().toISOString() })
    .where(eq(memoryFacts.id, id));
  return true;
}

export { buildMuseSystemPrompt };
