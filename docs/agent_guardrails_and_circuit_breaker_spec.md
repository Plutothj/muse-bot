# Agent 防死循环、防烧 Token 与全链路熔断治理规范（Circuit Breaker Spec）

> **文档定位**：本规范为 `muse-bot`（Mastra + AI SDK v7 + Hono + LibSQL）与 Android 客户端的稳定性与成本底线文档。所有熔断与限流规则**必须在代码/中间件层硬编码强制执行**，绝不依赖大模型 Prompt 自觉遵守。

---

## 1. 六道硬熔断防线总览

| 防线 | 拦截位置 | 硬阈值默认值 | 触发后行为 |
| :--- | :--- | :--- | :--- |
| **1. 步数与时长双封顶** | `chatStream.ts` / Sub-Agent | `fast`: 4 步 / 30s<br>`standard`: 10 步 / 90s<br>`heavy`/`android`: 15 步 / 180s | 倒数第 1 步强制 `toolChoice: 'none'` 逼模型收尾汇报，超时直接 `abort()` |
| **2. 原地踏步指纹检测** | 工具执行中间件 (`loopGuard.ts`) | 同参连调 `>= 2` 次<br>同工具连错 `>= 3` 次<br>Android `screenHash` 连同 `2` 步 | 拦截本次工具调用并注入系统纠偏提示，或直接终止交还用户 |
| **3. 单次与每日预算阀** | `tokenBudget.ts` + LibSQL | 单 Run：`50k`（重任务 `150k`）<br>每日总额：`¥15`（环境变量可配） | 单次超限立即中止流；每日超限自动挂起后台 Cron/主动推送并告警 |
| **4. 嵌套与并发防炸弹** | `dispatchParallelPlan` / `cronScheduler` | 子智能体最大深度 `= 1`<br>单计划并发 `<= 4`、全局 `<= 5`<br>Cron 最小间隔 `>= 15min` | 拒绝子智能体套娃派发；Workflow 连续失败 `3` 次自动 `enabled = 0` |
| **5. 端侧事件风暴限流** | `contextIngest.ts` | 同类围栏事件冷却 `15min`<br>主动推理速率 `<= 2 次/分钟` | 超出冷却或限流直接合并快照落库，不唤醒 LLM |
| **6. 全链路急停穿透** | `runRegistry.ts` + `/v1/runs/:id/abort` | 用户点击停止 / 暂停 / 急停 | 触发对应 `AbortController.abort()`，瞬间掐断 LLM、子智能体与沙盒命令 |

---

## 2. 核心数据结构与 LibSQL 账本表

在 `src/storage/schema.ts` 新增每日消耗账本与失败计数：

```sql
CREATE TABLE IF NOT EXISTS daily_token_usage (
  date_key TEXT PRIMARY KEY,          -- e.g., '2026-12-08'
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cached_tokens INTEGER DEFAULT 0,
  estimated_cost_cny REAL DEFAULT 0,
  background_paused INTEGER DEFAULT 0, -- 达到日上限后置 1，暂停后台 Cron 与主动推理
  updated_at TEXT NOT NULL
);
```

---

## 3. 核心中间件实现规范（供 Coding Agent 直接建文件）

### 3.1 运行态注册表与全链路急停（`src/services/runRegistry.ts`）
每次进入 `/v1/chat/stream`、启动 Sub-Agent 或执行 Workflow 时，必须分配唯一 `runId` 并注册 `AbortController`：

```ts
// src/services/runRegistry.ts
export interface ActiveRun {
  runId: string;
  threadId: string;
  controller: AbortController;
  startedAt: number;
  tokensUsed: number;
  maxTokens: number;
}

const activeRuns = new Map<string, ActiveRun>();

export function registerRun(runId: string, threadId: string, maxTokens: number, timeoutMs: number): ActiveRun {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('RUN_TIMEOUT')), timeoutMs);
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });

  const entry: ActiveRun = { runId, threadId, controller, startedAt: Date.now(), tokensUsed: 0, maxTokens };
  activeRuns.set(runId, entry);
  return entry;
}

export function abortRun(runId: string, reason = 'USER_ABORTED'): boolean {
  const run = activeRuns.get(runId);
  if (!run) return false;
  run.controller.abort(new Error(reason));
  activeRuns.delete(runId);
  return true;
}
```
- 在 `src/app.ts` 暴露 `POST /v1/runs/:runId/abort`（并在 WebSocket 监听 `{ type: 'abort_run', runId }`）。
- 客户端点击输入框「停止生成」、活动面板「暂停分支」或 Android 悬浮急停条时，必须同步调用该接口，防止后台空转烧 Token。

