import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { withSubAgentContext } from '../../services/subAgentContext.js';

/**
 * Delegates trip planning to `itineraryAgent`.
 *
 * Deliberately a dedicated tool rather than a lane in `dispatch_parallel_plan`:
 * a trip is a *sequence* (leave home → arrive airport → drive to hotel), and
 * running those legs concurrently would be nonsense. The planner reason from one
 * leg to the next.
 *
 * The main conversation stays short: this returns the planner's summary, and the
 * detailed plan lives in the Feed.
 */
export const planTrip = createTool({
  id: 'plan_trip',
  description:
    'Plan a trip or commute end to end: resolves destinations, computes live travel time per leg, works out when the user must leave, and can set an alarm. Use for "明天去机场"、"下午跑三个地方"、"几点出发" type requests instead of estimating driving time yourself.',
  inputSchema: z.object({
    request: z
      .string()
      .describe(
        'The trip in the user\'s own words, including any deadline ("9 点前到 T3"), stops, and whether they want an alarm',
      ),
    /** Optional structured hints so the planner does not have to re-infer them. */
    destination: z.string().optional(),
    arriveBy: z.string().optional().describe('ISO timestamp or HH:mm the user must arrive'),
    setAlarm: z.boolean().default(true).describe('Whether to create a real alarm on the phone'),
  }),
  outputSchema: z.object({
    ok: z.boolean(),
    summary: z.string(),
    /** Populated when the plan produced a Feed edition. */
    feedId: z.string().optional(),
    note: z.string().optional(),
  }),
  execute: async (input) => {
    // Dynamic import of the registry would close a cycle back to muse-agent, so
    // the agent is resolved through a lazily-typed lookup instead.
    const registry = (await import('../index.js')) as unknown as {
      mastra: {
        getAgent: (id: string) => {
          generate: (input: string, options?: unknown) => Promise<{ text?: string }>;
        };
      };
    };
    const mastra = registry.mastra;

    // Tell the planner up front whether an alarm is even possible. Otherwise it
    // plans an alarm, the device call fails, and the reply still claims it was
    // set — which is worse than not offering one.
    const { connectedDeviceCount } = await import('../../ws/deviceHub.js');
    const devicesOnline = connectedDeviceCount() > 0;

    const prompt = [
      `用户的行程需求：${input.request}`,
      devicesOnline
        ? ''
        : '注意：当前没有手机连接，无法设置闹钟。请在回复中明确说明这一点，只给出出发时间建议。',
      input.destination ? `明确目的地：${input.destination}` : '',
      input.arriveBy ? `必须到达时间：${input.arriveBy}` : '',
      input.setAlarm
        ? '请在规划完成后，用 call_android_device 的 device.set_alarm_or_timer 设置对应的出发提醒闹钟。'
        : '用户没有要求闹钟，不要设置。',
      '',
      '请按你的规则：解析地点 → 逐段算车程 → 反推出发时间 → 落地（闹钟/简报）→ 用 2-3 句汇报。',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      const agent = (
        mastra as unknown as {
          getAgent: (id: string) => {
            generate: (input: string, options?: unknown) => Promise<{ text?: string }>;
          };
        }
      ).getAgent('itineraryAgent');

      // The planner's whole job is back-calculating departure times, so it
      // needs the actual clock and city; without them "9 点前到" can only be
      // answered from a guess. The step budget covers resolve → per-leg routes
      // → alarm → feed, which exceeds the default 5.
      const result = await agent.generate(withSubAgentContext(prompt), {
        maxSteps: 20,
      } as never);

      const summary = String(result.text ?? '').trim();
      if (!summary) {
        return { ok: false, summary: '', note: '规划没有返回结果，请向用户说明并询问必要信息' };
      }

      return { ok: true, summary };
    } catch (error) {
      return {
        ok: false,
        summary: '',
        note: `行程规划失败：${error instanceof Error ? error.message : '未知错误'}`,
      };
    }
  },
});

export const tripTools = {
  plan_trip: planTrip,
};
