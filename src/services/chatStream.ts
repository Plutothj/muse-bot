import type { Context } from 'hono';
import { RequestContext } from '@mastra/core/request-context';
import { createUIMessageStream, createUIMessageStreamResponse } from 'ai';

import { getLiveSnapshot } from './liveContext.js';

function nextEventMinutes(startAt?: string): number | string {
  if (!startAt) return '—';
  const diff = new Date(startAt).getTime() - Date.now();
  if (Number.isNaN(diff)) return '—';
  return Math.max(0, Math.round(diff / 60000));
}

export function promptContextFromSnapshot(snapshot: ReturnType<typeof getLiveSnapshot>) {
  if (!snapshot) return undefined;
  return {
    localTime: new Date().toLocaleString('zh-CN', { timeZone: snapshot.timezone ?? 'Asia/Shanghai' }),
    timezone: snapshot.timezone ?? 'Asia/Shanghai',
    placeTag: snapshot.location?.placeTag ?? 'unknown',
    placeName: snapshot.location?.placeName ?? '未知地点',
    city: snapshot.location?.city ?? '未知城市',
    isMoving: snapshot.location?.isMoving ?? false,
    currentActivity: snapshot.motion?.currentActivity ?? 'unknown',
    todaySteps: snapshot.motion?.todaySteps ?? 0,
    sedentaryMinutes: snapshot.motion?.sedentaryMinutes ?? 0,
    lastNightSleepHours: snapshot.health?.lastNightSleepHours ?? '未知',
    batteryPct: Math.round((snapshot.device?.batteryLevel ?? 0) * 100),
    isCharging: snapshot.device?.isCharging ?? false,
    networkType: snapshot.device?.networkType ?? 'unknown',
    audioOutput: snapshot.device?.audioOutput ?? 'unknown',
    isInMeeting: snapshot.calendarHint?.isInMeetingNow ?? false,
    nextEventTitle: snapshot.calendarHint?.nextEventTitle ?? '无',
    nextEventInMin: nextEventMinutes(snapshot.calendarHint?.nextEventStartAt),
  };
}

/** Extracts the newest user text from an AI SDK UIMessage payload. */
function extractPrompt(messages: unknown): string {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const last = messages[messages.length - 1] as { role?: string; parts?: Array<{ type?: string; text?: string }> };
  if (last?.role !== 'user') return '';
  return (last.parts ?? [])
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('\n')
    .trim();
}

export async function chatStreamHandler(c: Context) {
  const body = await c.req.json<{
    messages?: unknown;
    message?: string;
    threadId?: string;
    resourceId?: string;
  }>();

  const prompt = body.message?.trim() || extractPrompt(body.messages);
  if (!prompt) return c.json({ error: 'message is required' }, 400);

  const { mastra } = await import('../mastra/index.js');
  const agent = mastra.getAgent('museAgent');
  const contextPatch = promptContextFromSnapshot(getLiveSnapshot());

  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      const textId = `txt-${Date.now()}`;
      writer.write({ type: 'text-start', id: textId });

      try {
        const requestContext = new RequestContext();
        if (contextPatch) requestContext.set('museContext', contextPatch);

        const result = await agent.stream(prompt, {
          memory: {
            thread: body.threadId ?? 'main',
            resource: body.resourceId ?? 'owner',
          },
          requestContext,
        } as never);

        for await (const chunk of result.fullStream as AsyncIterable<{
          type: string;
          payload?: { text?: string };
          textDelta?: string;
        }>) {
          if (chunk.type === 'text-delta') {
            const delta = chunk.payload?.text ?? chunk.textDelta;
            if (delta) writer.write({ type: 'text-delta', id: textId, delta });
          }
        }
      } catch (error) {
        writer.write({
          type: 'error',
          errorText: error instanceof Error ? error.message : 'agent failed',
        });
      } finally {
        writer.write({ type: 'text-end', id: textId });
      }
    },
  });

  const response = createUIMessageStreamResponse({ stream });

  // Bypass-safe CORS: createUIMessageStreamResponse builds a fresh Response,
  // so copy the origin header back on instead of relying on Hono's context.
  const origin = c.req.header('Origin');
  const allowed = (process.env.CORS_ORIGINS ?? 'http://localhost:8081,http://localhost:19006,http://localhost:8082')
    .split(',')
    .map((entry) => entry.trim());
  if (origin && allowed.includes(origin)) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Access-Control-Allow-Credentials', 'true');
    response.headers.append('Vary', 'Origin');
  }

  return response;
}
