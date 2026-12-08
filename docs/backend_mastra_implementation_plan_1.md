# `muse-bot` 后端补全与端云联调实现规范（Hono + Mastra + AI SDK v7）

> **文档定位**：本规范基于当前 `muse-bot` 仓库真实代码结构（`Hono` + `@mastra/core` + `ai@^7.1.1` + `@libsql/client` + `AIO Sandbox MCP`）编写，精确指定**需修改的现有文件、需新建的模块、LibSQL 表结构、WebSocket 双向协议与分阶段实施路径**，供 Coding Agent 直接执行。

## 1. 现状诊断与核心缺口总览

当前后端已跑通基础骨架（`/v1/chat/stream`、`/v1/context/events`、AIO 沙盒文件读写与 `personalKnowledge` RAG），但要与 Android 客户端实现完整“贾维斯”闭环，必须补齐以下 **6 个核心模块**：

| 模块 | 当前状态 | 目标改造方案 | 
| ----- | ----- | ----- | 
| **`src/services/chatStream.ts`** | 仅转发 `text-delta`，吞掉了所有工具与卡片事件 | 透传 `tool-call`/`tool-result` 与自定义 `data-*` Part（进度/审批/Artifact/A2UI），并落库支持 `seq` 断线续传 | 
| **`src/ws/deviceHub.ts`（新建）** | 仅支持 Expo Push（国内易丢且无法回传结果） | 新增 `/v1/ws` 双向 WebSocket Hub，实现 `DeviceToolCallRequest ↔ Result` Promise 异步桥接与主设备互斥锁 | 
| **`src/mastra/tools/`（扩展）** | 仅有 `weather-tool.ts` 与沙盒工具 | 注册 UI 交付工具（`request_user_approval` / `publish_artifact` / `upsert_goal` / `create_idea`）与端侧代理工具（`call_android_device`） | 
| **`src/services/proactiveEngine.ts`（新建）** | `contextIngest.ts` 仅存事件，无主动推理 | 实现 3 级防打扰门控（Silence Gate）+ `fastModel` 规则评估，通过 WS/Push 主动触达 | 
| **`src/storage/schema.ts`（新建）** | `liveContext` 仅存内存，重启即丢；无空间表 | 在 LibSQL 中持久化 `live_snapshots`、`threads`、`messages`、`approvals`、`ideas`、`goals`、`feed`、`artifacts` | 
| **`src/services/cronScheduler.ts`（新建）** | 无后台定时调度 | 引入 `croner` 跑 `08:00` 早安简报、`21:30` 晚安复盘及每晚记忆整理 | 

## 2. 安装增量依赖

```
pnpm add @hono/node-ws ws croner
pnpm add -D @types/ws

```

## 3. LibSQL 持久化表结构（`src/storage/schema.ts`）

在现有 `knowledge.db`（或独立 `EVENTS_DB_URL`）中初始化以下表，消除内存易失状态：

```
-- 1. 端侧实时快照持久化（防重启丢失）
CREATE TABLE IF NOT EXISTS live_snapshots (
  user_id TEXT PRIMARY KEY,
  snapshot_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 2. 主设备绑定（防止多台手机同时收到无障碍操控指令）
CREATE TABLE IF NOT EXISTS user_devices (
  device_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'owner',
  platform TEXT NOT NULL,
  expo_push_token TEXT,
  is_primary INTEGER DEFAULT 1,
  last_seen_at TEXT NOT NULL
);

-- 3. 抽屉空间：侧边对话 & 消息（支持 seq 断线续传）
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  is_main INTEGER DEFAULT 0,
  status TEXT DEFAULT 'idle',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL,
  parts_json TEXT NOT NULL,
  seq INTEGER DEFAULT 0,
  status TEXT DEFAULT 'done',         -- 'streaming' | 'done' | 'error'
  created_at TEXT NOT NULL
);

-- 4. HITL 审批记录（支持异步恢复）
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  action_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  scope TEXT DEFAULT 'once',
  status TEXT DEFAULT 'pending',      -- 'pending' | 'approved' | 'rejected'
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

-- 5. 抽屉 4 大空间表：Ideas / Goals / Feed / Artifacts
CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  is_daily INTEGER DEFAULT 0,
  context_hint TEXT,
  prompt_to_run TEXT NOT NULL,
  status TEXT DEFAULT 'active',       -- 'active' | 'dismissed' | 'executed'
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  progress INTEGER DEFAULT 0,
  status TEXT DEFAULT 'active',
  schedule_label TEXT,
  steps_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feed_editions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  edition_label TEXT NOT NULL,
  bullets_json TEXT NOT NULL,
  is_read INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  type TEXT NOT NULL,
  summary TEXT NOT NULL,
  html_content TEXT,
  file_url TEXT,
  goal_id TEXT,
  updated_at TEXT NOT NULL
);

```

