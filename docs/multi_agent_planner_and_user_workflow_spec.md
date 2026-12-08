# 多智能体并行、动态任务规划与用户自创 Workflow 端云实现规范

> **文档定位**：本规范定义 `muse-bot`（Mastra 后端）与 Expo React Native（Android 客户端）在 **多智能体并行调度、可视化任务规划、以及用户通过对话“一句话创建/管理个人自动化 Workflow”** 的完整前后端设计与 UI 交互。

---

## 1. 多智能体并行与任务规划架构（Mastra Backend）

### 1.1 主从协作拓扑（Supervisor + 4 大专业子智能体）
主 `museAgent` 作为总控（Supervisor）只负责理解意图、拆解任务与向用户汇报；重活通过新工具 `dispatchParallelPlan` 并行派发给隔离的子智能体：

| 智能体 ID | 职责边界 | 模型档位 | 可用工具域 |
| :--- | :--- | :--- | :--- |
| **`museAgent` (主控)** | 意图拆解、上下文整合、汇总交付 | `defaultModel` | 记忆、审批、计划派发、UI 卡片 |
| **`researchSubAgent`** | 网页检索、比价、行程/资料汇总 | `defaultModel` | AIO Sandbox 浏览器、知识库 RAG |
| **`builderSubAgent`** | 写脚本、生成 HTML Artifact / Excel | `defaultModel` | Sandbox Bash / 文件读写、`publishArtifact` |
| **`financeSubAgent`** | 账单邮件审计、订阅梳理、开支分类 | `fastModel` | 邮箱连接器、账单数据库 |
| **`androidSubAgent`** | 手机日历、通知回复、无障碍跨 App 操作 | `fastModel` / `vision` | `callAndroidDevice`（受单机互斥锁保护） |

> **关键工程约束（防手机抢屏打架）**：多个云端分支可以 100% 并行执行；但若有两个分支都需要操作 Android 前台无障碍界面，必须经过后端单机 **`DeviceScreenMutex` 串行队列** 排队，禁止同时抢占手机屏幕。

### 1.2 并行计划状态模型（`ParallelPlanState`）
```ts
// 前后端共享（src/types/plan.ts）
export type PlanStepStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface PlanTaskNode {
  taskId: string;
  title: string;                      // e.g., "比价东京直飞航班"
  assignedAgent: 'research' | 'builder' | 'finance' | 'android';
  status: PlanStepStatus;
  dependsOn?: string[];               // 前置依赖 taskId
  progressText?: string;              // 实时一句话进度，如 "正在对比 ANA 与东航..."
  durationMs?: number;
  artifactId?: string;                // 若该分支产出了 Artifact
}

export interface ParallelPlanState {
  planId: string;
  threadId: string;
  goalSummary: string;                // e.g., "规划东京 5 日游并同步预算表"
  tasks: PlanTaskNode[];
  updatedAt: string;
}
```

### 1.3 Mastra 并行执行与流式推送
- 在 `dispatchParallelPlan` 工具中，按拓扑依赖分层：无依赖的节点用 `Promise.allSettled` + 各自独立的 `AbortController` 并发启动。
- 任一节点状态变化时，立即通过 `chatStream`（`data-parallel-plan` Part）及 `/v1/ws` 实时推送最新 `ParallelPlanState` 给手机端，支持单分支失败自动重试或局部终止。

---

## 2. 多智能体并行与规划的前端展示（拒绝瀑布流）

为了保持对话页清爽，多任务并行**绝不平铺 N 张大卡片**，采用**“单条紧凑并行胶囊 + 可展开泳道 + 顶部状态联动”**三层展示：

1. **聊天流内：`ParallelPlanCard`（作为消息流中的 1 个紧凑节点）**
   - **默认折叠态（高 `44px` 圆角胶囊）**：
     - 左侧呼吸渐变点 + 文案 `⚡ 并行推进 3 项任务 · 已完成 1/3` + 右侧环形总进度 + 展开箭头 `ChevronDown`。
   - **点击弹簧展开态（`MotiView` Accordion）**：
     - 纵向展示各并行分支泳道，每行显示：`[Agent 图标徽章]` + `任务标题` + `实时进度小字` + `状态图标（Spinner / 绿勾 / 琥珀审批 / 失败重试按钮）`。
     - 若某分支需要用户确认，行右侧直接出现小按钮 `去审批`，点击平滑滚动/弹出对应的 HITL 审批卡。
2. **顶部全局栏与透明控制台联动**：
   - 只要有任意并行计划处于 `running`，顶部 Muse 头像外圈保持旋转光环，状态行滚播 `正在并行执行 3 项任务`。
   - 点击顶部头像拉起 **Activity & Permissions BottomSheet**，可在里面单独点击「暂停/终止某一条卡住的子分支」，其余分支继续跑不受影响。

