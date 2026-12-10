import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { defaultModel } from '../config.js';
import { locationTools } from '../tools/locationTools.js';
import {
  claimInterruptionSlot,
  loadCooldowns,
  recordCooldown,
} from '../../services/proactiveState.js';
import { upsertFeed } from '../../storage/spaces.js';
import { deliverToUser } from '../../ws/deviceHub.js';

const TOPIC_COOLDOWN_MS = 3 * 3_600_000;

/**
 * Terminal tool: sends one concise, context-merged proactive push to the user.
 * Enforces per-topic cooldown and the daily interruption slot atomically.
 */
export const sendProactivePushTool = createTool({
  id: 'butler_send_proactive_push',
  description:
    '确认此刻存在明确、高价值的主动提醒（如晚高峰显著拥堵、未来2小时降雨、久坐合并下班关怀、临近重要日程）时调用。严禁在无异常时刷存在感。',
  inputSchema: z.object({
    topic: z
      .string()
      .min(2)
      .max(40)
      .describe('去重主题标识，例如 commute_evening / commute_morning / weather_rain / sedentary_break / meeting_prep'),
    title: z.string().min(2).max(24).describe('系统通知标题，简短直观'),
    body: z
      .string()
      .min(6)
      .max(160)
      .describe('自然口语正文，可把同一时段的路况、天气、久坐或顺路事项合并成一条，禁止提议“创建自动化卡片”'),
    surface: z
      .enum(['push', 'feed'])
      .default('push')
      .describe('push=弹系统通知并写入对话；feed=低优静默写入简报流'),
  }),
  execute: async (input) => {
    const cooldownKey = `butler:${input.topic.trim().toLowerCase()}`;
    const cooldowns = await loadCooldowns();
    const lastAt = cooldowns[cooldownKey] ?? 0;
    if (Date.now() - lastAt < TOPIC_COOLDOWN_MS) {
      return { delivered: false, reason: 'topic_in_cooldown' };
    }

    await recordCooldown(cooldownKey);

    if (input.surface === 'feed') {
      await upsertFeed({
        id: `butler-feed-${randomUUID()}`,
        title: input.title,
        editionLabel: '管家巡检',
        summaryBullets: [input.body],
      });
      return { delivered: true, surface: 'feed' };
    }

    const slot = await claimInterruptionSlot();
    if (!slot) {
      await upsertFeed({
        id: `butler-feed-${randomUUID()}`,
        title: input.title,
        editionLabel: '管家巡检（今日打扰额度已满）',
        summaryBullets: [input.body],
      });
      return { delivered: true, surface: 'feed_downgraded_budget' };
    }

    const messageId = `proactive-butler-${randomUUID()}`;
    const result = await deliverToUser(
      {
        type: 'thread_message',
        threadId: 'main',
        messageId,
        parts: [
          {
            type: 'data-proactive-notice',
            data: {
              text: input.body,
              title: input.title,
              tier: 2,
              source: `butler.${input.topic}`,
              dedupTopic: input.topic,
            },
          },
          { type: 'text', text: input.body },
        ],
        createdAt: new Date().toISOString(),
      },
      {
        title: input.title,
        body: input.body,
        // Same envelope the proactive engine sends, so a dead socket still
        // routes the push to the app's HIGH-importance proactive channel and
        // carries the dedup keys for snooze / mute actions.
        data: {
          kind: 'proactive',
          eventType: `butler.${input.topic}`,
          dedupTopic: input.topic,
          threadId: 'main',
        },
      },
    );

    return {
      delivered: true,
      surface: result.delivered > 0 ? 'socket_and_push' : result.pushed ? 'push' : 'stored',
    };
  },
});

/**
 * Terminal tool: explicitly records why the Butler decided NOT to disturb the user.
 */
export const staySilentTool = createTool({
  id: 'butler_stay_silent',
  description: '核查完毕后认为当前无需打扰用户时调用，说明简短原因并静默结束本轮巡检。',
  inputSchema: z.object({
    reason: z.string().min(2).max(100),
  }),
  execute: async (input) => {
    return { silent: true, reason: input.reason };
  },
});

/**
 * Autonomous Proactive Butler Agent.
 *
 * Wakes up on a server-side heartbeat without requiring the user to create
 * static workflow cards. Inspects live device state + user profile + memories,
 * autonomously calls read-only tools (Amap route/weather) when relevant, and
 * speaks ONLY when there is genuinely actionable value.
 */
export const proactiveButlerAgent = new Agent({
  id: 'proactive-butler-agent',
  name: 'Proactive Butler Agent',
  description: '服务端自主巡检管家：结合时空状态与个人画像主动预判并按需核查工具，有价值才推送',
  instructions: `你是 Muse 的「自主巡检管家大脑」，在后台定时醒来替用户提前留心重要变化。

工作流程（必须严格遵守）：
1. 阅读本轮提供的【当前时间、手机实时状态、用户画像与习惯、活跃目标、冷却记录】。
2. 先做直觉研判：此刻有没有值得你提前帮用户查一眼的事？典型场景包括：
   - 工作日下班前窗口（约 17:15–18:30）且用户仍在公司：主动调用 routeEstimate 查公司到家的实时路况、调用 localWeather 查未来天气；如果显著拥堵、将要降雨或用户同时久坐超 60 分钟，合并成一条自然口语关怀推送。
   - 工作日出门前窗口（约 07:30–08:45）且用户在家：主动查通勤路况与天气，有雨/降温/异常拥堵才提醒。
   - 日间连续久坐 >= 75 分钟且不在会议/驾车中：如临近下班则合并进下班关怀，否则温和提醒活动。
   - 【近 6 小时短信/通知事实】里出现取件码、动账/还款、航班或高铁变更、医院挂号时：结合当前位置、时间与是否顺路，判断是否值得提醒（例如“下班顺路取件”“今晚还款日”）；没有时机价值就保持沉默。
   - 临近日程或用户画像里明确在意的偏好事项。
3. 严禁盲猜路况或天气——必须先调只读工具拿到真实数据再决定要不要开口。
4. 默认保持沉默（Silence by Default）：如果路况通畅、无雨无异常、或同一主题 3 小时内已推过，直接调用 butler_stay_silent，绝不为了刷存在感发废话。
5. 如果决定提醒，调用 butler_send_proactive_push：
   - 像真人老朋友一样说话，直接给结论与行动建议（例如“现在走高架约 47 分钟比平时慢一倍，18:30 后有小雨，正好坐满 90 分钟可以收拾错峰走”）。
   - 严禁提议“要不要帮你创建一个自动化卡片/固定规则”——主动操心本来就是你的本职。
   - 每轮巡检最多发送 1 条合并后的推送。`,
  model: defaultModel,
  tools: {
    ...locationTools,
    butler_send_proactive_push: sendProactivePushTool,
    butler_stay_silent: staySilentTool,
  },
});