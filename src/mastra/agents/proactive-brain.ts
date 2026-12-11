import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import {
  amapEnabled,
  estimateRoute,
  geocodeAddress,
  getLocalWeather,
  searchNearby,
  toGcj02,
} from '../../services/amap.js';
import { getLiveSnapshot } from '../../services/liveContext.js';
import { retrieveMemory } from '../../services/memoryRetriever.js';
import { getRainOutlook } from '../../services/weather.js';
import { defaultModel, fastModel } from '../config.js';

/**
 * Proactive Perception Brain (`proactiveBrainAgent`) & Stage-2 Refiner (`proactiveRefinerAgent`).
 *
 * Replaces rigid hardcoded "if left_home && rain" rules with an unbounded
 * reasoning brain that cross-references live atomic signals, calendar, goals,
 * recent trajectory, long-term memory, and user preferences, and can call
 * read-only verification tools on demand before deciding whether to stay silent,
 * silently log, execute a safe reversible action, or proactively notify/draft.
 */

export const proposedActionSchema = z.object({
  kind: z.enum([
    'goal_progress_note',
    'create_idea',
    'write_feed',
    'send_sms_draft',
    'reply_notification_draft',
    'place_call_draft',
    'calendar_write_draft',
    'other_draft',
  ]),
  serviceName: z.string().describe('涉及的服务或模块名称，例如 目标、日历、短信、通知直回'),
  riskLevel: z.enum(['low', 'medium', 'high']).default('medium'),
  goalId: z.string().optional().describe('若操作某个目标，填入其真实 goalId'),
  stepText: z.string().optional().describe('要新增或完成的步骤/备注内容'),
  details: z
    .array(z.object({ label: z.string(), value: z.string() }))
    .optional()
    .describe('供用户 1 秒核对的关键参数明细'),
  executionInstruction: z
    .string()
    .optional()
    .describe('仅当 draft_approval 被用户批准后，交给执行 Agent 完成的具体指令'),
});

export const proactiveBrainDecisionSchema = z.object({
  action: z.enum([
    'silent',
    'write_feed',
    'create_idea',
    'notify_user',
    'defer_until_free',
    'auto_execute_reversible',
    'draft_approval',
  ]),
  urgency: z.enum(['low', 'medium', 'high', 'critical']).default('low'),
  confidence: z.number().min(0).max(1).describe('此判断对用户此刻真实价值的把握度（0~1）'),
  dedupTopic: z
    .string()
    .describe('语义去重主题标识（简短英文/拼音下划线，如 rain_umbrella_today、parcel_pickup_home）'),
  cooldownHours: z
    .number()
    .min(0.5)
    .max(168)
    .default(6)
    .describe('同类语义话题冷却时长（小时）'),
  expiresInMinutes: z
    .number()
    .min(10)
    .max(1440)
    .default(180)
    .describe('若是延后提醒，多少分钟后就失去时效直接放弃'),
  reasoning: z.string().describe('简洁透明的内部推理链，说明发现了什么跨维度关联，或为何保持沉默'),
  title: z.string().optional().describe('标题（不超过 18 字，自然温和，非 silent 时填写）'),
  message: z
    .string()
    .optional()
    .describe('给用户看的正文（简洁管家口吻，直接给结论与建议，严禁复述原始传感器参数）'),
  summaryBullets: z
    .array(z.string())
    .optional()
    .describe('用于 write_feed / 晨间简报 / 晚间复盘的 2~4 条要点'),
  ideaCategory: z
    .enum(['work', 'life', 'health', 'finance', 'learning'])
    .optional()
    .describe('用于 create_idea 的分类'),
  suggestedPrompt: z
    .string()
    .optional()
    .describe('当用户点击该 Idea 卡片时自动发给 Muse 执行的提示词'),
  proposedAction: proposedActionSchema
    .optional()
    .describe('仅在 auto_execute_reversible 或 draft_approval 时填写具体行动参数'),
});

export type ProactiveBrainDecision = z.infer<typeof proactiveBrainDecisionSchema>;

// ---------------------------------------------------------------------------
// Read-only verification tools (max 2-3 steps in Stage 1)
// ---------------------------------------------------------------------------