### 3.2 原地踏步指纹熔断器（`src/services/loopGuard.ts`）
包裹所有 Mastra 工具（沙盒、浏览器、设备控机、连接器），在每次 `execute` 前后执行检查：

```ts
// src/services/loopGuard.ts
import { createHash } from 'node:crypto';

export class RunLoopGuard {
  private lastCallSig = '';
  private repeatCount = 0;
  private toolErrorStreak = new Map<string, number>();
  private lastAndroidScreenHash = '';
  private sameScreenCount = 0;

  beforeToolCall(toolName: string, args: unknown): { blocked: boolean; reason?: string } {
    const sig = createHash('sha1').update(`${toolName}:${JSON.stringify(args ?? {})}`).digest('hex');
    if (sig === this.lastCallSig) {
      this.repeatCount += 1;
      if (this.repeatCount >= 1) {
        return {
          blocked: true,
          reason: `已拦截重复调用：工具 ${toolName} 刚使用完全相同参数执行过，禁止死循环重试，请更换思路或向用户说明卡点。`,
        };
      }
    } else {
      this.lastCallSig = sig;
      this.repeatCount = 0;
    }

    if ((this.toolErrorStreak.get(toolName) ?? 0) >= 3) {
      return {
        blocked: true,
        reason: `工具 ${toolName} 已连续失败 3 次，触发熔断，请立即停止尝试并告知用户。`,
      };
    }
    return { blocked: false };
  }

  recordToolResult(toolName: string, ok: boolean, androidScreenHash?: string): { abortAndroid?: boolean } {
    if (ok) {
      this.toolErrorStreak.set(toolName, 0);
    } else {
      this.toolErrorStreak.set(toolName, (this.toolErrorStreak.get(toolName) ?? 0) + 1);
    }

    if (androidScreenHash) {
      if (androidScreenHash === this.lastAndroidScreenHash) {
        this.sameScreenCount += 1;
        if (this.sameScreenCount >= 2) return { abortAndroid: true };
      } else {
        this.lastAndroidScreenHash = androidScreenHash;
        this.sameScreenCount = 0;
      }
    }
    return {};
  }
}
```

### 3.3 步数末尾优雅收尾（防“跑满步数白白报错”）
在 `agent.stream` / `prepareStep` 钩子中：
- 当 `stepNumber === maxSteps - 1` 时，强制注入 `toolChoice: 'none'` 与一句系统提示：*“已达本次任务最大工具步数，请立即基于现有结果向用户汇报进展或指出需要人工协助的地方。”*
- 这样即便触发上限，用户看到的依然是一条有价值的总结，而不是半截报错。

### 3.4 每日费用熔断与 Workflow 连续失败自停
1. **单步累统计费**：在每个 `step-finish` 回调中累加 `usage`，超过 `run.maxTokens` 立即 `abortRun(runId, 'TOKEN_BUDGET_EXCEEDED')`；同时异步更新 `daily_token_usage`。
2. **后台自动降级**：若 `estimated_cost_cny >= DAILY_BUDGET_CNY`（环境变量默认 `15`），将 `background_paused = 1`：`cronScheduler`、`proactiveEngine` 与凌晨记忆整理全部自动跳过，并向手机发一条通知：“今日 Token 预算已达上限，已自动暂停后台任务，手动对话仍可继续。”
3. **Workflow 三连错自动关停**：`workflowRunner.ts` 记录 `consecutive_failures`；若同一 Workflow 连续失败 3 次，自动置 `enabled = 0` 并推送原因，彻底杜绝半夜定时间隔报错空转。

---

## 4. 给 Coding Agent 的实施清单

1. **Step 1**：在 `src/storage/schema.ts` 增加 `daily_token_usage` 表；新建 `src/services/runRegistry.ts` 与 `src/services/loopGuard.ts`。
2. **Step 2**：在 `src/services/chatStream.ts` 中为每次请求绑定 `ActiveRun`（传入 `abortSignal` 与分层 `maxSteps`），并在 `src/app.ts` 暴露 `POST /v1/runs/:runId/abort`。
3. **Step 3**：在 `proactiveEngine.ts` 与 `cronScheduler.ts` 入口加入 `isBackgroundBudgetPaused()` 检查，并在 `workflowRunner.ts` 加入连续 3 次失败自动关闭开关。
4. **Step 4**：移动端在 `/settings` 新增「今日用量与预算上限」卡片，并确保聊天停止按钮与 Android 悬浮急停条均调用 `/v1/runs/:runId/abort`。
