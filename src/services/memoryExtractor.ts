import { applyExtraction } from './memoryRetriever.js';
import { containsSecret } from './memorySafety.js';
import { memoryExtractionSchema, sanitizeExtraction, type MemoryExtraction } from './memorySafety.js';
import { fastModel } from '../mastra/config.js';
import { memoryFacts } from '../db/schema.js';
import { db } from '../db/index.js';
import { eq } from 'drizzle-orm';
import { forgetProfileField, PROFILE_FIELDS, startProfileSourceTask, syncWorkingMemoryField } from './userProfile.js';
import { listFacts } from '../storage/memory.js';
import { removePlaceLinkedToFact, syncMemoryFactToPlace } from '../storage/places.js';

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
 * Profile fields are extracted into the same Mastra WorkingMemory that the
 * main agent uses. They are not duplicated into memory_facts. Explicit console
 * edits remain confidence-1 facts and cannot be replaced by model inference.
 */
const EXTRACTION_PROMPT = `你是 Muse 的记忆抽取器。阅读用户的最新一轮发言，抽取长期事实与情景记忆。

一、episode（值得记住的"发生了什么"）
- 例如：「和房东谈妥了续租到明年 6 月」「医生建议两周后复查」。
- 只抽有后续价值的事件，日常寒暄不抽。
- importance 1-5：3=一般，4=重要，5=会影响后续决策。

二、facts（用户自己会管理的长期条目）
- 包括明确自述的个人画像与其他长期偏好（咖啡口味、固定航司、联系方式偏好）。
- 画像只能使用这些稳定键：display_name、gender、age_range、height_cm、weight_kg、wake_time、sleep_time、exercise_habit、diet_preference、occupation、commute_mode、work_location、home_city。
- 起床与就寝分别保存为 wake_time 与 sleep_time，content 只填各自时间，禁止合并成 schedule。
- 姓名、性别、年龄、身高、体重只根据用户亲口自述，绝不从语气或行为推测；其他画像也不补猜测。
- 不要把 Muse 回复中的假设或建议当作用户事实。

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
  const sourceTask = startProfileSourceTask();
  const extractionStartedAt = sourceTask.startedAt;
  if (!userText) return null;
  // Brief explicit self-reports ("我叫小王", "7点起") still carry profile data.
  const profileSignal = /(我叫|叫我|我姓|我住|我是|起床|就寝|睡|通勤|身高|体重|[0-9一二三四五六七八九十]+点起)/.test(userText);
  if (userText.length < 4 && !profileSignal) return null;
  if (userText.length < 8 && !/(记住|以后|别再|忘掉)/.test(userText) && !profileSignal) return null;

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

    const profileKeys = new Set(PROFILE_FIELDS.map((field) => field.key));
    const [existing, deleted] = await Promise.all([listFacts(), listFacts({ status: 'deleted' })]);
    let profileWritten = 0;
    for (const fact of safe.facts.filter((item) => profileKeys.has(item.factKey))) {
      // Only explicit statements update a profile; low-confidence guesses stay
      // out of it, especially identity and health measurements.
      if (fact.confidence < 0.8) continue;
      if (deleted.some((item) => item.factKey === fact.factKey && Date.parse(item.updatedAt) > extractionStartedAt)) continue;
      const confirmed = existing.find((item) => item.factKey === fact.factKey && item.confidence >= 1);
      if (confirmed && confirmed.content !== fact.content) continue;
      await syncWorkingMemoryField(fact.factKey, fact.content, { sourceTask });
      void syncMemoryFactToPlace(fact.factKey, fact.content).catch(() => undefined);
      profileWritten += 1;
    }
    for (const request of safe.forget.filter((item) => profileKeys.has(item.factKey))) {
      await forgetProfileField(request.factKey);
      void removePlaceLinkedToFact(request.factKey).catch(() => undefined);
    }
    const nonProfileFacts = safe.facts.filter((item) => !profileKeys.has(item.factKey));
    const outcome = await applyExtraction({
      facts: nonProfileFacts,
      forget: safe.forget.filter((item) => !profileKeys.has(item.factKey)),
      episode: safe.episode,
      threadId: input.threadId,
    });
    for (const fact of nonProfileFacts) {
      void syncMemoryFactToPlace(fact.factKey, fact.content).catch(() => undefined);
    }
    for (const req of safe.forget.filter((item) => !profileKeys.has(item.factKey))) {
      void removePlaceLinkedToFact(req.factKey).catch(() => undefined);
    }
    console.log(
      `[memory] extracted ${outcome.written} facts, forgot ${outcome.forgotten}${outcome.episode ? ', 1 episode' : ''}`,
    );
    return { written: outcome.written + profileWritten, forgotten: outcome.forgotten };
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
  void syncMemoryFactToPlace(input.factKey, input.content).catch(() => undefined);
}

/** Removes a fact outright (hard delete) when the user asks from the console. */
export async function forgetFactById(id: string): Promise<boolean> {
  const rows = await db
    .select({ id: memoryFacts.id, factKey: memoryFacts.factKey })
    .from(memoryFacts)
    .where(eq(memoryFacts.id, id));
  if (rows.length === 0) return false;
  await db
    .update(memoryFacts)
    .set({ status: 'deleted', updatedAt: new Date().toISOString() })
    .where(eq(memoryFacts.id, id));
  void removePlaceLinkedToFact(rows[0].factKey).catch(() => undefined);
  return true;
}