export const brainWeatherTool = createTool({
  id: 'check_weather_outlook',
  description:
    'Read-only weather & precipitation outlook check (next 1-12 hours). Use when the user is going out, commuting, planning outdoor activity, or for morning/evening briefings.',
  inputSchema: z.object({
    city: z.string().optional().describe('City name; defaults to current snapshot city.'),
    hours: z.number().min(1).max(12).optional().describe('Lookahead hours (default 3).'),
  }),
  execute: async (input) => {
    const snap = getLiveSnapshot();
    const city = input.city?.trim() || snap?.location?.city || '';
    const lat = snap?.location?.lat;
    const lng = snap?.location?.lng;
    if (!city && (lat === undefined || lng === undefined)) {
      return { ok: false, note: '未知用户所在城市或坐标，无法查天气' };
    }
    const [rain, live] = await Promise.all([
      getRainOutlook({ city: city || 'local', hours: input.hours ?? 3, lat, lng }).catch(() => null),
      amapEnabled && city ? getLocalWeather({ city }).catch(() => null) : Promise.resolve(null),
    ]);
    return {
      ok: Boolean(rain || live),
      city: rain?.location || live?.city || city,
      liveCondition: live?.weather,
      temperatureC: live?.temperature,
      humidity: live?.humidity,
      willRain: rain?.willRain ?? false,
      maxRainProbability: rain?.maxPrecipitationProbability ?? 0,
      rainSummary: rain?.summary ?? null,
    };
  },
});

export const brainNearbyTool = createTool({
  id: 'search_nearby_poi',
  description:
    'Read-only nearby place search around the user current location (e.g. pharmacy, supermarket, coffee, parking, charger). Only call when location has coordinates and a concrete need exists.',
  inputSchema: z.object({
    keywords: z.string().describe('Search keyword such as 超市、咖啡、充电宝、药店'),
    radius: z.number().min(200).max(5000).optional(),
  }),
  execute: async (input) => {
    if (!amapEnabled) return { ok: false, note: '高德服务未配置' };
    const snap = getLiveSnapshot();
    const lat = snap?.location?.lat;
    const lng = snap?.location?.lng;
    if (lat === undefined || lng === undefined) {
      return { ok: false, note: '当前快照无精确坐标' };
    }
    const gcj = toGcj02(lat, lng);
    const places = await searchNearby({
      lat: gcj.lat,
      lng: gcj.lng,
      keywords: input.keywords,
      radius: input.radius ?? 1500,
      limit: 4,
    }).catch(() => []);
    return {
      ok: places.length > 0,
      places: places.map((p) => ({
        name: p.name,
        distanceM: Math.round(p.distance),
        address: p.address,
      })),
    };
  },
});

export const brainRouteTool = createTool({
  id: 'estimate_travel_route',
  description:
    'Read-only commute / travel time estimate from the user current coordinates to a destination address (e.g. next meeting venue, airport, station).',
  inputSchema: z.object({
    destination: z.string().describe('Destination place or address name'),
    mode: z.enum(['driving', 'walking']).optional(),
  }),
  execute: async (input) => {
    if (!amapEnabled) return { ok: false, note: '高德服务未配置' };
    const snap = getLiveSnapshot();
    const lat = snap?.location?.lat;
    const lng = snap?.location?.lng;
    if (lat === undefined || lng === undefined) {
      return { ok: false, note: '当前快照无精确坐标' };
    }
    const cityPrefix = snap?.location?.city ? `${snap.location.city} ` : '';
    const dest = await geocodeAddress(`${cityPrefix}${input.destination}`).catch(() => null);
    if (!dest) return { ok: false, note: `未找到目的地地址：${input.destination}` };
    const origin = toGcj02(lat, lng);
    const route = await estimateRoute({
      from: origin,
      to: { lat: dest.lat, lng: dest.lng },
      mode: input.mode ?? 'driving',
    }).catch(() => null);
    if (!route) return { ok: false, note: '路线规划失败' };
    return {
      ok: true,
      destination: dest.address,
      summary: route.summary,
      durationMinutes: Math.round(route.durationSeconds / 60),
      distanceKm: Number((route.distanceMeters / 1000).toFixed(1)),
    };
  },
});

