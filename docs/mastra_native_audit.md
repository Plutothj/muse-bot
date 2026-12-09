# Mastra 原生能力审计报告

> **审计目标**：消除「Mastra 已有能力，项目却自己实现了一套」的重复。
> **铁律**：实现任何 agent 相关功能前，先查 Mastra 官方文档与已装包的导出；确认内置不满足才自研，并在代码注释里写明理由。
> **日期**：2026-12-09

---

## 一、已删除（真正重复实现）

| 删除项 | 文件 | 被什么替代 | 说明 |
| :--- | :--- | :--- | :--- |
| 跨轮工具结果清理 | `services/toolResultClearing.ts` | `ToolCallFilter`（`@mastra/core/processors`） | 内置版在 prompt 阶段运行，`filterAfterToolSteps: 2` 保留最近两轮，`preserveModelOutput` 留下紧凑痕迹，且保证 tool call/result 成对删除。原实现还认错了消息形状（把 `content.parts` 当 `content` 数组），从未真正清除过任何东西。 |
| 超大结果落盘 | `services/toolResultSpill.ts` | 同上（无替代需求） | 原本只为 `clearToolResults` 服务，而后者是死代码，故一并删除。若未来确需「截断 + 落盘 + 指针」，用工具的 `toModelOutput` 在源头处理。 |
| 自研进程序列化处理器 | `services/toolResultProcessor.ts` | `ToolCallFilter` | 我在迁移途中写的中间态，已被内置能力取代，未进入任何调用链。 |

**净变化**：删除 3 个模块 / 269 行，`app.ts` 从 378 行降至 207 行。

---

## 二、已修复（顺带发现的 P0）

### 2.1 `Memory` 缺少 `storage` — 重启即丢失全部对话历史

```ts
// 修复前：storage 未传，Observational Memory 与消息历史只在进程内存里
const memory = new Memory({ options: { ... } });

// 修复后
const memory = new Memory({
  storage: new LibSQLStore({ id: 'muse-agent-memory', url: ... }),
  options: { ... },
});
```

这是比「重复实现」更严重的问题：每次 `tsx watch` 重载、每次发版、每次崩溃，months-long 的对话上下文与所有 observation 全部蒸发，agent 会把用户当陌生人重新打招呼。修复后已通过启动日志 `LibSQLDB: Migration completed` 验证持久化生效。

### 2.2 双真相源：画像写在两处

原先「用户画像」同时存在于：
- `memory_facts` 表（自研抽取器写入）
- 新增的 `WorkingMemory` 块

两个来源会随对话逐渐分叉，模型看到两份互相矛盾的描述。现在明确划分：

| 内容 | 归属 | 理由 |
| :--- | :--- | :--- |
| 用户画像（称呼/身高/体重/作息/职业…） | **Mastra `WorkingMemory`** | agent 自己维护，无需自研抽取 prompt |
| 带日期的情景（episodes） | `memory_episodes` | WorkingMemory 无此概念 |
| 需 confidence/supersession/用户可编辑镜像的自由事实 | `memory_facts` | WorkingMemory 不建模这些字段 |

`memoryExtractor` 的 prompt 已移除全部画像槽位，`userProfile.buildProfileSummary()` 改为优先读 WorkingMemory 块、`memory_facts` 仅作回退。

---

## 三、检查后保留自研（附理由，勿再误判）

| 自研项 | 为什么内置的不够用 |
| :--- | :--- |
| `services/intentRouter.ts` + `intentRouterAgent` | `ModelSelectionProcessor` 的 `model` 参数要求 `DecisionModelV4`/`EvaluationModelV4` 实例，**明确不支持 `'provider/model'` 字符串**；本项目跑第三方 OpenAI 兼容模型，拿不到该接口。且它只能切模型，无法返回 `maxSteps` 预算与 `suggestPlan` 标志。 |
| `services/runRegistry.ts` | 手机端按 `runId` 急停、按线程批量中止是产品需求，Mastra 没有对应的可寻址 run 句柄。 |
| `services/loopGuard.ts` | 内置 processors 无「同参重复调用 / 同工具连续失败 / 安卓同屏停留」这类熔断。 |
| `services/memorySafety.ts` | 这是**写库前**的密钥准入闸（密码/验证码/卡号/私钥正则），不是输出脱敏。`PIIDetector`/`RegexFilterProcessor` 作用于消息流，无法阻止写进 fact 表。 |
| `services/parallelPlan.ts` | Mastra 原生 `agents:` 委派是**顺序** hand-off；这里要求真并发 + 全局泳道上限 + 单张计划卡片的实时状态流。 |
| `services/proactiveEngine.ts` / `proactiveDelivery.ts` | 静默门控（会议/驾驶/通话/勿扰）、冷却、每日打扰预算、暂存队列是产品逻辑，Mastra 无对应抽象。 |

---

## 四、待评估（下一轮）

| 项 | 现状 | 建议 |
| :--- | :--- | :--- |
| `memoryRetriever` 的 2-gram 召回 | 关键词子串匹配，中文同义词召回差 | 接 `SemanticRecall` + `LibSQLVector`（`@mastra/libsql` 已有），用 `recall({ vectorSearchString })` 替代 `scoreFact`。`embedder` 已配好（`kinfra-text-embedding-4b`）。 |
| `tokenBudget` 的单次 run 上限 | 与内置 `TokenLimiter` 功能重叠 | 保留每日账本（Mastra 无此概念），单次 run 的 token 上限改由 `TokenLimiter` 承担；`TokenCostControl` 不能替代，它依赖 observability 的异步指标，且本项目用人民币计价。 |
| `services/memoryImport.ts` | 自研归档解析 | 一次性迁移场景，不是常态路径；可保留。 |

---

## 五、验收

```bash
pnpm tsc --noEmit          # 通过（前后端均无输出）
curl /health               # {"status":"ok"}
curl /v1/widget/snapshot   # 200，返回 5 款卡片聚合数据
```

- Mastra 启动日志：`LibSQLDB: Migration completed` → 持久化生效
- `getWorkingMemory({ threadId: 'main', resourceId: 'owner' })` 可调用，template 已就绪
- `buildProfileSummary()` 读取 WorkingMemory 成功（completeness 15%，回退读了存量 fact）
- `ToolCallFilter` 挂载于 `museAgent.inputProcessors`
