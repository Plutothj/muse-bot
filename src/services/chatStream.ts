import type { Context } from 'hono';
import { RequestContext } from '@mastra/core/request-context';
import { createUIMessageStream, createUIMessageStreamResponse, type ModelMessage } from 'ai';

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
import { recordTrace } from './skillCrystallizer.js';
import { retrieveMemory } from './memoryRetriever.js';
import { buildProfileAskHint, buildProfileSummary } from './userProfile.js';
import { deliverToUser } from '../ws/deviceHub.js';

/**
 * Pushes a notification-safe summary when a turn finishes.
 *
 * This is what makes "send a message, switch to another app, get a WeChat-style
 * heads-up when the reply lands" work: the SSE stream is gone in that scenario,
 * so the long-lived device socket is the only channel left. If the socket is
 * down too (Doze killed it), `deliverToUser` falls back to Expo push.
 *
 * The preview is markdown-stripped because notification bodies render it
 * literally — `**bold**` would show up as asterisks.
 */
async function notifyReplyReady(input: {
  threadId: string;
  messageId: string;
  text: string;
  failed: boolean;
}): Promise<void> {
  const title = input.failed ? 'Muse · 未能完成' : 'Muse';
  const preview = notificationPreview(input.text, 80) || (input.failed ? '回复中断' : '新回复已就绪');

  await deliverToUser(
    {
      type: 'chat_reply_ready',
      threadId: input.threadId,
      messageId: input.messageId,
      previewText: preview,
      title,
      finishedAt: new Date().toISOString(),
    },
    {
      title,
      body: preview,
      // The client routes push taps by `kind`; `threadId` is what reopens the
      // right conversation instead of the last visited screen.
      data: { kind: 'chat_reply', threadId: input.threadId, messageId: input.messageId },
      identifier: `muse-chat-${input.threadId}`,
    },
  );
}

function nextEventMinutes(startAt?: string): number | string {
  if (!startAt) return '—';
  const diff = new Date(startAt).getTime() - Date.now();
  if (Number.isNaN(diff)) return '—';
  return Math.max(0, Math.round(diff / 60000));
}

function formatPermissionsLine(snapshot: ReturnType<typeof getLiveSnapshot>): string {
  const p = snapshot?.permissions;
  if (!p) return '未上报（可调用 device.android_permission_status 查询）';
  const loc =
    p.location === 'always' ? '始终允许' : p.location === 'foreground' ? '仅使用时' : '未授权';
  const health =
    p.health === 'granted'
      ? '开'
      : p.health === 'partial'
        ? '部分'
        : p.health === 'unavailable'
          ? '不支持'
          : '关';
  return [
    `定位=${loc}`,
    `通知=${p.postNotifications ? '开' : '关'}`,
    `日历=${p.calendar ? '开' : '关'}`,
    `健康=${health}`,
    `通讯录=${p.contacts ? '开' : '关'}`,
    `通知使用权=${p.notificationListener ? '开' : '关'}`,
    `无障碍=${p.accessibility ? '开' : '关'}`,
    `电池白名单=${p.batteryExempt ? '开' : '关'}`,
  ].join(' · ');
}