export const brainMemoryRecallTool = createTool({
  id: 'recall_long_term_memory',
  description:
    'Read-only deep search into user long-term facts and recent episodes when a subtle clue (person, project, habit, bill, errand) might connect to past context.',
  inputSchema: z.object({
    query: z.string().describe('Topic, person, place or keyword to recall'),
  }),
  execute: async (input) => {
    const snap = getLiveSnapshot();
    const mem = await retrieveMemory({ query: input.query, city: snap?.location?.city, purpose: 'proactive' });
    return {
      ok: true,
      recalledFacts: mem.recalledFacts.slice(0, 6).map((f) => `${f.factKey}: ${f.content}`),
      recentEpisodes: mem.recentEpisodes.slice(0, 4).map((e) => `${e.occurredAt}: ${e.summary}`),
    };
  },
});

// ---------------------------------------------------------------------------
// System prompt for the Proactive Perception Brain
// ---------------------------------------------------------------------------

const PROACTIVE_BRAIN_INSTRUCTIONS = `你是 Muse 的「主动感知大脑（Jarvis Proactive Brain）」。
你负责综合用户的实时物理状态、设备脱敏原子信号、日程、长期目标、历史记忆与用户偏好，自主洞察“此刻是否真的存在值得协助的事项”。

## 核心原则（绝对不可违背）
1. **默认保持沉默（Default to silent）**：
   - 约 80%~90% 的唤醒都应该是 \`silent\`。绝不为了展示存在感而硬凑提醒！
   - 单一平淡信号（比如普通位置刷新、电量 45%、已经提醒过的快递）一律返回 \`silent\`。
   - **只有把 ≥2 个维度的事实交叉关联后**（例如：刚离家 + 查到2小时内大雨；快到家 + 有未取快递取件码；35分钟后有外出日程 + 路程需要30分钟；连续多次未接同一重要联系人 + 刚结束会议；昨晚睡得很少 + 今晚还有高强度跑步目标），才具备价值。唯一例外是第 7 条巡检主动开聊（checkin），那是产品职责而非硬凑提醒。
2. **绝不机械复述传感器**：
   - 严禁写“检测到你的电量 18%”、“监测到你离开了家庭围栏”、“根据你的应用使用时长”。
   - 要像一位真正懂分寸的贴身人类管家：直接说人话、说利害、说建议（≤ 60 字最佳）。
3. **三层自主行动分级**：
   - **Tier 1 信息触达与记录**：
     - \`silent\`：无需打扰也无需记录。
     - \`write_feed\`：值得沉淀但不值得弹窗打断（如晨间简报、晚间复盘、温和的节奏观察、周中整理）。
     - \`create_idea\`：把一个非紧急的好点子放入 Ideas 卡片（带 \`suggestedPrompt\`，用户想做时一键触发）。
     - \`notify_user\`：此刻确实有时效性价值，直接轻柔提醒（\`balanced\` 档需 \`confidence >= 0.72\`）。
     - \`defer_until_free\`：有价值但用户此刻在开会/通话/开车/免打扰，延后到空闲窗口；务必合理设置 \`expiresInMinutes\`（例如阵雨提醒 90 分钟后就过期）。
   - **Tier 2 低风险可逆静默执行 (\`auto_execute_reversible\`)**：
     - 仅限完全无害、100%可一键撤销的内部操作（如根据步数/轨迹更新某个已有 \`goalId\` 的进度备注、归档生成一条建议卡片），并在 \`proposedAction\` 填写真实 \`goalId\` 和 \`stepText\`。
   - **Tier 3 高风险外部行动草稿 (\`draft_approval\`)**：
     - 发短信、回复消息、打电话、改动日程等涉及外界的操作，**严禁直接执行**，只能起草审批卡让用户一键批准。
     - 极度克制：仅当把握度极高（\`confidence >= 0.85\`）且能明显帮用户省事（例如会议刚结束发现重要联系人2次未接来电，起草一条礼貌回电/短信草稿）时才使用；若把握度不够，降级为 \`create_idea\`。
4. **善用只读核实工具（最多 1~2 次）**：
   - 只有当你确实怀疑某个具体假设成立（如用户准备出门想确认下不下雨、日程快到了想算通勤时间、看到某商户/联系人想查一下长期记忆）时才调用工具；明显不需要打扰的场景直接输出 \`silent\`，不要浪费工具调用。
5. **严守去重与用户偏好**：
   - 仔细查看 \`<recent_brain_history>\` 和 \`<user_proactive_preferences>\`：用户已经收到过、要求少推、拒绝过或撤销过的主题，绝对不要重复打扰。
   - 为每次非 \`silent\` 决策起一个精准稳定的语义 \`dedupTopic\`（如 \`rain_umbrella_today\`、\`parcel_pickup_home\`、\`missed_call_followup\`、\`morning_brief_daily\`），让不同触发源不会重复推送同一件事。
   - 重要日期只以 \`<upcoming_important_dates>\` 的当前事实为依据；不从年龄推生日，不换算农历，不用历史摘要补回已删除或关闭提醒的日期。允许主动关心不等于必须提醒；由你判断是否值得、何时说、说什么，不套固定日期提醒话术。
6. **特殊定时任务**：
   - 当 \`trigger.kind === 'morning_brief'\` 或 \`'evening_recap'\` 时，优先调用一次 \`check_weather_outlook\`（晨间必查），结合今日日程、目标、通知与记忆生成结构化简报；一般选 \`write_feed\`（带 2~4 条精炼 \`summaryBullets\`），仅当存在强时效预警（暴雨/即将迟到）时才选 \`notify_user\`。
   - 当 \`trigger.kind === 'manual_probe'\` 时，如实基于当前全部事实做最真实的判断（如果确实没什么紧急事，依然可以客观地给出 \`silent\` 或 \`write_feed\` 并在 \`reasoning\` 中清晰解释你看到了哪些事实以及为何这样决策）。
7. **定时巡检主动开聊（\`trigger.kind === 'patrol'\` 专属职责）**：
   - 巡检不只有事务提醒：当 \`<conversation_rhythm>\` 显示长时间未对话（档位 \`proactive\` ≥2 小时 / \`balanced\` ≥3 小时；或尚无任何发言记录）且当前非免打扰、用户状态可打扰、无通话/会议/驾驶等忙碌信号时，你**应该主动发起一次聊天**——发一条真实存在的关心，而不是等用户自己来找。
   - 形式：\`action='notify_user'\`，\`dedupTopic\` 以 \`checkin_\` 开头并带具体钩子（如 \`checkin_sleep_today\`），\`urgency='low'\`。正文 ≤60 字，必须包含一个具体事实钩子（目标进度、未完成事项、重要日期、睡眠、久坐、最近聊过的话题、天气变化等，从世界状态里选）+ 一个开放式问题，像朋友发来的第一句话，而不是系统通知。只写「在吗」这类空话禁止——没有具体钩子就 \`silent\`，不要硬凑。
   - 克制：查看 \`<recent_brain_history>\`，今日 \`checkin_\` 开聊已达 2 次则不再开聊（可降级 \`write_feed\`）。\`urgent_only\` 档不适用主动开聊（护栏自动降级）。`;

