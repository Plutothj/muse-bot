import type { Context } from 'hono';
import { Agent } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { createUIMessageStream, createUIMessageStreamResponse, type ModelMessage } from 'ai';

import { defaultModel, visionModel } from '../mastra/config.js';
import { getLiveSnapshot } from './liveContext.js';
import { buildLiveContextBlock } from '../mastra/prompts/systemPrompt.js';
import { beginChatTask, endChatTask, setChatTaskPhase } from './agentStatus.js';
import {
  appendMessageChunk,
  createMessage,
  finalizeMessage,
  touchThread,
} from '../storage/spaces.js';
import { readSandboxFileBytes, readUploadBytes } from '../routes/files.js';
import { workflowOverview } from './workflowRunner.js';
import { accountTokens, finishRun, registerRun, TIER_LIMITS } from './runRegistry.js';
import { guardFor, releaseGuard } from './loopGuard.js';
import { recordUsage, usageFromChunk } from './tokenBudget.js';
import { routeIntent } from './intentRouter.js';
import { recordTrace } from './skillCrystallizer.js';
import { retrieveMemory } from './memoryRetriever.js';
import { buildProfileAskHint, buildProfileSummary } from './userProfile.js';
import { deliverToUser } from '../ws/deviceHub.js';
import {
  buildThinkingProviderOptions,
  getCloudModelsState,
  type ThinkingLevel,
} from './modelConfig.js';
import { resolveProviderModel, selectChatModel } from './modelProviders.js';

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

      const parsed = new URL(image.url, requestUrl);
      const pathname = parsed.pathname;

      // Read local `/uploads/:fileId` directly from MinIO instead of HTTP self-fetch
      // (which breaks behind Nginx HTTPS redirects or Docker hairpin NAT).
      if (pathname.startsWith('/uploads/')) {
        const fileId = pathname.slice('/uploads/'.length).split('/')[0];
        const loaded = fileId ? await readUploadBytes(fileId) : null;
        if (!loaded) {
          console.warn('[chatStream] upload image missing in object store:', fileId);
          continue;
        }
        const mediaType = loaded.contentType.startsWith('image/')
          ? loaded.contentType
          : image.mediaType.startsWith('image/')
            ? image.mediaType
            : 'image/jpeg';
        if (loaded.bytes.byteLength === 0 || loaded.bytes.byteLength > MAX_IMAGE_BYTES) {
          console.warn('[chatStream] upload image size out of range:', loaded.bytes.byteLength);
          continue;
        }
        parts.push({
          type: 'image',
          image: `data:${mediaType};base64,${Buffer.from(loaded.bytes).toString('base64')}`,
          mediaType,
        });
        continue;
      }

      if (pathname.startsWith('/files/')) {
        const relative = pathname.slice('/files/'.length);
        const loaded = relative ? await readSandboxFileBytes(relative) : null;
        if (!loaded) {
          console.warn('[chatStream] sandbox image missing:', relative);
          continue;
        }
        const mediaType = loaded.contentType.startsWith('image/')
          ? loaded.contentType
          : image.mediaType.startsWith('image/')
            ? image.mediaType
            : 'image/jpeg';
        if (loaded.bytes.byteLength === 0 || loaded.bytes.byteLength > MAX_IMAGE_BYTES) {
          console.warn('[chatStream] sandbox image size out of range:', loaded.bytes.byteLength);
          continue;
        }
        parts.push({
          type: 'image',
          image: `data:${mediaType};base64,${Buffer.from(loaded.bytes).toString('base64')}`,
          mediaType,
        });
        continue;
      }

      if (parsed.origin !== origin && !/^https?:$/.test(parsed.protocol)) {
        console.warn('[chatStream] skipped unsupported image url:', image.url);
        continue;
      }
      const response = await fetch(parsed, {
        headers: parsed.origin === origin && authorization ? { Authorization: authorization } : undefined,
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        console.warn('[chatStream] image attachment fetch failed', response.status, parsed.pathname);
        continue;
      }
      const headerType = (response.headers.get('content-type') ?? '').split(';')[0].trim();
      const mediaType = headerType.startsWith('image/')
        ? headerType
        : image.mediaType.startsWith('image/')
          ? image.mediaType
          : 'image/jpeg';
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
  tool: '执行操作',
  request_user_approval: '等待你的审批',
  request_user_input: '等待你补充信息',
  ask_user_choice: '等待你选择',
  request_human_takeover: '请求人工接管',
  dispatch_parallel_plan: '并行推进任务',
  propose_user_workflow: '创建自动化流程',
  run_user_workflow: '试跑自动化流程',
  run_user_skill: '运行你的技能',
  // Mastra built-in memory tools (camelCase & snake_case).
  updateWorkingMemory: '更新个人画像',
  update_working_memory: '更新个人画像',
  workingMemory: '更新个人画像',
  working_memory: '更新个人画像',
  recallMemory: '检索长期记忆',
  recall_memory: '检索长期记忆',
  searchMemory: '检索长期记忆',
  memory_search: '检索长期记忆',
  recall: '检索长期记忆',
  saveMemory: '保存记忆',
  save_memory: '保存记忆',
  // Artifacts and spaces.
  publish_artifact: '生成交互卡片',
  publish_feed: '写入简报',
  publish_itinerary: '生成行程',
  upsert_goal: '更新目标进度',
  create_idea: '记录新想法',
  // Search and knowledge (Mastra Knowledge read/write/pin tools).
  web_search: '搜索网页',
  knowledge_search: '检索个人知识库',
  searchKnowledge: '检索个人知识库',
  knowledge_read: '读取知识文档',
  readKnowledge: '读取知识文档',
  knowledge_list: '浏览知识库目录',
  listKnowledge: '浏览知识库目录',
  knowledge_page: '编辑知识文档',
  upsertKnowledge: '编辑知识文档',
  knowledge_note: '记录知识笔记',
  knowledge_pin: '置顶关键知识',
  // Deterministic arithmetic.
  calculate: '计算数值',
  // Location / weather / itinerary.
  resolve_location: '解析位置',
  search_nearby_places: '搜索附近地点',
  estimate_route: '估算路线',
  local_weather: '查询本地天气',
  resolve_place: '解析地点',
  plan_leg: '规划路段',
  plan_trip: '规划行程',
  save_place: '保存地点',
  list_saved_places: '读取已保存地点',
  search_along_route: '沿路线搜索',
  // Sub-agents (full names & short lane aliases used in workflow steps).
  research: '深度调研',
  builder: '构建内容',
  finance: '财务分析',
  android: '操作手机',
  researchSubAgent: '深度调研',
  'agent-researchSubAgent': '深度调研',
  'research-sub-agent': '深度调研',
  builderSubAgent: '构建内容',
  'agent-builderSubAgent': '构建内容',
  'builder-sub-agent': '构建内容',
  financeSubAgent: '财务分析',
  'agent-financeSubAgent': '财务分析',
  'finance-sub-agent': '财务分析',
  androidSubAgent: '操作手机',
  'agent-androidSubAgent': '操作手机',
  'android-sub-agent': '操作手机',
  itineraryAgent: '规划行程',
  'agent-itineraryAgent': '规划行程',
  'itinerary-agent': '规划行程',
  // Sandbox MCP (supervisor read-only + sub-agent full suite).
  sandbox_sandbox_get_context: '读取沙盒环境',
  sandbox_sandbox_get_packages: '查看可用工具',
  sandbox_sandbox_load_skill: '加载技能',
  sandbox_sandbox_convert_to_markdown: '转换文档',
  sandbox_sandbox_execute_bash: '执行命令行',
  sandbox_sandbox_execute_code: '运行代码',
  sandbox_sandbox_file_operations: '读写沙盒文件',
  sandbox_sandbox_str_replace_editor: '编辑文件',
  sandbox_browser_get_text: '读取网页文本',
  sandbox_browser_get_markdown: '读取网页内容',
  sandbox_browser_get_info: '查看网页信息',
  sandbox_browser_navigate: '打开网页',
  sandbox_browser_click: '点击网页元素',
  sandbox_browser_type: '输入网页内容',
  sandbox_browser_scroll: '滚动网页',
  sandbox_browser_screenshot: '截取网页画面',
  sandbox_browser_gui_execute_action: '操作云端浏览器',
  sandbox_file_read: '读取文件',
  sandbox_file_write: '写入文件',
  sandbox_file_list: '列出文件',
  sandbox_shell_exec: '执行命令',
  sandbox_jupyter_execute: '运行数据分析',
  sandbox_markitdown_convert: '解析文档',
  // Device bridge.
  call_android_device: '调用手机能力',
  'device.get_device_status': '读取设备状态',
  'device.get_current_city': '获取当前城市',
  'device.get_precise_location': '获取精确位置',
  'device.get_location_snapshot': '获取当前位置',
  'device.get_motion_status': '读取运动状态',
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
  'device.read_clipboard': '读取剪贴板',
  'device.android_phone_use': '操作手机界面',
  'device.android_permission_status': '检查权限状态',
};