## 4. 关键模块改造详述（精确到文件）

### 4.1 改造 `src/services/chatStream.ts`（透传工具流 + 断线续传）

1. **放行全量流事件**：在 `for await (const chunk of result.fullStream)` 中，除 `text-delta` 外，必须处理并透传：

   * `chunk.type === 'tool-call'` -> 写入 `writer.write({ type: 'data-tool-progress', data: { toolName, status: 'running' } })`

   * `chunk.type === 'tool-result'` -> 更新进度完成；若工具返回 `{ __uiSurface: 'approval' | 'artifact' | 'a2ui', payload }`，立刻写入对应 `data-approval-request` / `data-artifact-card` / `data-a2ui` Part，前端 `useChat()` 即可实时渲染富卡片。

2. **落库与断线续传**：

   * 流开始前在 `chat_messages` 插入一条 `status: 'streaming'` 记录，每收到 chunk 累加 `seq`（每 500ms 或流结束刷盘一次）。

   * 在 `src/app.ts` 新增 `GET /v1/messages/:id/resume?afterSeq=N`，返回缺失片段或完整终态。

### 4.2 新建 `src/ws/deviceHub.ts`（双向 WebSocket 与反向控机桥接）

1. **接入路由**：使用 `@hono/node-ws` 在 `src/app.ts` 注册 `GET /v1/ws`（校验 `BOT_API_TOKEN` + `deviceId` 查询参数）。

2. **核心方法 `invokeDeviceTool(call: DeviceToolCallRequest, timeoutMs = 25000)`**：

   * 查找当前 `is_primary === 1` 的在线 WebSocket 连接；

   * 生成唯一 `callId`，将 `{ resolve, reject, timer }` 存入 `pendingCalls: Map<string, PendingCall>`；

   * 通过 WS 下发 `DeviceToolCallRequest`，收到手机端回传 `{ type: 'tool_result', callId, ok, result }` 后立即 resolve 给 Mastra 工具继续推理。

3. **主动推送兜底**：`pushToClient(event)` 优先走在线 WebSocket（零延迟且不依赖 Google FCM），若不在线再降级调用 `notifyAll`（Expo Push）。

### 4.3 扩展 `src/mastra/config.ts` 与 `src/mastra/tools/`

1. **双模型分层路由（`src/mastra/config.ts`）**：

   * 保留 `defaultModel`（主力模型，负责主对话、A2UI、Artifact）；

   * 新增 `fastModel`（Flash/Mini 级低成本模型，专跑 `proactiveEngine` 防打扰门控、通知栏账单抽取、Android 无障碍常规 UI 树点击）。

2. **新建 `src/mastra/tools/uiTools.ts`**：

   * `requestUserApproval`：写入 `approvals` 表并通过 WS/流发出审批卡；**在 Promise 中挂起等待（或用 Mastra Workflow `suspend`）**，直到 `POST /v1/approvals/:id/resolve` 被手机端触发后返回 `{ approved: true/false, scope }`，确保模型绝不会在未获批前继续执行写操作。

   * `publishArtifact`、`upsertGoal`、`createIdea`、`publishFeed`：写入对应 LibSQL 表并推送 UI 事件。

3. **新建 `src/mastra/tools/deviceTools.ts`**：

   * 注册 `callAndroidDevice` 工具（覆盖 `device.calendar_list_events`、`device.calendar_upsert_event`、`device.set_alarm_or_timer`、`device.reply_notification`、`device.android_phone_use` 等），内部直接 `await invokeDeviceTool(...)`。

   * **安全铁律**：当 `tool === 'device.reply_notification'` 或 `'device.calendar_delete_event'` 时，工具内部强制先走 `requestUserApproval` 验证 `approvals` 表已获批，否则拒绝下发 WS 指令。

### 4.4 升级 `src/services/contextIngest.ts` + 新建 `src/services/proactiveEngine.ts`

1. **持久化快照**：`liveContext.ts` 改为读写 `live_snapshots` 表（带内存缓存）。