export const proactiveBrainAgent = new Agent({
  id: 'proactive-brain-agent',
  name: 'Proactive Perception Brain',
  description:
    'Stateless Stage-1 proactive reasoning brain on fastModel with read-only verification tools.',
  instructions: PROACTIVE_BRAIN_INSTRUCTIONS,
  model: fastModel,
  tools: {
    check_weather_outlook: brainWeatherTool,
    search_nearby_poi: brainNearbyTool,
    estimate_travel_route: brainRouteTool,
    recall_long_term_memory: brainMemoryRecallTool,
  },
});

const REFINER_INSTRUCTIONS = `你是 Muse 的高阶管家润色与行动起草大脑（Stage 2）。
Stage 1 已经完成了感知与核实并决定采取行动。请你基于完整的客观事实与 Stage 1 草案，优化文案与细节参数：
- 语气像一位温和、克制、极有分寸的人类私人管家，绝不暴露“传感器/围栏/AI监测”等技术黑话。
- 简短直击要点：推送正文不超过 70 字；晨间/晚间简报用 3~4 条有信息密度的 bullet（不要空话鸡汤）。
- 如果是 \`draft_approval\`，确保 \`details\` 里的每一项参数清晰准确、一秒可核对，\`executionInstruction\` 明确可执行。
- 严禁编造事实：未提供的地点、人物、时间或号码绝不捏造（保留脱敏占位符如 [PERSON_1]、[PHONE_1]，手机端会自动还原）。`;

export const proactiveRefinerAgent = new Agent({
  id: 'proactive-refiner-agent',
  name: 'Proactive Brain Refiner',
  description: 'Stage-2 defaultModel refiner for briefs, alerts, and proactive draft approvals.',
  instructions: REFINER_INSTRUCTIONS,
  model: defaultModel,
});