export function promptContextFromSnapshot(snapshot: ReturnType<typeof getLiveSnapshot>) {
  if (!snapshot) return undefined;
  const steps = Math.max(snapshot.motion?.todaySteps ?? 0, snapshot.health?.stepsToday ?? 0);
  return {
    localTime: new Date().toLocaleString('zh-CN', { timeZone: snapshot.timezone ?? 'Asia/Shanghai' }),
    timezone: snapshot.timezone ?? 'Asia/Shanghai',
    placeTag: snapshot.location?.placeTag ?? 'unknown',
    placeName: snapshot.location?.placeName ?? '未知地点',
    city: snapshot.location?.city ?? '未知城市',
    isMoving: snapshot.location?.isMoving ?? false,
    currentActivity: snapshot.motion?.currentActivity ?? 'unknown',
    todaySteps: steps,
    sedentaryMinutes: snapshot.motion?.sedentaryMinutes ?? 0,
    lastNightSleepHours: snapshot.health?.lastNightSleepHours ?? '未知',
    restingHeartRate: snapshot.health?.restingHeartRate ?? '未知',
    hrvMs: snapshot.health?.hrvMs ?? '未知',
    batteryPct: Math.round((snapshot.device?.batteryLevel ?? 0) * 100),
    isCharging: snapshot.device?.isCharging ?? false,
    networkType: snapshot.device?.networkType ?? 'unknown',
    audioOutput: snapshot.device?.audioOutput ?? 'unknown',
    isInMeeting: snapshot.calendarHint?.isInMeetingNow ?? false,
    nextEventTitle: snapshot.calendarHint?.nextEventTitle ?? '无',
    nextEventInMin: nextEventMinutes(snapshot.calendarHint?.nextEventStartAt),
    devicePermissions: formatPermissionsLine(snapshot),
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

/**
 * Client-generated id of the newest user message.
 *
 * The app already has a local bubble with this id, so persisting the same id
 * on the server makes `/v1/messages` and the live chat merge by id instead of
 * producing a second copy under a server-generated id.
 */
function extractLastUserId(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: string; id?: unknown } | null;
    if (!message || message.role !== 'user') continue;
    const id = typeof message.id === 'string' ? message.id.trim() : '';
    if (id) return id;
  }
  return undefined;
}

type ImageAttachment = { url: string; mediaType: string };

/** File parts on the newest user message that represent images. */
function extractImageAttachments(messages: unknown): ImageAttachment[] {
  if (!Array.isArray(messages)) return [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: string; parts?: unknown } | null;
    if (!message || message.role !== 'user') continue;
    if (!Array.isArray(message.parts)) return [];
    const images: ImageAttachment[] = [];
    for (const raw of message.parts) {
      if (!raw || typeof raw !== 'object') continue;
      const part = raw as Record<string, unknown>;
      if (part.type !== 'file') continue;
      const url = typeof part.url === 'string' ? part.url.trim() : '';
      const mediaType = typeof part.mediaType === 'string' ? part.mediaType : '';
      if (!url || (mediaType && !mediaType.startsWith('image/'))) continue;
      images.push({ url, mediaType: mediaType || 'image/jpeg' });
      if (images.length >= 3) break;
    }
    return images;
  }
  return [];
}

const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_MODEL_IMAGES = 3;

/**
 * Turns uploaded image URLs into data URLs for the model provider.
 *
 * `/uploads` and `/files` are token-protected, so a third-party model provider
 * cannot fetch them directly. Reading the same-origin URL here keeps the file
 * behind app auth and lets us enforce a byte cap before it enters the prompt.
 * A failed attachment degrades to text instead of failing the turn.
 */