2. **主动门控决策（`evaluateProactiveEvent(event, snapshot)`）**：

   * **拦截层（Context Gate）**：若 `snapshot.calendarHint?.isInMeetingNow` 或 `snapshot.motion?.currentActivity === 'automotive'` 或 `snapshot.deviceUsage?.isOnPhoneCall`，非 `CRITICAL` 事件一律降级为 `Tier 1`（静默写入 `feed_editions` 或 `ideas`）。

   * **冷却层（Cooldown Gate）**：同 `event.type` 命中冷却期（如降雨提醒 6 小时内已发过）直接忽略。

   * **多信号交叉示例**：收到 `geofence.exit`（离家）时，自动调 `weather-tool`（接入免费免 Key 的 Open-Meteo API 查未来 2 小时降水概率 > 60%），触发 `Tier 2` 主动气泡 + 本地通知。

### 4.5 新建 `src/routes/spaces.ts` & `src/services/cronScheduler.ts`

1. **REST 接口补齐（挂载到 `src/app.ts` `/v1/*`）**：

   * `GET/POST/DELETE /v1/threads`（侧边对话列表与新建）

   * `GET /v1/messages?threadId=&before=&limit=30` & `GET /v1/messages/:id/resume`

   * `POST /v1/approvals/:id/resolve`（审批卡片点击批准/拒绝回调）

   * `GET/POST/PATCH /v1/ideas`、`GET/POST/PATCH /v1/goals`、`GET/PATCH /v1/feed`、`GET /v1/artifacts`

   * `GET/PUT /v1/memory`（读写用户的 `MEMORY.md` / `USER.md` / `SOUL.md` 摘要）

2. **定时任务（`cronScheduler.ts`）**：

   * `0 8 * * *`：结合今日日程 + 天气 + 待取快递生成早安 `Feed`；

   * `30 21 * * *`：汇总今日步数、开支与完成目标生成晚安复盘 `Feed`；

   * `0 3 * * *`：后台运行夜间记忆整理，将当日关键偏好沉淀进 Mastra Memory。

### 4.6 改造 `src/mastra/prompts/systemPrompt.ts` 与 `muse-agent.ts`（保 KV-Cache + 启用 Mastra OM）

1. **拆分静态前缀与动态上下文（修复 KV-Cache 击穿）**：
   - 将 `buildMuseSystemPrompt` 拆分为两个函数：
     - `buildStaticSystemPrompt(persona, coreMemory)`：只包含静态身份、安全规则、输出规范与稳定核心画像，放在 System Prompt，**跨轮次零变动**以吃满 KV-Cache；
     - `buildLiveContextBlock(snapshot)`：包含每分钟变化的 `localTime`、`batteryPct`、`todaySteps`、`placeName`，在 `chatStream.ts` 中作为动态上下文块追加在**最新一条用户消息之前**。
2. **开启 Mastra Observational Memory + 工具结果清理**：
   - 在 `muse-agent.ts` 的 `new Memory({ ... })` 中启用 Observational Memory（阈值 `30,000 tokens`）与 `MemoryInputFilter`；
   - 在消息装配前对超过 2 轮的历史 `tool-result` 执行 **Tool-Result Clearing**（保留调用记录，清理冗长正文，超过 `2,000 tokens` 的大返回落盘沙盒）。

---

## 5. 给 Coding Agent 的 4 步实施路线

1. **Step 1（数据底座 + 空间接口）**：创建 `src/storage/schema.ts`、`src/routes/spaces.ts` 并改造 `liveContext.ts` 持久化；确保抽屉 5 个空间与审批表在重启后数据不丢失。

2. **Step 2（流式透传 + UI/审批工具）**：改造 `chatStream.ts` 支持 `tool-call` 与 `data-*` Part 透传，注册 `uiTools.ts` 并打通 `POST /v1/approvals/:id/resolve` 挂起与恢复闭环。

3. **Step 3（WebSocket Hub + 端侧控机）**：接入 `@hono/node-ws` 实现 `src/ws/deviceHub.ts` 与 `deviceTools.ts`，用 Postman/WebSocket 客户端模拟端侧返回，验证 `callAndroidDevice` 端到端链路。

4. **Step 4（主动门控 + Cron + 真实天气）**：实现 `proactiveEngine.ts`（走 `fastModel`）与 `cronScheduler.ts`，将 `weather-tool.ts` 接入真实天气 API 跑通“离家降雨提醒”闭环。