import type { Context } from 'hono';
import { RequestContext } from '@mastra/core/request-context';
import { createUIMessageStream, createUIMessageStreamResponse } from 'ai';

import { getLiveSnapshot } from './liveContext.js';
import { buildLiveContextBlock } from '../mastra/prompts/systemPrompt.js';
import { beginChatTask, endChatTask, setChatTaskPhase } from './agentStatus.js';
import {
  appendMessageChunk,
  createMessage,
  finalizeMessage,
  touchThread,
} from '../storage/spaces.js';
import { accountTokens, finishRun, registerRun, TIER_LIMITS } from './runRegistry.js';
import { guardFor, releaseGuard } from './loopGuard.js';
import { recordUsage, usageFromChunk } from './tokenBudget.js';
import { routeIntent } from './intentRouter.js';
import { clearToolResults, describeClearResult } from './toolResultClearing.js';
import { spillToolResult } from './toolResultSpill.js';
import { recordTrace } from './skillCrystallizer.js';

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

/** Human labels for the progress chip shown above the stream. */
const TOOL_LABELS: Record<string, string> = {
  request_user_approval: '等待你的审批',
  publish_artifact: '生成 Artifact',
  upsert_goal: '更新目标进度',
  create_idea: '记录新想法',
  publish_feed: '写入简报',
  call_android_device: '调用手机能力',
  dispatch_parallel_plan: '并行推进任务',
  propose_user_workflow: '创建自动化流程',
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name;
}

type MastraChunk = {
  type: string;
  payload?: Record<string, unknown>;
  textDelta?: string;
  data?: unknown;
  id?: string;
  [key: string]: unknown;
};

/**
 * Converts one Mastra full-stream chunk into zero or more AI SDK UI chunks.
 *
 * A tool may return `{ __uiSurface, payload }` to request a rich card; that
 * envelope becomes a `data-*` part so `useChat()` can render it inline.
 */
export function translateChunk(chunk: MastraChunk, textId: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];

  switch (chunk.type) {
    case 'text-delta': {
      const delta = (chunk.payload?.text as string | undefined) ?? chunk.textDelta;
      if (delta) out.push({ type: 'text-delta', id: textId, delta });
      break;
    }
    case 'text-start':
    case 'text-end':
      break;

    case 'tool-call': {
      const toolName = String(chunk.payload?.toolName ?? 'tool');
      const toolCallId = String(chunk.payload?.toolCallId ?? '');
      out.push({
        type: 'data-tool-progress',
        data: { toolCallId, toolName, label: toolLabel(toolName), status: 'running' },
      });
      break;
    }

    case 'tool-result': {
      const toolName = String(chunk.payload?.toolName ?? 'tool');
      const toolCallId = String(chunk.payload?.toolCallId ?? '');
      const result = chunk.payload?.result as Record<string, unknown> | undefined;
      out.push({
        type: 'data-tool-progress',
        data: { toolCallId, toolName, label: toolLabel(toolName), status: 'done' },
      });

      const surface = result?.__uiSurface;
      const payload = (result?.payload ?? {}) as Record<string, unknown>;
      if (surface === 'approval') out.push({ type: 'data-approval-request', data: payload });
      else if (surface === 'artifact') out.push({ type: 'data-artifact-card', data: payload });
      else if (surface === 'a2ui') out.push({ type: 'data-a2ui', data: payload });
      else if (surface === 'workflow_proposal') out.push({ type: 'data-workflow-proposal', data: payload });
      else if (surface === 'parallel_plan') out.push({ type: 'data-parallel-plan', data: payload });
      break;
    }

    case 'tool-error':
    case 'tool-output-denied': {
      const toolName = String(chunk.payload?.toolName ?? 'tool');
      const toolCallId = String(chunk.payload?.toolCallId ?? '');
      const error = chunk.payload?.error;
      out.push({
        type: 'data-tool-progress',
        data: {
          toolCallId,
          toolName,
          label: toolLabel(toolName),
          status: 'error',
          error: error instanceof Error ? error.message : String(error ?? '执行失败'),
        },
      });
      break;
    }

    case 'error': {
      const error = chunk.payload?.error;
      out.push({
        type: 'error',
        errorText: error instanceof Error ? error.message : String(error ?? 'agent failed'),
      });
      break;
    }

    default:
      // Chunks written via writer.custom() already carry a `data-*` type.
      if (chunk.type.startsWith('data-')) {
        out.push({ type: chunk.type, data: chunk.data ?? chunk.payload, id: chunk.id });
      }
      break;
  }

  return out;
}