async function loadImageParts(
  images: ImageAttachment[],
  requestUrl: string,
  authorization: string | undefined,
): Promise<Array<{ type: 'image'; image: string; mediaType: string }>> {
  const origin = new URL(requestUrl).origin;
  const parts: Array<{ type: 'image'; image: string; mediaType: string }> = [];

  for (const image of images.slice(0, MAX_MODEL_IMAGES)) {
    try {
      if (image.url.startsWith('data:image/')) {
        parts.push({ type: 'image', image: image.url, mediaType: image.mediaType });
        continue;
      }
      const absolute = new URL(image.url, requestUrl);
      if (absolute.origin !== origin) {
        console.warn('[chatStream] skipped cross-origin image attachment');
        continue;
      }
      const response = await fetch(absolute, {
        headers: authorization ? { Authorization: authorization } : undefined,
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        console.warn('[chatStream] image attachment fetch failed', response.status);
        continue;
      }
      const mediaType = (response.headers.get('content-type') ?? image.mediaType).split(';')[0];
      if (!mediaType.startsWith('image/')) continue;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
        console.warn('[chatStream] image attachment skipped', bytes.byteLength);
        continue;
      }
      parts.push({
        type: 'image',
        image: `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
        mediaType,
      });
    } catch (error) {
      console.warn('[chatStream] image attachment load failed', error);
    }
  }
  return parts;
}

/** Builds the model input: plain text unless uploaded images are present. */
function buildModelInput(
  prompt: string,
  imageParts: Array<{ type: 'image'; image: string; mediaType: string }>,
): string | ModelMessage[] {
  if (imageParts.length === 0) return prompt;
  return [
    {
      role: 'user',
      content: [{ type: 'text', text: prompt }, ...imageParts],
    },
  ];
}

/** Human labels for the progress chip shown above the stream. */
const TOOL_LABELS: Record<string, string> = {
  // Conversation / orchestration.
  request_user_approval: '等待你的审批',
  request_user_input: '等待你补充信息',
  ask_user_choice: '等待你选择',
  request_human_takeover: '请求人工接管',
  dispatch_parallel_plan: '并行推进任务',
  propose_user_workflow: '创建自动化流程',
  run_user_skill: '运行你的技能',
  // Artifacts and spaces.
  publish_artifact: '生成 Artifact',
  publish_feed: '写入简报',
  publish_itinerary: '生成行程',
  upsert_goal: '更新目标进度',
  create_idea: '记录新想法',
  // Search and knowledge.
  web_search: '搜索网页',
  knowledge_search: '检索个人知识库',
  knowledge_read: '读取知识文档',
  // Deterministic arithmetic.
  calculate: '计算数值',
  // Location / weather / itinerary.
  resolve_location: '解析位置',
  search_nearby_places: '搜索附近地点',
  estimate_route: '估算路线',
  local_weather: '读取本地天气',
  resolve_place: '解析地点',
  plan_leg: '规划路段',
  plan_trip: '规划行程',
  save_place: '保存地点',
  list_saved_places: '读取已保存地点',
  search_along_route: '沿路线搜索',
  // Sandbox MCP.
  sandbox_sandbox_get_context: '读取沙盒环境',
  sandbox_sandbox_get_packages: '查看可用工具',
  sandbox_sandbox_load_skill: '加载技能',
  sandbox_sandbox_convert_to_markdown: '转换文档',
  sandbox_browser_get_text: '读取网页文本',
  sandbox_browser_get_markdown: '读取网页内容',
  sandbox_browser_get_info: '查看网页信息',
  // Device bridge.
  call_android_device: '调用手机能力',
  'device.get_device_status': '读取设备状态',
  'device.get_current_city': '获取当前城市',
  'device.get_precise_location': '获取精确位置',
  'device.location_diagnostics': '定位诊断',
  'device.read_health_summary': '读取健康摘要',
  'device.schedule_local_reminder': '设置本地提醒',
  'device.open_deep_link': '打开应用链接',
  'device.speak_briefing': '播报简报',
  'device.update_live_activity': '更新实时活动',
  'device.save_parking_pin': '保存停车位置',
  'device.create_shopping_checklist': '创建购物清单',
  'device.toggle_checklist_item': '勾选清单项',
  'device.calendar_list_events': '读取日程',
  'device.calendar_upsert_event': '更新日程',
  'device.calendar_delete_event': '删除日程',
  'device.set_alarm_or_timer': '设置闹钟',
  'device.search_contact': '搜索联系人',
  'device.send_sms': '发送短信',
  'device.place_call': '拨打电话',
  'device.reply_notification': '回复通知',
  'device.get_usage_summary': '读取使用时长',
  'device.read_call_log': '读取通话记录',
  'device.list_installed_apps': '读取应用列表',
  'device.read_recent_screenshot': '识别最近截图',
  'device.android_phone_use': '操作手机界面',
  'device.android_permission_status': '检查权限状态',
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? TOOL_LABELS[name.toLowerCase()] ?? name;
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
      // Zero-risk interaction cards. Kept separate from `approval` on purpose:
      // they must not look like an approval, or the confirm tap stops meaning
      // anything when it actually matters.
      else if (surface === 'choice') out.push({ type: 'data-choice-card', data: payload });
      else if (surface === 'input') out.push({ type: 'data-input-card', data: payload });
      else if (surface === 'takeover') out.push({ type: 'data-takeover-card', data: payload });
      else if (surface === 'undo_receipt') out.push({ type: 'data-undo-receipt', data: payload });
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

  /** Concatenated prose, used for the notification preview and memory extraction. */
  text(): string {
    return this.parts
      .filter((part) => part.type === 'text')
      .map((part) => String(part.text ?? ''))
      .join('');
  }
}

/**
 * Strips the markup that reads badly in a notification body.
 *
 * The model writes Markdown, and a lock-screen banner showing `**重点**` or a
 * table pipe wall is worse than a trimmed sentence. Links keep their label,
 * code fences and headings lose their markers.
 */
export function notificationPreview(text: string, limit = 120): string {
  const plain = text
    // Fenced code blocks become a short marker rather than 40 lines of code.
    .replace(/```[\s\S]*?```/g, '（代码块）')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/\|/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();

  const collapsed = plain.replace(/\s*\n\s*/g, ' ').trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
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

  // Uploaded images ride as file parts. Start reading them immediately so the
  // storage fetch overlaps intent routing and memory recall.
  const imageAttachments = extractImageAttachments(body.messages);
  const imagePartsPromise = loadImageParts(
    imageAttachments,
    c.req.url,
    c.req.header('Authorization'),
  );

  const threadId = body.threadId ?? 'main';
  const resourceId = body.resourceId ?? 'owner';
  const assistantMessageId = body.messageId ?? `msg-${crypto.randomUUID()}`;
  // One id source: reuse the client's user-message id instead of minting a
  // `${assistantMessageId}-user` that the local bubble knows nothing about.
  const userMessageId = extractLastUserId(body.messages) ?? `${assistantMessageId}-user`;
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

  /**
   * Recalled memory + profile nudge are computed here, not inside the agent's
   * `instructions` callback, for two reasons:
   *
   *  1. `context` is built before `agent.stream()` is called, so a callback that
   *     runs later cannot fill it in.
   *  2. Both depend on the current question, so they must be injected beside the
   *     user turn rather than into the cached system prefix.
   *
   * The agent still calls `retrieveMemory` itself for the *static* half — that
   * is the part that may legitimately live in the prefix.
   */
  const memoryRecall = await retrieveMemory({ query: prompt }).catch((error) => {
    console.warn('[chatStream] dynamic memory recall failed', error);
    return null;
  });
  const profileAskHint = await buildProfileSummary(prompt)
    .then((summary) => buildProfileAskHint(summary))
    .catch((error) => {
      console.warn('[chatStream] profile hint failed', error);
      return undefined;
    });

  // Persist both sides before streaming so a mid-stream reconnect always has a
  // row to resume from.
  await createMessage(
    {
      id: userMessageId,
      threadId,
      role: 'user',
      parts: [
        { type: 'text', text: prompt },
        // Keep the original file references in history; the data URL used for
        // the model is transient and would bloat the row.
        ...imageAttachments.map((image) => ({
          type: 'file',
          mediaType: image.mediaType,
          url: image.url,
        })),
      ],
      status: 'done',
    },
    // A retried/outbox send can carry an id the server already stored; keeping
    // the existing row is correct and must not fail the turn.
    { ignoreDuplicate: true },
  );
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
    // The stream helper uses this for the response message id. Without it the
    // AI SDK mints a second id for the SSE assistant message, so useChat writes
    // a local copy that /v1/messages cannot match by id.
    generateId: () => assistantMessageId,
    execute: async ({ writer }) => {
      const assembler = new MessageAssembler();
      // Explicitly open the assistant message with the id already stored in
      // chat_messages. `generateId` alone is not enough: this helper only
      // injects the id into an existing `start` chunk, and without one the
      // client mints its own id and every turn is merged twice.
      writer.write({ type: 'start', messageId: assistantMessageId });
      persistChunk({ type: 'start', messageId: assistantMessageId });
      /**
       * Flips false once a write throws, which happens when the client's HTTP
       * connection is gone (app backgrounded, screen locked, network changed).
       * Generation continues regardless — that is the whole point of decoupling
       * the run from the request.
       */
      let streamOpen = true;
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

        const modelInput = buildModelInput(prompt, await imagePartsPromise);
        const result = await agent.stream(modelInput as never, {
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
          // These system blocks ride immediately before the user turn: they
          // change per turn, so keeping them out of the system prompt is what
          // preserves the provider's cached prefix.
          //
          //  1. the volatile device snapshot (a battery tick must not bust cache)
          //  2. recollection + recent episodes for *this question*
          //  3. the "you may ask one profile question" nudge, if any
          //  4. the plan hint when the router judged the turn splittable
          context: (() => {
            const injected: Array<{ role: 'system'; content: string }> = [];
            if (contextPatch) {
              injected.push({ role: 'system', content: buildLiveContextBlock(contextPatch) });
            }

            // Memory recall is query-dependent (`recalledFacts`, `episodes`), so
            // it belongs here and never in the system prompt. Running it here
            // rather than in the agent's `instructions` callback also means the
            // answer is ready before the stream call is constructed.
            if (memoryRecall?.dynamicText) {
              injected.push({
                role: 'system',
                content: `<recalled_memory>\n${memoryRecall.dynamicText}\n</recalled_memory>`,
              });
            }

            if (profileAskHint) {
              injected.push({ role: 'system', content: `<profile_hint>${profileAskHint}</profile_hint>` });
            }

            // The router already judged this turn splittable; saying so here
            // (rather than guessing again in the prompt) is what turns the
            // decision into an actual parallel dispatch instead of a hint.
            if (route.suggestPlan) {
              injected.push({
                role: 'system',
                content:
                  '<plan_hint>本轮请求包含可并行分支，请用 dispatch_parallel_plan 拆成 2-6 条泳道；互不依赖的并行跑，有先后顺序的用 dependsOn 填前置任务序号（从 1 开始），不要串行挨个做。</plan_hint>',
              });
            }
            return injected.length > 0 ? injected : undefined;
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
            // A closed HTTP stream must not abort generation: the user may have
            // backgrounded the app, and the reply still has to reach the DB and
            // the WebSocket. Once the first write fails we stop trying, but keep
            // consuming the model output and persisting it.
            if (streamOpen) {
              try {
                writer.write(part as never);
              } catch (writeError) {
                streamOpen = false;
                console.warn('[chatStream] SSE client gone; finishing server-side', writeError);
              }
            }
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
        if (streamOpen) {
          try {
            writer.write({ type: 'error', errorText: message });
          } catch {
            streamOpen = false;
          }
        }
        assembler.push({ type: 'error', errorText: message });
      } finally {
        stopFlushTimer();
        flushPendingText();

        if (streamOpen) {
          try {
            writer.write({ type: 'text-end', id: textId });
          } catch {
            streamOpen = false;
          }
        }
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

        const finalText = assembler.parts
          .filter((part) => part.type === 'text')
          .map((part) => String(part.text ?? ''))
          .join('');

        // Tell the phone the reply is ready so it can raise a heads-up banner
        // when the app is in the background. Sent even when the HTTP stream was
        // already gone — that case is precisely why the notification exists.
        void notifyReplyReady({
          threadId,
          messageId: assistantMessageId,
          text: finalText,
          failed: Boolean(run.controller.signal.aborted),
        });

        // Memory extraction runs after the user already has the reply: it must
        // never add latency, and a failure here must stay invisible.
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