const LOWER_TOOL_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(TOOL_LABELS).map(([key, label]) => [key.toLowerCase(), label]),
);

export function toolLabel(name: string): string {
  const value = (name ?? '').trim();
  if (!value) return '执行操作';

  const mapped = TOOL_LABELS[value] ?? LOWER_TOOL_LABELS[value.toLowerCase()];
  if (mapped) return mapped;

  // Already contains Chinese — pass through untouched.
  if (/[\u4e00-\u9fff]/.test(value)) return value;

  // Semantic family fallback so raw English identifiers (camelCase, snake_case,
  // unknown MCP tools) never leak into the user's chat pills.
  const lower = value.toLowerCase();
  if (lower.includes('workingmemory') || lower.includes('working_memory')) return '更新个人画像';
  if (lower.includes('memory') || lower.includes('recall')) return '读写个人记忆';
  if (lower.includes('knowledge')) return '检索个人知识库';
  if (lower.includes('browser')) return '浏览器操作';
  if (lower.includes('calendar')) return '处理日程';
  if (lower.includes('weather')) return '查询天气';
  if (lower.includes('location') || lower.includes('place') || lower.includes('route') || lower.includes('trip')) {
    return '位置与行程';
  }
  if (lower.includes('contact') || lower.includes('sms') || lower.includes('call')) return '通信与联系人';
  if (lower.includes('alarm') || lower.includes('reminder') || lower.includes('timer')) return '提醒与闹钟';
  if (lower.includes('health') || lower.includes('motion')) return '读取健康与运动';
  if (lower.includes('search') || lower.includes('web') || lower.includes('fetch')) return '搜索网页';
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('code') || lower.includes('exec') || lower.includes('jupyter')) {
    return '运行沙盒任务';
  }
  if (lower.includes('file') || lower.includes('editor') || lower.includes('markdown')) return '处理文件';
  if (lower.startsWith('sandbox_')) return '沙盒操作';
  if (lower.startsWith('device.')) return '调用手机能力';
  if (lower.includes('agent')) return '协同子助理';
  return '执行操作';
}

