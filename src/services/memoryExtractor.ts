import { applyExtraction } from './memoryRetriever.js';
import { containsSecret } from './memorySafety.js';
import { memoryExtractionSchema, sanitizeExtraction, type MemoryExtraction } from './memorySafety.js';
import { fastModel } from '../mastra/config.js';
import { forgetProfileField, PROFILE_FIELDS, startProfileSourceTask, syncWorkingMemoryField } from './userProfile.js';
import { deleteFact, getFact, listFacts, startMemorySourceTask } from '../storage/memory.js';
import { normalizeMemoryFact, validTimeZone } from './importantDates.js';
import { getLiveSnapshot } from './liveContext.js';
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
 * Profile fields are synchronized into the Mastra WorkingMemory used by the
 * main agent. Fact rows retain their actual provenance and confidence; explicit
 * console edits remain protected from later model inference.
 */
const EXTRACTION_PROMPT = `你是 Muse 的记忆抽取器。阅读用户的最新一轮发言，抽取长期事实与情景记忆。

一、episode（值得记住的"发生了什么"）
- 例如：「和房东谈妥了续租到明年 6 月」「医生建议两周后复查」。
- 只抽有后续价值的事件，日常寒暄不抽。
- importance 1-5：3=一般，4=重要，5=会影响后续决策。

二、facts（用户自己会管理的长期条目）
- 包括明确自述的个人画像与其他长期偏好（咖啡口味、固定航司、联系方式偏好）。
- 画像只能使用这些稳定键：${PROFILE_FIELDS.map((field) => field.key).join('、')}。
- 家庭关系、健康注意事项、目标、兴趣、节律与沟通边界等可选字段，仅用户在本轮明确自述时逐步补全；未知留空，不由设备使用、语气、他人信息推断，不要求用户逐项回答。
- 起床与就寝分别保存为 wake_time 与 sleep_time，content 只填各自时间，禁止合并成 schedule。
- 姓名、性别、年龄、身高、体重只根据用户亲口自述，绝不从语气或行为推测；其他画像也不补猜测。
- 不要把 Muse 回复中的假设或建议当作用户事实。
- 生日、家人生日、结婚纪念日及用户指定的重要日子属于 important_date，绝不是 preference。不同人物使用不同稳定 factKey，例如 birthday_self、birthday_mother、anniversary_wedding。
- 日期明确时 content 是 JSON 字符串：{"title":"妈妈生日","person":"妈妈","date":"05-12","calendar":"gregorian","repeat":"yearly","timeZone":"Asia/Shanghai","remind":true}。时区采用本轮上下文提供的用户时区；只有用户明确的日期、人物、历法可写入；不能从年龄反推生日。
- 未说明公历/农历时 calendar=unknown；农历使用 lunar 并保留原日期文字，禁止自行换算。一次事件 repeat=once 且公历日期需完整年份。日期不明确时保存原话并标注待确认，不编造日期。用户不想被提醒则 remind=false。
- 家庭关系与重要日期分别保存并保留明确人物称呼，不合并不同家人的生日。所有此类信息默认 private。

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
  const memorySourceTask = startMemorySourceTask();
  const extractionStartedAt = sourceTask.startedAt;
  const snapshotTimeZone = getLiveSnapshot()?.timezone;
  const timeZone = snapshotTimeZone && validTimeZone(snapshotTimeZone) ? snapshotTimeZone : 'UTC';
  if (!userText) return null;
  // Brief explicit self-reports ("我叫小王", "7点起") still carry profile data.
  const profileSignal = /(我叫|叫我|我姓|我住|我是|起床|就寝|睡|通勤|身高|体重|生日|纪念日|[0-9一二三四五六七八九十]+点起)/.test(userText);
  if (userText.length < 4 && !profileSignal) return null;
  if (userText.length < 8 && !/(记住|以后|别再|忘掉)/.test(userText) && !profileSignal) return null;

  const agent = await getExtractor();
  if (!agent) return null;

  try {
    const known = await listFacts();
    const result = await agent.generate(
      [
        EXTRACTION_PROMPT,
        '',
        `本轮用户时区（来自设备实时快照）：${timeZone}${snapshotTimeZone ? '' : '（尚未同步，暂用 UTC；不得猜测用户所在地）'}`,
        `当前已知事实键（仅用于人物匹配与遗忘，不是本轮新证据）：${known.map((fact) => fact.factKey).join(', ').slice(0, 3000)}`,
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
    const profileKeys = new Set(PROFILE_FIELDS.map((field) => field.key));
    const [existing, deleted] = await Promise.all([listFacts(), listFacts({ status: 'deleted' })]);
    const safe = sanitizeExtraction(parsed, { userText, timeZone, existingFacts: existing });
    let profileWritten = 0;
    for (const fact of safe.facts.filter((item) => profileKeys.has(item.factKey))) {
      // Only explicit statements update a profile; low-confidence guesses stay
      // out of it, especially identity and health measurements.
      if (fact.confidence < 0.8 || fact.category === 'important_date') continue;
      if (deleted.some((item) => item.factKey === fact.factKey && Date.parse(item.updatedAt) > extractionStartedAt)) continue;
      const confirmed = existing.find((item) => item.factKey === fact.factKey && item.confidence >= 1);
      if (confirmed && confirmed.content !== fact.content) continue;
      await syncWorkingMemoryField(fact.factKey, fact.content, {
        sourceTask, memorySourceTask,
        provenance: { confidence: fact.confidence, sourceRef: input.threadId ?? 'chat:main' },
      });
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
      sourceTask: memorySourceTask,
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
  sourceRef?: string;
  createOnly?: boolean;
}): Promise<void> {
  // The console is just another write path: a password typed into the memory
  // editor must be rejected exactly like one the model tried to save.
  const fact = normalizeMemoryFact(input);
  const previous = (await listFacts()).find((item) => item.factKey === fact.factKey);
  fact.sourceRef = fact.sourceRef ?? previous?.sourceRef ?? 'user:memory-console';
  if ([fact.content, fact.factKey, fact.sourceRef ?? ''].some(containsSecret)) {
    throw new Error('这条内容看起来包含密码/验证码/卡号，已拒绝保存');
  }
  await applyExtraction({
    facts: [{ ...fact, confidence: 1 }],
    createOnly: input.createOnly,
  });
  void syncMemoryFactToPlace(fact.factKey, fact.content).catch(() => undefined);
}

/** Soft deletion preserves a tombstone so late model output cannot resurrect a fact. */
export async function forgetFactById(id: string): Promise<boolean> {
  const fact = await getFact(id);
  const removed = await deleteFact(id);
  if (removed && fact) void removePlaceLinkedToFact(fact.factKey).catch(() => undefined);
  return removed;
}