/** Rebuilds the persisted UIMessage parts from the forwarded chunks. */
class MessageAssembler {
  readonly parts: Array<Record<string, unknown>> = [];
  private textBuffer = '';

  push(chunk: Record<string, unknown>): void {
    if (chunk.type === 'text-delta') {
      this.textBuffer += String(chunk.delta ?? '');
      return;
    }
    if (chunk.type === 'text-end') {
      this.flushText();
      return;
    }
    if (chunk.type === 'text-start') return;
    this.parts.push(chunk);
  }

  flushText(): void {
    if (!this.textBuffer) return;
    this.parts.push({ type: 'text', text: this.textBuffer });
    this.textBuffer = '';
  }
}

export async function chatStreamHandler(c: Context) {
  const body = await c.req.json<{
    messages?: unknown;
    message?: string;
    threadId?: string;
    resourceId?: string;
    messageId?: string;
  }>();

  const prompt = body.message?.trim() || extractPrompt(body.messages);
  if (!prompt) return c.json({ error: 'message is required' }, 400);

  const threadId = body.threadId ?? 'main';
  const resourceId = body.resourceId ?? 'owner';
  const assistantMessageId = body.messageId ?? `msg-${crypto.randomUUID()}`;
  const textId = `txt-${Date.now()}`;

  // Classify before registering the run: the tier decides the step/timeout/token
  // budget, so a greeting must not inherit the heavy allowance and vice versa.
  const route = await routeIntent(prompt);

  // Budgeted, cancellable run: the phone's stop button and the token ceiling
  // both go through this AbortController.
  const run = registerRun({ threadId, tier: route.tier, label: prompt.slice(0, 60) });
  const loopGuard = guardFor(run.runId);
  const limits = TIER_LIMITS[run.tier];
  let abortReason: string | null = null;
  // Tool chain of this turn, mined nightly for skill crystallization.
  const toolSequence: string[] = [];

  const { mastra } = await import('../mastra/index.js');
  const agent = mastra.getAgent('museAgent');
  const contextPatch = promptContextFromSnapshot(getLiveSnapshot());

  // Persist both sides before streaming so a mid-stream reconnect always has a
  // row to resume from.
  await createMessage({
    id: `${assistantMessageId}-user`,
    threadId,
    role: 'user',
    parts: [{ type: 'text', text: prompt }],
    status: 'done',
  });
  await createMessage({
    id: assistantMessageId,
    threadId,
    role: 'assistant',
    parts: [],
    status: 'streaming',
  });
  await touchThread(threadId, 'running');
  // Model is reasoning until the first tool call lands; `thinking` and
  // `working` stay distinct so the header dot can tell them apart.
  beginChatTask();

  let seq = 0;
  let persistQueue: Promise<void> = Promise.resolve();

  const persistChunk = (chunk: Record<string, unknown>) => {
    seq += 1;
    const atSeq = seq;
    persistQueue = persistQueue
      .then(() => appendMessageChunk(assistantMessageId, atSeq, chunk))
      .catch((error) => console.warn('[chatStream] chunk persist failed', error));
  };

  // Text deltas arrive 30-50x per second. Writing one row each would mean
  // thousands of small writes on a long answer, so they are coalesced in memory
  // and flushed as a single chunk. Tool results, approval cards and the stream
  // end still persist immediately — those are the points a reconnect needs.
  const FLUSH_INTERVAL_MS = 500;
  let pendingText = '';
  let flushTimer: ReturnType<typeof setInterval> | null = null;

  const flushPendingText = () => {
    if (!pendingText) return;
    const buffered = pendingText;
    pendingText = '';
    persistChunk({ type: 'text-delta', id: textId, delta: buffered });
  };

  const startFlushTimer = () => {
    if (flushTimer) return;
    flushTimer = setInterval(flushPendingText, FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
  };

  const stopFlushTimer = () => {
    if (!flushTimer) return;
    clearInterval(flushTimer);
    flushTimer = null;
  };

  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      const assembler = new MessageAssembler();
      writer.write({ type: 'text-start', id: textId });
      persistChunk({ type: 'text-start', id: textId });

      try {
        const requestContext = new RequestContext();
        if (contextPatch) requestContext.set('museContext', contextPatch);
        requestContext.set('threadId', threadId);
        // Audit rows written by tools attach this so an undo can be traced back
        // to the turn that produced it.
        requestContext.set('runId', run.runId);
        // Gives the memory retriever the current question to score against.
        requestContext.set('memoryQuery', prompt);

        const result = await agent.stream(prompt, {
          memory: { thread: threadId, resource: resourceId },
          requestContext,
          maxSteps: limits.maxSteps,
          model: route.model,
          abortSignal: run.controller.signal,
          // The last step must produce prose, not another tool call. Writing
          // tasks (作文/文案) used to burn every step on sandbox calls and end
          // with an empty text bubble; forcing toolChoice none guarantees the
          // final turn is an answer.
          prepareStep: ({ stepNumber }: { stepNumber: number }) =>
            stepNumber >= limits.maxSteps - 1 ? { toolChoice: 'none' as const } : undefined,
          // The volatile device snapshot rides in as the message immediately
          // before the user turn. Putting it in the system prompt would
          // invalidate the cached prefix on every battery tick.
          //
          // Tool-result clearing runs over this same injected context: older
          // results collapse to a placeholder, oversized ones are truncated
          // and their full body is written to the sandbox.
          context: (() => {
            const injected: Array<{ role: 'system'; content: string }> = [];
            if (contextPatch) {
              injected.push({ role: 'system', content: buildLiveContextBlock(contextPatch) });
            }
            // The router already judged this turn splittable; saying so here
            // (rather than guessing again in the prompt) is what turns the
            // decision into an actual parallel dispatch instead of a hint.
            if (route.suggestPlan) {
              injected.push({
                role: 'system',
                content:
                  '<plan_hint>本轮请求包含可并行分支，请用 dispatch_parallel_plan 拆成 2-6 条互不依赖的泳道，不要串行挨个做。</plan_hint>',
              });
            }
            const cleared = clearToolResults(injected, {
              spill: (entry) => {
                void spillToolResult(entry).catch((error) =>
                  console.warn('[chatStream] tool result spill failed', error),
                );
              },
            });
            if (cleared.cleared > 0 || cleared.truncated > 0) {
              console.log(`[chatStream] ${describeClearResult(cleared)}`);
            }
            return injected.length > 0 ? cleared.messages : undefined;
          })(),
          // Step guard: stop retrying, and force a summary on the last step
          // instead of ending with a half-finished tool loop.
          onIterationComplete: ({ iteration, toolCalls }: { iteration: number; toolCalls: Array<{ name: string; args: Record<string, unknown> }> }) => {
            for (const call of toolCalls) {
              const verdict = loopGuard.beforeToolCall(call.name, call.args);
              if (verdict.blocked) {
                return { continue: false, feedback: verdict.reason };
              }
            }

            if (iteration >= limits.maxSteps - 1) {
              return {
                continue: false,
                feedback:
                  '已达本次任务最大工具步数，请立即基于现有结果向用户汇报进展，或明确指出需要人工协助的地方。',
              };
            }
            return undefined;
          },
        } as never);

        for await (const chunk of result.fullStream as AsyncIterable<MastraChunk>) {
          // Usage + tool outcome accounting happens on the raw stream so the
          // numbers match what the provider actually billed.
          if (chunk.type === 'step-finish') {
            const usage = usageFromChunk(chunk);
            // The daily ledger takes deltas only. Cumulative totals are
            // compared against the run budget, but recording them as spend
            // would bill the same tokens once per step.
            if (!usage.isCumulative) {
              void recordUsage(usage).catch((error) =>
                console.warn('[chatStream] usage record failed', error),
              );
            }
            const budget = accountTokens(
              run.runId,
              usage.inputTokens + usage.outputTokens,
              { cumulative: usage.isCumulative },
            );
            if (budget.exceeded) abortReason = 'TOKEN_BUDGET_EXCEEDED';
          }

          if (chunk.type === 'tool-result') {
            const toolName = String(chunk.payload?.toolName ?? 'tool');
            toolSequence.push(toolName);
            loopGuard.recordToolResult(toolName, true);
          }
          if (chunk.type === 'tool-error') {
            loopGuard.recordToolResult(String(chunk.payload?.toolName ?? 'tool'), false);
          }

          for (const part of translateChunk(chunk, textId)) {
            writer.write(part as never);
            assembler.push(part);

            if (part.type === 'text-delta') {
              pendingText += String(part.delta ?? '');
              startFlushTimer();
              continue;
            }

            // Tool activity switches the headline from 思考中 to the concrete
            // step, which is what a running background task should read as.
            const progress = part as {
              type?: string;
              data?: { status?: string; label?: string };
            };
            if (progress.type === 'data-tool-progress') {
              if (progress.data?.status === 'running') {
                setChatTaskPhase('working', progress.data.label ?? '正在处理…');
              } else if (progress.data?.status === 'done' || progress.data?.status === 'error') {
                // Back to reasoning: the model folds the result in.
                setChatTaskPhase('thinking', '思考中…');
              }
            }

            // Cards and tool events are resumable checkpoints: flush any text
            // first so a replay never shows a card before its preceding prose.
            if (part.type !== 'error') {
              flushPendingText();
              persistChunk(part);
            }
          }
        }
      } catch (error) {
        const reason = run.controller.signal.aborted
          ? String((run.controller.signal.reason as Error)?.message ?? abortReason ?? 'ABORTED')
          : '';
        const message = reason
          ? reason === 'TOKEN_BUDGET_EXCEEDED'
            ? '本次任务超出单次 Token 预算，已中止。可以把任务拆小一些再试。'
            : reason === 'RUN_TIMEOUT'
              ? '本次任务超时，已中止。'
              : reason === 'USER_ABORTED'
                ? '已按你的要求停止生成。'
                : `已中止：${reason}`
          : error instanceof Error
            ? error.message
            : 'agent failed';
        writer.write({ type: 'error', errorText: message });
        assembler.push({ type: 'error', errorText: message });
      } finally {
        stopFlushTimer();
        flushPendingText();

        writer.write({ type: 'text-end', id: textId });
        assembler.push({ type: 'text-end' });
        assembler.flushText();

        await persistQueue;
        await finalizeMessage({
          id: assistantMessageId,
          parts: assembler.parts,
          status: 'done',
          seq,
        });
        await touchThread(threadId, 'idle');

        // Memory extraction runs after the user already has the reply: it must
        // never add latency, and a failure here must stay invisible.
        const finalText = assembler.parts
          .filter((part) => part.type === 'text')
          .map((part) => String(part.text ?? ''))
          .join('');
        if (toolSequence.length >= 2) {
          void recordTrace({
            threadId,
            intentSummary: prompt,
            toolSequence,
          }).catch((error) => console.warn('[chatStream] trace record failed', error));
        }

        void import('./memoryExtractor.js')
          .then(({ extractMemory }) =>
            extractMemory({ userText: prompt, assistantText: finalText, threadId }),
          )
          .catch((error) => console.warn('[chatStream] memory extraction failed', error));

        finishRun(run.runId);
        releaseGuard(run.runId);

        // Recomputed from every live source: this turn may end while a workflow
        // or another thread is still running.
        endChatTask();
      }
    },
    onError: (error) => (error instanceof Error ? error.message : 'agent failed'),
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
    // Without this, browser fetch() cannot read the two ids below — they come
    // back as null and both resume and the stop button silently stop working
    // in the web preview.
    response.headers.set(
      'Access-Control-Expose-Headers',
      'X-Muse-Message-Id, X-Muse-Run-Id',
    );
    response.headers.append('Vary', 'Origin');
  }
  // The client needs the id to resume this exact message, and the run id to
  // abort it from the stop button.
  response.headers.set('X-Muse-Message-Id', assistantMessageId);
  response.headers.set('X-Muse-Run-Id', run.runId);

  return response;
}
