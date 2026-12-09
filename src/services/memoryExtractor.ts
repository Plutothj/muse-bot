import { applyExtraction } from './memoryRetriever.js';
import { containsSecret } from './memorySafety.js';
import { memoryExtractionSchema, sanitizeExtraction, type MemoryExtraction } from './memorySafety.js';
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
 *
 * ## What this does NOT extract
 *
 * The user profile (name, height, weight, habits…) belongs to Mastra
 * `WorkingMemory`, which `museAgent` updates itself through its built-in tool.
 * Re-extracting those fields here created a second, quietly diverging copy of
 * the profile — the model then saw two descriptions of the same person. This
 * pass is limited to what WorkingMemory cannot represent: dated episodes and
 * free-form facts that need confidence/supersession and the user-editable
 * Markdown mirrors.
 */
const EXTRACTION_PROMPT = `你是 Muse 的记忆抽取器。阅读用户的最新一轮发言，抽取两类内容。

一、episode（值得记住的"发生了什么"）
- 例如：「和房东谈妥了续租到明年 6 月」「医生建议两周后复查」。
- 只抽有后续价值的事件，日常寒暄不抽。
- importance 1-5：3=一般，4=重要，5=会影响后续决策。

二、facts（用户自己会管理的长期条目）
- 只抽不适合放进结构化画像、但需要长期保留的偏好或约定。
- 例如：常喝的咖啡口味、固定航司、某人的联系方式偏好。
- **不要**抽姓名、性别、年龄、身高、体重、作息、职业、通勤方式、常住城市——
  这些由系统内置的用户画像负责，重复抽取会造成两份互相矛盾的记录。

规则：
1. 不抽临时状态（今天心情、此刻电量、一次性的天气），也不抽系统提示内容。
2. 用户明确说"记住/以后/我一直"时 confidence 记 1.0；普通陈述 0.8；从语气推断的 0.6。
3. 用户明确要求"忘掉/别再提"的，放进 forget，factKey 必须与已有记忆的键一致；不确定时留空。
4. 绝不记录密码、验证码、银行卡、身份证、API 密钥。
5. factKey 用稳定的 snake_case 槽位名，同一个概念永远用同一个键。
6. 什么都没有的时候返回空数组，不要为了交差编造。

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