---

## 3. 用户自创自动化 Workflow（对话式创建 + 热加载运行）

用户不需要学节点连线，只需在聊天里说一句话（如：“以后每天早上 8 点检查我邮箱里的账单和今天天气，汇总发到简报里” 或 “每次我离开家遇到下雨，就发通知提醒我”），即可生成专属自动化流程。

### 3.1 声明式 Workflow 数据结构（存入 LibSQL `user_workflows`）
```ts
// src/types/workflow.ts
export type WorkflowTrigger =
  | { type: 'cron'; cronExpr: string; humanLabel: string }          // e.g., "每天 08:00"
  | { type: 'context_event'; eventType: string; condition?: string; humanLabel: string } // e.g., "离开家围栏"
  | { type: 'manual'; humanLabel: string };

export interface WorkflowStepDef {
  stepId: string;
  label: string;                      // e.g., "查询今日天气与降水概率"
  agentOrTool: string;                // e.g., "weather-tool" | "androidSubAgent" | "builderSubAgent"
  requiresApproval?: boolean;         // 含外部发送/支付步骤自动标为 true
}

export interface UserWorkflowDef {
  id: string;
  name: string;                       // e.g., "早间账单与天气简报"
  description: string;
  enabled: boolean;
  trigger: WorkflowTrigger;
  steps: WorkflowStepDef[];
  outputSurface: 'feed' | 'chat_proactive' | 'artifact';
  lastRunAt?: string;
  lastRunStatus?: 'success' | 'failed' | 'waiting_approval';
}
```

### 3.2 后端创建与热运行引擎
1. **LibSQL 表补充**：
   - `user_workflows (id, name, definition_json, enabled, created_at, updated_at)`
   - `workflow_runs (id, workflow_id, status, logs_json, output_ref, started_at, finished_at)`
2. **安全确认闭环**：
   - Agent 调用 `proposeUserWorkflow` 工具后，**不会直接静默开启**，而是先下发一张预览确认卡；用户点击「启用自动化」并调用 `POST /v1/workflows/:id/toggle` 后，后端才将其热注册进 `cronScheduler`（定时触发）或 `proactiveEngine`（端侧事件触发）。
3. **执行引擎（`src/services/workflowRunner.ts`）**：
   - 触发时按 `steps[]` 顺序调 Mastra 执行（走 `fastModel` 降本），每步写入 `workflow_runs.logs_json`；
   - 若某步标记 `requiresApproval: true`，自动挂起并推送 HITL 审批卡到手机；全部完成后按 `outputSurface` 写入 `Feed` 或主对话。

### 3.3 前端展示与交互设计（移动端极简节点链，不做复杂拖拽画布）
1. **对话内创建确认卡（`WorkflowProposalCard`）**：
   - 顶部：`✨ 新建自动化流程` + 触发器胶囊（`⏰ 每天 08:00`）。
   - 中间：**极简纵向节点链**（竖线串联 3~4 个圆角步骤节点：`触发条件` -> `步骤 1` -> `步骤 2` -> `输出至简报`），清晰标出哪一步需要审批。
   - 底部：`调整一下`（带回输入框微调） | `启用自动化`（Muse 蓝主按钮）。
2. **抽屉独立空间：`自动化 (Workflows)`（或在 `目标 Goals` 顶部切换分段器 `目标 | 自动化`）**：
   - 展示所有已创建的 Workflow 卡片：名称、触发标签、右侧原生 `Switch`（一键启停）、上次运行时间与绿/红状态点。
   - 点击卡片拉起详情 BottomSheet：展示纵向步骤链、近 10 次运行日志（`workflow_runs`）、**`立即试跑 ▶`** 按钮，以及**`在对话中修改`**入口（直接带着该 Workflow JSON 跳回聊天让 Muse 改规则）。

---

## 4. 给 Coding Agent 的前后端实施顺序

1. **后端 Step 1**：在 `src/storage/schema.ts` 新增 `user_workflows` 与 `workflow_runs` 表；在 `src/mastra/agents/` 拆分注册 `research / builder / finance / android` 4 个子智能体与 `DeviceScreenMutex`。
2. **后端 Step 2**：实现 `dispatchParallelPlan`、`proposeUserWorkflow` 工具及 `workflowRunner.ts`，并将 `data-parallel-plan` 与 `data-workflow-proposal` 接入 `chatStream.ts` 与 `cronScheduler.ts`。
3. **前端 Step 3**：在 Chat 流中新增 `ParallelPlanCard`（折叠胶囊 + 展开泳道 + 单分支控制）与 `WorkflowProposalCard`（纵向节点链确认卡）。
4. **前端 Step 4**：在 `Goals` 页顶部分段器（或抽屉菜单）接入「自动化 Workflows」管理视图，打通启停开关、立即试跑与运行历史查看。
