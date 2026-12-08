# `muse-bot` 数据层与 Drizzle ORM 完整设计规范（LibSQL / SQLite）

> **文档定位**：本规范为 `muse-bot` 后端数据层唯一事实来源，指导 Coding Agent 使用 **`drizzle-orm` + `drizzle-kit` + `@libsql/client`** 替代手写裸 SQL，统一管理全系统的 16 张核心业务表、类型推导、WAL 并发优化与迁移工作流。

---

## 1. 安装依赖与工程配置

```bash
pnpm add drizzle-orm
pnpm add -D drizzle-kit
```

在 `package.json` 的 `scripts` 中增加：
```json
{
  "db:generate": "drizzle-kit generate",
  "db:migrate": "tsx src/db/migrate.ts",
  "db:push": "drizzle-kit push",
  "db:studio": "drizzle-kit studio"
}
```

### `drizzle.config.ts`（项目根目录）
```ts
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'turso', // 兼容本地 file:./muse.db 与远程 Turso LibSQL
  dbCredentials: {
    url: process.env.DATABASE_URL ?? process.env.EVENTS_DB_URL ?? 'file:./muse.db',
    authToken: process.env.DATABASE_AUTH_TOKEN,
  },
});
```

---

## 2. 数据库连接单例与并发防锁（`src/db/index.ts`）

> **避坑关键**：后端同时有 SSE 对话落库、WebSocket 心跳、端侧事件上报与定时任务写入，本地 SQLite 文件必须开启 **WAL 模式 + `busy_timeout`**，防止出现 `SQLITE_BUSY` 锁死。

```ts
// src/db/index.ts
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from './schema.js';

const url = process.env.DATABASE_URL ?? process.env.EVENTS_DB_URL ?? 'file:./muse.db';

export const libsqlClient = createClient({
  url,
  authToken: process.env.DATABASE_AUTH_TOKEN,
});

// 仅在本地文件模式开启 WAL 并发优化与外键约束
if (url.startsWith('file:')) {
  await libsqlClient.execute('PRAGMA journal_mode = WAL;');
  await libsqlClient.execute('PRAGMA synchronous = NORMAL;');
  await libsqlClient.execute('PRAGMA busy_timeout = 5000;');
  await libsqlClient.execute('PRAGMA foreign_keys = ON;');
}

export const db = drizzle(libsqlClient, { schema });
```

---

## 3. 全量业务表 Schema（`src/db/schema.ts`）

统一采用 **`text(..., { mode: 'json' }).$type<...>()`** 实现 JSON 字段零手写 `JSON.parse`，并完整覆盖对话、空间、感知、记忆、Workflow、技能进化、审计回滚与预算熔断：