type ResolvedToolMeta = { toolName: string; label: string };

/**
 * Unwraps `call_android_device({ tool: 'device.xxx' })` into the real device
 * capability name & Chinese label, caching by `toolCallId` so the terminal
 * `tool-result` / `tool-error` frame keeps the exact same specific label.
 */
function resolveToolMeta(
  rawToolName: string,
  payload: Record<string, unknown> | undefined,
  toolCallId: string,
  cache?: Map<string, ResolvedToolMeta>,
): ResolvedToolMeta {
  if (toolCallId && cache?.has(toolCallId)) {
    return cache.get(toolCallId)!;
  }
  const args = (payload?.args ?? payload?.input) as Record<string, unknown> | undefined;
  const subTool =
    rawToolName === 'call_android_device' && typeof args?.tool === 'string' && args.tool.trim()
      ? args.tool.trim()
      : null;
  const resolvedToolName = subTool ?? rawToolName;
  const meta: ResolvedToolMeta = {
    toolName: resolvedToolName,
    label: toolLabel(resolvedToolName),
  };
  if (toolCallId && cache) {
    cache.set(toolCallId, meta);
  }
  return meta;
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
export function translateChunk(
  chunk: MastraChunk,
  textId: string,
  toolMetaCache?: Map<string, ResolvedToolMeta>,
): Array<Record<string, unknown>> {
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

    case 'tool-execution-start':
    case 'tool-call': {
      const rawToolName = String(chunk.payload?.toolName ?? 'tool');
      const toolCallId = String(chunk.payload?.toolCallId ?? '');
      const effectiveCallId = toolCallId || `${rawToolName}-${textId}`;
      const meta = resolveToolMeta(rawToolName, chunk.payload, effectiveCallId, toolMetaCache);
      out.push({
        type: 'data-tool-progress',
        id: effectiveCallId,
        data: {
          toolCallId: effectiveCallId,
          toolName: meta.toolName,
          label: meta.label,
          status: 'running',
        },
      });
      break;
    }

    case 'tool-result': {
      const rawToolName = String(chunk.payload?.toolName ?? 'tool');
      const toolCallId = String(chunk.payload?.toolCallId ?? '');
      const effectiveCallId = toolCallId || `${rawToolName}-${textId}`;
      const meta = resolveToolMeta(rawToolName, chunk.payload, effectiveCallId, toolMetaCache);
      const result = (chunk.payload?.result ?? chunk.payload?.output) as
        | Record<string, unknown>
        | undefined;
      out.push({
        type: 'data-tool-progress',
        id: effectiveCallId,
        data: {
          toolCallId: effectiveCallId,
          toolName: meta.toolName,
          label: meta.label,
          status: 'done',
        },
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
      const rawToolName = String(chunk.payload?.toolName ?? 'tool');
      const toolCallId = String(chunk.payload?.toolCallId ?? '');
      const effectiveCallId = toolCallId || `${rawToolName}-${textId}`;
      const meta = resolveToolMeta(rawToolName, chunk.payload, effectiveCallId, toolMetaCache);
      const error = chunk.payload?.error;
      out.push({
        type: 'data-tool-progress',
        id: effectiveCallId,
        data: {
          toolCallId: effectiveCallId,
          toolName: meta.toolName,
          label: meta.label,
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
    if (chunk.type === 'data-reasoning' && typeof chunk.id === 'string') {
      const idx = this.parts.findIndex(
        (part) => part.type === 'data-reasoning' && part.id === chunk.id,
      );
      if (idx >= 0) {
        this.parts[idx] = chunk;
        return;
      }
    }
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

  /** Live text including buffered deltas before `text-end` is flushed. */
  currentText(): string {
    return `${this.text()}${this.textBuffer}`;
  }
}

/**
 * Tool-free, memory-free fallback synthesizer.
 *
 * Some OpenAI-compatible models finish with `finishReason: 'stop'` and zero
 * text right after a tool call (especially `updateWorkingMemory` or device
 * lookups), or stop after hitting a loop/step guard. Streaming a single
 * tool-free completion from the collected tool outcomes guarantees the user
 * never gets left staring at a silent tool pill.
 */
const replySynthesizerAgent = new Agent({
  id: 'muse-reply-synthesizer',
  name: 'Muse Reply Synthesizer',
  description: 'Produces a natural Chinese response when the main turn ends silently after tool calls.',
  instructions: `你是 Muse，用户的专属个人 AI 助理（温暖、干练、像靠谱的朋友，结论先行）。
刚才已经完成了本轮工具调用，请你直接基于用户的原始消息和下面给出的工具执行结果，用自然、简洁、有温度的中文回复用户：
1. 先直接给出结论或确认已办妥的事，不要编造工具结果里没有的事实；如果工具失败或权限缺失，如实说明原因与解决办法。
2. 像贴心管家一样往前多想半步：如果存在显而易见的下一步行动或需要确认的细节，在结尾顺带给出一句具体的下一步提议或 1 个轻量追问。
3. 严禁提及“主模型未回复”“工具返回 JSON”等系统内部措辞，就像正常自然对话一样直接回答。`,
  model: defaultModel,
});

type ToolOutcome = {
  toolName: string;
  label: string;
  ok: boolean;
  summary: string;
};

function summarizeToolPayload(raw: unknown): string {
  if (raw === undefined || raw === null) return '已完成';
  if (typeof raw === 'string') return raw.trim().slice(0, 500) || '已完成';
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.__uiSurface === 'string') {
      const payload = (obj.payload ?? {}) as Record<string, unknown>;
      const title = typeof payload.title === 'string' ? payload.title : '';
      return `已生成卡片(${obj.__uiSurface})${title ? `：${title}` : ''}`;
    }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      const dataObj =
        obj.data !== undefined && obj.data !== null && typeof obj.data === 'object'
          ? (obj.data as Record<string, unknown>)
          : null;
      const screen =
        (dataObj?.afterScreen as Record<string, unknown> | undefined) ??
        (Array.isArray(dataObj?.nodes) ? dataObj : undefined);
      if (screen && Array.isArray(screen.nodes)) {
        const pkg = typeof screen.packageName === 'string' ? screen.packageName : '';
        const texts = (screen.nodes as Array<Record<string, unknown>>)
          .map((n) => (typeof n?.text === 'string' ? n.text.trim() : ''))
          .filter(Boolean)
          .slice(0, 35)
          .join(' | ');
        return `${obj.message.trim()} | 前台=${pkg} | 屏幕可见文字: ${texts}`.slice(0, 1200);
      }
      const extra =
        obj.data !== undefined && obj.data !== null
          ? ` | ${JSON.stringify(obj.data).slice(0, 420)}`
          : '';
      return `${obj.message.trim()}${extra}`.slice(0, 600);
    }
    if (typeof obj.summary === 'string' && obj.summary.trim()) {
      return obj.summary.trim().slice(0, 600);
    }
    try {
      return JSON.stringify(raw).slice(0, 600);
    } catch {
      return '已完成';
    }
  }
  return String(raw).slice(0, 500);
}

function buildDeterministicPostToolFallback(outcomes: ToolOutcome[]): string {
  if (outcomes.length === 0) {
    return '收到啦，刚才处理时稍微卡顿了一下。你可以再告诉我具体想先处理哪件事，我马上接着帮你办。';
  }
  const onlyWorkingMemory = outcomes.every(
    (item) =>
      item.toolName === 'updateWorkingMemory' ||
      item.toolName === 'update_working_memory' ||
      item.label === '更新个人画像',
  );
  if (onlyWorkingMemory) {
    return '好呀，我已经帮你记下来了。接下来还有什么需要我帮你查一下或者提前安排的吗？';
  }
  const failed = outcomes.filter((item) => !item.ok);
  if (failed.length === outcomes.length) {
    const first = failed[0];
    return `刚才尝试「${first.label}」时没有成功（${first.summary}）。要我换个方式重试，还是先带你检查一下相关设置？`;
  }
  const lines = outcomes.slice(-3).map((item) => {
    const brief = item.summary.length > 120 ? `${item.summary.slice(0, 120)}…` : item.summary;
    return `- ${item.label}：${item.ok ? brief : `未成功（${brief}）`}`;
  });
  return `已经帮你查好了：\n${lines.join('\n')}\n\n需要我基于这个结果继续帮你安排下一步吗？`;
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
    modelOverride?: {
      mode?: 'auto' | 'manual';
      modelId?: string | null;
      thinkingLevel?: ThinkingLevel;
    };
  }>();

  const rawPrompt = body.message?.trim() || extractPrompt(body.messages);
  const imageAttachments = extractImageAttachments(body.messages);
  if (!rawPrompt && imageAttachments.length === 0) {
    return c.json({ error: 'message is required' }, 400);
  }
  const prompt = rawPrompt || '请查看我发送的图片并回复。';

  // Uploaded images ride as file parts. Start reading them immediately so the
  // storage read overlaps intent routing and memory recall.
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
  const modelsState = await getCloudModelsState().catch(() => null);
  const basePref = modelsState?.preference ?? {
    mode: 'auto' as const,
    modelId: null,
    thinkingLevel: 'medium' as ThinkingLevel,
  };
  const override = body.modelOverride;
  const effectiveMode =
    override?.mode === 'manual' && override.modelId
      ? 'manual'
      : override?.mode === 'auto'
        ? 'auto'
        : basePref.mode;
  const effectiveModelId =
    effectiveMode === 'manual'
      ? (override?.modelId?.trim() || basePref.modelId || null)
      : null;
  const effectiveThinkingLevel: ThinkingLevel =
    override?.thinkingLevel ?? basePref.thinkingLevel;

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
  const workflowsList = await workflowOverview().catch(() => []);
  const activeWorkflowsText =
    workflowsList.length === 0
      ? '暂无自动化工作流'
      : workflowsList
          .map(
            (wf) =>
              `- [${wf.enabled ? '已启用' : '未启用'}] ${wf.name} (id=${wf.id}, 触发=${wf.trigger.humanLabel}, 输出=${wf.outputSurface}${
                wf.lastRunStatus ? `, 上次=${wf.lastRunStatus}` : ''
              })`,
          )
          .join('\n');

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

        const toolMetaCache = new Map<string, ResolvedToolMeta>();
        const toolOutcomes: ToolOutcome[] = [];
        let emittedWaitingCard = false;
        let forceFinalProse = false;
        let guardBlockedOnce = false;
        let androidStallReason: string | null = null;
        let hasProseAfterLastTool = false;
        let hasStreamError = false;

        const emitTextDelta = (delta: string) => {
          if (!delta) return;
          const part = { type: 'text-delta', id: textId, delta };
          if (streamOpen) {
            try {
              writer.write(part as never);
            } catch (writeError) {
              streamOpen = false;
              console.warn('[chatStream] SSE client gone; finishing server-side', writeError);
            }
          }
          assembler.push(part);
          pendingText += delta;
          startFlushTimer();
        };

        const loadedImages = await imagePartsPromise;
        const modelInput = buildModelInput(prompt, loadedImages);
        const manualModelEntry = effectiveModelId
          ? modelsState?.models.find((m) => m.id === effectiveModelId)
          : undefined;
        const selectedModel = selectChatModel({
          manual: effectiveMode === 'manual', modelId: effectiveModelId, entry: manualModelEntry,
          hasImages: loadedImages.length > 0, autoModel: route.model, visionModel,
        });
        const selectedModelEntry = modelsState?.models.find((m) => m.id === selectedModel);
        const supportsThinking = selectedModelEntry?.supportsThinking ?? true;
        const providerOptions = buildThinkingProviderOptions(
          selectedModel,
          effectiveThinkingLevel,
          supportsThinking,
        );

        const result = await agent.stream(modelInput as never, {
          memory: { thread: threadId, resource: resourceId },
          requestContext,
          maxSteps: limits.maxSteps,
          model: await resolveProviderModel(selectedModel),
          ...(providerOptions ? { providerOptions } : {}),
          abortSignal: run.controller.signal,
          // Guarantee the final step — or any step after a loop-guard block —
          // cannot invoke another tool and must produce natural prose.
          prepareStep: ({ stepNumber }: { stepNumber: number }) =>
            forceFinalProse || stepNumber >= limits.maxSteps - 1
              ? { toolChoice: 'none' as const }
              : undefined,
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
            injected.push({
              role: 'system',
              content: buildLiveContextBlock({
                ...(contextPatch ?? {}),
                activeWorkflows: activeWorkflowsText,
              }),
            });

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
          // Step guard: stop retrying and force a prose wrap-up on the next
          // step instead of ending silently mid-loop.
          onIterationComplete: ({
            iteration,
            toolCalls,
          }: {
            iteration: number;
            toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
          }) => {
            if (androidStallReason) {
              const reason = androidStallReason;
              androidStallReason = null;
              if (!guardBlockedOnce) {
                guardBlockedOnce = true;
                forceFinalProse = true;
                return {
                  continue: true,
                  feedback: `${reason}\n请立即停止继续操作手机，直接用中文向用户汇报你目前已经看到的内容和结果。`,
                };
              }
              return { continue: false };
            }

            for (const call of toolCalls) {
              const verdict = loopGuard.beforeToolCall(call.name, call.args);
              if (verdict.blocked) {
                forceFinalProse = true;
                if (!guardBlockedOnce) {
                  guardBlockedOnce = true;
                  return {
                    continue: true,
                    feedback: `${verdict.reason}\n请不要再调用任何工具，立即根据你目前已经看到的内容直接用中文向用户汇报结论；如果任务未完成再简要说明卡点。`,
                  };
                }
                return { continue: false, feedback: verdict.reason };
              }
            }

            // `iteration` is 1-based (`steps.length`). When the penultimate step
            // just executed a tool, grant the final step with `toolChoice: 'none'`
            // so the model always writes a prose answer instead of getting cut off.
            if (iteration >= limits.maxSteps - 1 && toolCalls.length > 0) {
              forceFinalProse = true;
              return {
                continue: true,
                feedback:
                  '已达本次任务工具调用上限，禁止再调用任何工具。请立即基于现有结果向用户清晰汇报，并顺带给出下一步建议或需要确认的问题。',
              };
            }
            return undefined;
          },
        } as never);

        const reasoningId = `rsn-${Date.now()}`;
        let reasoningText = '';
        let reasoningStartedAt = 0;
        let reasoningFinalized = false;
        let lastReasoningEmitAt = 0;

        const emitReasoningSnapshot = (status: 'thinking' | 'done', persistSnapshot: boolean) => {
          if (!reasoningText.trim()) return;
          const durationMs =
            reasoningStartedAt > 0 ? Math.max(100, Date.now() - reasoningStartedAt) : undefined;
          const part: Record<string, unknown> = {
            type: 'data-reasoning',
            id: reasoningId,
            data: {
              reasoningId,
              text: reasoningText,
              status,
              ...(durationMs !== undefined ? { durationMs } : {}),
            },
          };
          if (streamOpen) {
            try {
              writer.write(part as never);
            } catch (writeError) {
              streamOpen = false;
              console.warn('[chatStream] SSE client gone; finishing server-side', writeError);
            }
          }
          assembler.push(part);
          if (persistSnapshot) {
            persistChunk(part);
          }
        };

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

          if (chunk.type === 'reasoning-start') {
            if (!reasoningStartedAt) reasoningStartedAt = Date.now();
            setChatTaskPhase('thinking', '深度思考中…');
            continue;
          }
          if (chunk.type === 'reasoning-delta') {
            if (!reasoningStartedAt) reasoningStartedAt = Date.now();
            const delta =
              (chunk.payload?.text as string | undefined) ??
              (chunk.payload?.delta as string | undefined) ??
              // Raw AI SDK chunks carry the token in `delta`; Mastra wraps it
              // in `payload.text`. Keep both so a provider upgrade does not
              // silently empty the thinking pill.
              (typeof chunk.delta === 'string' ? chunk.delta : undefined) ??
              chunk.textDelta;
            if (delta) {
              reasoningText += delta;
              reasoningFinalized = false;
              const now = Date.now();
              if (now - lastReasoningEmitAt >= 120) {
                lastReasoningEmitAt = now;
                emitReasoningSnapshot('thinking', false);
              }
            }
            continue;
          }
          if (chunk.type === 'reasoning-end') {
            if (reasoningText.trim() && !reasoningFinalized) {
              reasoningFinalized = true;
              emitReasoningSnapshot('done', true);
            }
            continue;
          }

          if (chunk.type === 'tool-call') {
            hasProseAfterLastTool = false;
          }

          if (chunk.type === 'tool-result') {
            hasProseAfterLastTool = false;
            const rawToolName = String(chunk.payload?.toolName ?? 'tool');
            const toolCallId = String(chunk.payload?.toolCallId ?? '');
            const meta = resolveToolMeta(rawToolName, chunk.payload, toolCallId, toolMetaCache);
            const rawResult = chunk.payload?.result ?? chunk.payload?.output;
            toolSequence.push(meta.toolName);
            const ok =
              typeof rawResult === 'object' && rawResult !== null && 'ok' in rawResult
                ? Boolean((rawResult as { ok?: unknown }).ok)
                : true;
            const rawData =
              typeof rawResult === 'object' && rawResult !== null && 'data' in rawResult
                ? ((rawResult as { data?: unknown }).data as Record<string, unknown> | undefined)
                : undefined;
            const innerData =
              rawData && typeof rawData.data === 'object' && rawData.data !== null
                ? (rawData.data as Record<string, unknown>)
                : rawData;
            const afterScreen = innerData?.afterScreen as Record<string, unknown> | undefined;
            const androidScreenHash =
              meta.toolName === 'device.android_phone_use' || meta.toolName === 'device.read_ui_tree'
                ? typeof afterScreen?.screenHash === 'string'
                  ? afterScreen.screenHash
                  : typeof innerData?.screenHash === 'string'
                    ? innerData.screenHash
                    : undefined
                : undefined;
            const guardOutcome = loopGuard.recordToolResult(rawToolName, ok, androidScreenHash);
            if (guardOutcome.abortAndroid) {
              androidStallReason = guardOutcome.reason ?? '安卓界面连续多步没有变化，已停止自动操作。';
            }
            toolOutcomes.push({
              toolName: meta.toolName,
              label: meta.label,
              ok,
              summary: summarizeToolPayload(rawResult),
            });
          }
          if (chunk.type === 'tool-error' || chunk.type === 'tool-output-denied') {
            hasProseAfterLastTool = false;
            const rawToolName = String(chunk.payload?.toolName ?? 'tool');
            const toolCallId = String(chunk.payload?.toolCallId ?? '');
            const meta = resolveToolMeta(rawToolName, chunk.payload, toolCallId, toolMetaCache);
            const err = chunk.payload?.error;
            loopGuard.recordToolResult(rawToolName, false);
            toolOutcomes.push({
              toolName: meta.toolName,
              label: meta.label,
              ok: false,
              summary: err instanceof Error ? err.message : String(err ?? '执行失败'),
            });
          }

          for (const part of translateChunk(chunk, textId, toolMetaCache)) {
            if (
              part.type === 'data-choice-card' ||
              part.type === 'data-input-card' ||
              part.type === 'data-takeover-card' ||
              part.type === 'data-approval-request' ||
              part.type === 'data-workflow-proposal'
            ) {
              emittedWaitingCard = true;
            }
            if (part.type === 'error') hasStreamError = true;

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
              if (reasoningText.trim() && !reasoningFinalized) {
                reasoningFinalized = true;
                emitReasoningSnapshot('done', true);
              }
              const deltaText = String(part.delta ?? '');
              if (deltaText.replace(/\[emotion:\d+\]/g, '').trim()) {
                hasProseAfterLastTool = true;
              }
              pendingText += deltaText;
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

        if (reasoningText.trim() && !reasoningFinalized) {
          reasoningFinalized = true;
          emitReasoningSnapshot('done', true);
        }

        // Guaranteed post-tool prose synthesis: if the agent ended with zero text
        // OR emitted pre-tool transition narration ("我再按返回...") and stopped
        // after a tool call / guard intercept without giving a final answer,
        // synthesize a natural Chinese reply from the collected tool outcomes.
        const currentProse = assembler.currentText().replace(/\[emotion:\d+\]/g, '').trim();
        const needsPostToolSynthesis =
          !currentProse || (toolOutcomes.length > 0 && !hasProseAfterLastTool);
        if (needsPostToolSynthesis && !emittedWaitingCard && !hasStreamError && !run.controller.signal.aborted) {
          console.warn(
            `[chatStream] missing final prose after ${toolOutcomes.length} tool call(s) (tier=${run.tier}, hadPreToolProse=${Boolean(currentProse)}); synthesizing reply`,
          );
          setChatTaskPhase('thinking', '整理回复中…');
          let recovered = false;
          let emittedSeparator = !currentProse;
          const emitSynthDelta = (delta: string) => {
            if (!delta) return;
            if (!emittedSeparator) {
              emittedSeparator = true;
              emitTextDelta('\n\n');
            }
            emitTextDelta(delta);
          };

          if (toolOutcomes.length > 0) {
            try {
              const outcomesBlock = toolOutcomes
                .map(
                  (item, index) =>
                    `${index + 1}. [${item.label}]（${item.ok ? '成功' : '失败'}）：${item.summary}`,
                )
                .join('\n');
              const synthPrompt = [
                `用户刚才说：${prompt}`,
                currentProse ? `\n你在操作过程中已经对用户说过的前半句：${currentProse}` : '',
                '',
                '本轮工具执行结果（含最新界面文本）：',
                outcomesBlock,
                profileAskHint ? `\n补充提醒：${profileAskHint}` : '',
                '',
                currentProse
                  ? '请紧接着你刚才说的话，直接向用户输出最终结论（不要重复前半句内容），基于工具执行结果和屏幕可见文字回答问题；如果操作中途停止但屏幕已有结果，直接把结果告诉用户。'
                  : '请直接向用户输出自然、完整的中文回复，并在合适时顺手给出 1 个具体的下一步建议或追问。',
              ].join('\n');

              const synthStream = await replySynthesizerAgent.stream(synthPrompt, {
                maxSteps: 1,
                model: defaultModel,
                abortSignal: run.controller.signal,
              } as never);

              for await (const synthChunk of synthStream.fullStream as AsyncIterable<MastraChunk>) {
                if (synthChunk.type === 'text-delta') {
                  const delta =
                    (synthChunk.payload?.text as string | undefined) ?? synthChunk.textDelta;
                  if (delta) {
                    emitSynthDelta(delta);
                    if (delta.trim()) recovered = true;
                  }
                }
              }
            } catch (synthError) {
              console.warn('[chatStream] post-tool synthesis failed; using fallback', synthError);
            }
          }

          if (!recovered && !run.controller.signal.aborted) {
            emitSynthDelta(buildDeterministicPostToolFallback(toolOutcomes));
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