```ts
// src/db/schema.ts
import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

// ==================== A. 设备与实时感知 ====================

export const userDevices = sqliteTable('user_devices', {
  deviceId: text('device_id').primaryKey(),
  userId: text('user_id').notNull().default('owner'),
  platform: text('platform').notNull(), // 'android' | 'web'
  expoPushToken: text('expo_push_token'),
  isPrimary: integer('is_primary', { mode: 'boolean' }).notNull().default(true),
  lastSeenAt: text('last_seen_at').notNull(),
});

export const liveSnapshots = sqliteTable('live_snapshots', {
  userId: text('user_id').primaryKey(),
  snapshot: text('snapshot_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const contextEvents = sqliteTable('context_events', {
  eventId: text('event_id').primaryKey(), // 客户端 UUID 幂等去重
  kind: text('kind').notNull(),
  payload: text('payload_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  occurredAt: text('occurred_at').notNull(),
}, (t) => [index('idx_context_events_kind_time').on(t.kind, t.occurredAt)]);

// ==================== B. 对话、审批与 4 大抽屉空间 ====================

export const threads = sqliteTable('threads', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  isMain: integer('is_main', { mode: 'boolean' }).notNull().default(false),
  status: text('status').notNull().default('idle'), // 'idle' | 'running' | 'waiting_approval'
  updatedAt: text('updated_at').notNull(),
});

export const chatMessages = sqliteTable('chat_messages', {
  id: text('id').primaryKey(),
  threadId: text('thread_id').notNull().references(() => threads.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // 'user' | 'agent' | 'system'
  parts: text('parts_json', { mode: 'json' }).$type<unknown[]>().notNull(),
  seq: integer('seq').notNull().default(0), // 流式断线续传序号
  status: text('status').notNull().default('done'), // 'queued' | 'streaming' | 'done' | 'error'
  createdAt: text('created_at').notNull(),
}, (t) => [index('idx_messages_thread_created').on(t.threadId, t.createdAt)]);

export const approvals = sqliteTable('approvals', {
  id: text('id').primaryKey(),
  threadId: text('thread_id').notNull(),
  actionType: text('action_type').notNull(),
  payload: text('payload_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  scope: text('scope').notNull().default('once'), // 'once' | 'task' | 'always'
  status: text('status').notNull().default('pending'), // 'pending' | 'approved' | 'rejected'
  createdAt: text('created_at').notNull(),
  resolvedAt: text('resolved_at'),
});

export const ideas = sqliteTable('ideas', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  category: text('category').notNull(),
  isDaily: integer('is_daily', { mode: 'boolean' }).notNull().default(false),
  contextHint: text('context_hint'),
  promptToRun: text('prompt_to_run').notNull(),
  status: text('status').notNull().default('active'), // 'active' | 'dismissed' | 'executed'
  createdAt: text('created_at').notNull(),
});

export const goals = sqliteTable('goals', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  progress: integer('progress').notNull().default(0),
  status: text('status').notNull().default('active'), // 'active' | 'needs_input' | 'completed'
  scheduleLabel: text('schedule_label'),
  steps: text('steps_json', { mode: 'json' }).$type<Array<{ id: string; text: string; done: boolean }>>().notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const feedEditions = sqliteTable('feed_editions', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  editionLabel: text('edition_label').notNull(),
  bullets: text('bullets_json', { mode: 'json' }).$type<string[]>().notNull(),
  isRead: integer('is_read', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
});

export const artifacts = sqliteTable('artifacts', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  type: text('type').notNull(), // 'interactive_web' | 'spreadsheet' | 'document' | 'pdf'
  summary: text('summary').notNull(),
  htmlContent: text('html_content'),
  fileUrl: text('file_url'),
  goalId: text('goal_id'),
  version: integer('version').notNull().default(1),
  updatedAt: text('updated_at').notNull(),
});

// ==================== C. L1/L2 分层记忆 ====================

export const memoryEpisodes = sqliteTable('memory_episodes', {
  id: text('id').primaryKey(),
  summary: text('summary').notNull(),
  category: text('category').notNull(),
  sourceThreadId: text('source_thread_id'),
  importance: integer('importance').notNull().default(2), // 1~5
  occurredAt: text('occurred_at').notNull(),
  expiresAt: text('expires_at'),
});

export const memoryFacts = sqliteTable('memory_facts', {
  id: text('id').primaryKey(),
  category: text('category').notNull(),
  factKey: text('fact_key').notNull(),
  content: text('content').notNull(),
  confidence: real('confidence').notNull().default(0.8),
  visibility: text('visibility').notNull().default('private'), // 'private' | 'shareable'
  sourceRef: text('source_ref'),
  status: text('status').notNull().default('active'), // 'active' | 'superseded' | 'deleted'
  supersededBy: text('superseded_by'),
  updatedAt: text('updated_at').notNull(),
}, (t) => [index('idx_facts_status_cat').on(t.status, t.category)]);

// ==================== D. Workflow、自我进化与回滚熔断 ====================

export const userWorkflows = sqliteTable('user_workflows', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  definition: text('definition_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const workflowRuns = sqliteTable('workflow_runs', {
  id: text('id').primaryKey(),
  workflowId: text('workflow_id').notNull().references(() => userWorkflows.id, { onDelete: 'cascade' }),
  status: text('status').notNull(), // 'running' | 'success' | 'failed' | 'waiting_approval'
  logs: text('logs_json', { mode: 'json' }).$type<unknown[]>().notNull(),
  outputRef: text('output_ref'),
  startedAt: text('started_at').notNull(),
  finishedAt: text('finished_at'),
});

export const executionTraces = sqliteTable('execution_traces', {
  id: text('id').primaryKey(),
  threadId: text('thread_id').notNull(),
  intentSummary: text('intent_summary').notNull(),
  toolSequence: text('tool_sequence_json', { mode: 'json' }).$type<string[]>().notNull(),
  stepCount: integer('step_count').notNull(),
  hadUserCorrection: integer('had_user_correction', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
});

export const userSkills = sqliteTable('user_skills', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  slashCommand: text('slash_command').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull(),
  triggerHints: text('trigger_hints_json', { mode: 'json' }).$type<string[]>().notNull(),
  instructionsMd: text('instructions_md').notNull(),
  requiredTools: text('required_tools_json', { mode: 'json' }).$type<string[]>().notNull(),
  status: text('status').notNull().default('candidate'), // 'candidate' | 'active' | 'disabled'
  version: integer('version').notNull().default(1),
  usageCount: integer('usage_count').notNull().default(0),
  updatedAt: text('updated_at').notNull(),
});

export const actionAuditLog = sqliteTable('action_audit_log', {
  id: text('id').primaryKey(),
  runId: text('run_id').notNull(),
  actionType: text('action_type').notNull(),
  summary: text('summary').notNull(),
  isReversible: integer('is_reversible', { mode: 'boolean' }).notNull(),
  beforeSnapshot: text('before_snapshot_json', { mode: 'json' }).$type<Record<string, unknown> | null>(),
  afterSnapshot: text('after_snapshot_json', { mode: 'json' }).$type<Record<string, unknown> | null>(),
  rollbackStatus: text('rollback_status').notNull().default('none'), // 'none' | 'rolled_back' | 'expired'
  createdAt: text('created_at').notNull(),
  rolledBackAt: text('rolled_back_at'),
});

export const dailyTokenUsage = sqliteTable('daily_token_usage', {
  dateKey: text('date_key').primaryKey(),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cachedTokens: integer('cached_tokens').notNull().default(0),
  estimatedCostCny: real('estimated_cost_cny').notNull().default(0),
  backgroundPaused: integer('background_paused', { mode: 'boolean' }).notNull().default(false),
  updatedAt: text('updated_at').notNull(),
});
```

---

## 4. 关键工程约定（给 Coding Agent 执行）

1. **隔离业务库与 Mastra 内部表**：建议业务库使用 `DATABASE_URL=file:./muse.db`，与 Mastra 向量知识库 `knowledge.db` 分文件存放，避免 `drizzle-kit push` 误触 Mastra 自动建的内部表。
2. **迁移旧代码**：把当前 `src/storage/events.ts` 里的 `device_tokens` 与 `notification_events` 迁移至 Drizzle 的 `userDevices` 与 `contextEvents`，彻底移除所有手写 `CREATE TABLE` 裸 SQL。
3. **关键写操作使用事务（`db.transaction`）**：例如更新 `memoryFacts` 覆盖旧事实时、或执行 `rollbackEngine` 还原快照时，必须包裹在 `db.transaction(async (tx) => { ... })` 中保证原子性。
4. **未来迁 PostgreSQL 预留**：所有日期统一存 ISO-8601 字符串，布尔值统一用 `integer(..., { mode: 'boolean' })`，后续若切 `drizzle-orm/node-postgres` 仅需替换表构造器（`sqliteTable -> pgTable`），上层全部业务查询零改动。
