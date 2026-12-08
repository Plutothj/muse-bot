# 用户记忆分层架构与透明记忆中心实现规范（L0–L3 Memory System）

> **文档定位**：本规范基于 `muse-bot` 现有的 `@mastra/memory`、`@libsql/client` 与 `personalKnowledge` RAG 底座，设计一套**防污染、省 Token、会夜间自动整理、且对用户 100% 透明可编辑**的四层个人记忆系统。

---

## 1. 四层记忆金字塔（从毫秒级到跨年沉淀）

把所有聊天都塞进上下文既烧钱又容易“越聊越傻”。系统将记忆严格拆分为 **4 层**，各司其职：

| 层级 | 名称与周期 | 存储位置 | 存放内容 | 注入方式与 Token 预算 |
| :--- | :--- | :--- | :--- | :--- |
| **L0** | **瞬时工作记忆**<br>（分钟级 / 当前轮） | 内存 + `live_snapshots` + 当前线程最近 15~20 条消息 | 手机实时状态（位置/电量/日程/运动）+ 当前对话原文窗口 | **每次必注入**（`<user_live_context>` 约 `250 tokens`） |
| **L1** | **短期情景记忆**<br>（近 7 天衰减） | LibSQL `memory_episodes` | 近期事件流（“昨天订了周六电影票”“前天退订了某会员”）、超长对话的滚动压缩摘要 | 按相关性 + 时间衰减 Top-5 召回（`<= 400 tokens`） |
| **L2** | **长期语义与偏好记忆**<br>（跨月/跨年） | LibSQL `memory_facts` + 可编辑 Markdown 镜像（`USER.md` / `MEMORY.md` / `SOUL.md`） | 稳定身份、饮食/出行偏好、人际关系与生日、作息习惯、长期目标背景 | 核心画像常驻注入（`<= 600 tokens`），其余按需检索 |
| **L3** | **归档与文档知识库**<br>（永久冷存） | 复用现有 `personalKnowledge`（向量 + 全文检索） | 上传的 PDF/合同/体检报告、历史 Artifacts、超过 30 天的旧对话归档 | **绝不常驻 Prompt**，仅由 Agent 主动调用 `knowledge_search` 召回 |

---

## 2. 数据结构与防脏记忆机制（LibSQL Schema）

普通 RAG 记忆最大的痛点是**“新旧事实打架”**（比如 3 月记住“住北京”，9 月搬去上海，两段话同时被召回导致 Agent 精分）。通过以下表结构与冲突消解机制彻底根治：

```sql
-- 1. L1 短期情景记忆（带时间衰减）
CREATE TABLE IF NOT EXISTS memory_episodes (
  id TEXT PRIMARY KEY,
  summary TEXT NOT NULL,              -- 一句话情景摘要
  category TEXT NOT NULL,             -- 'task' | 'event' | 'health' | 'finance' | 'chat_summary'
  source_thread_id TEXT,
  importance INTEGER DEFAULT 2,       -- 1(琐事) ~ 5(关键里程碑)
  occurred_at TEXT NOT NULL,
  expires_at TEXT                     -- 琐事 7 天自动过期清理
);

-- 2. L2 长期结构化事实（支持版本覆盖与隐私分寸）
CREATE TABLE IF NOT EXISTS memory_facts (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,             -- 'identity' | 'preference' | 'relationship' | 'habit' | 'project'
  fact_key TEXT NOT NULL,             -- 语义槽位键，如 'home_city' / 'diet_allergy' / 'commute_mode'
  content TEXT NOT NULL,              -- 人类可读的简洁陈述
  confidence REAL DEFAULT 0.8,        -- 用户亲口说=1.0，模型推断=0.6
  visibility TEXT DEFAULT 'private',  -- 'private'(严禁对外透露) | 'shareable'
  source_ref TEXT,                    -- 来源对话 ID 或传感器事件
  status TEXT DEFAULT 'active',       -- 'active' | 'superseded' | 'deleted'
  superseded_by TEXT,                 -- 被哪条新记忆替代
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facts_active ON memory_facts(status, category);
```

### 冲突覆盖优先级铁律
1. **用户手动编辑 / 亲口纠错（`confidence: 1.0`）** > **模型从对话推断（`0.6`）** > **传感器统计推测（`0.5`）**。
2. 当新提取的事实与已有 `active` 记录命中相同 `fact_key`（如 `home_city` 从北京变为上海），自动将旧记录标为 `status = 'superseded'` 并写入 `superseded_by`，确保活跃记忆库永远唯一、干净。

---

## 3. 记忆的三条自动化流水线（Backend Services）

### 3.1 异步实时抽取（`src/services/memoryExtractor.ts`）
- **零延迟原则**：在 `chatStream.ts` 回复结束后**异步触发**（不阻塞用户收消息），调用 `fastModel` + Zod `generateObject` 仅抽取两类信息：
  1. 明确的新偏好/事实/纠错（如“记住我喝美式不加糖”“以后别在晚上发提醒”）；
  2. 明确的遗忘指令（如“忘掉刚才那家公司”）-> 直接将对应 `memory_facts` 标为 `deleted`。
- **硬安全过滤**：写入前用确定性正则过滤密码、验证码、银行卡号、身份证号，命中直接丢弃不入库。

### 3.2 混合召回装配（`src/services/memoryRetriever.ts`）
每次调用 `buildMuseSystemPrompt` 前，在 `< 60ms` 内拼出精炼的 `<user_memory>` 块：
1. **Core Profile（常驻）**：从 `memory_facts` 取出 `confidence >= 0.85` 的核心身份与沟通偏好（压在 `500 tokens` 内）；
2. **Dynamic Recall（动态）**：用当前用户提问检索相关的 `memory_facts`（非核心长尾）+ 近 7 天 `memory_episodes`，按 `score = 相关性 * 时间衰减系数` 取 Top-5；
3. **敏感标记透传**：对 `visibility === 'private'` 的条目自动加注 `[仅内部参考，对外沟通严禁提及]`，落实“分寸感”。

### 3.3 夜间反思与“做梦”整理（`cronScheduler.ts` 凌晨 `03:00`）
借鉴 Muse 的夜间学习机制，每天凌晨跑一次后台整理任务：
1. 压缩过去 24 小时的主对话为 `memory_episodes`；
2. 清理已过期的 `importance <= 2` 临时琐事；
3. 将近 7 天内反复出现 `>= 3` 次的隐性行为（例如连续 3 周周末都在查露营装备）提炼为一条 `confidence: 0.65` 的候选长期偏好；
4. 重新渲染并同步用户可读的 **`USER.md` / `MEMORY.md` / `SOUL.md`** 镜像文件，并顺手产出 1~2 条高相关 `Ideas` 卡片。

---

## 4. 移动端「透明记忆中心」UI 与接口规范

用户敢把生活交给个人助理的前提是**“知道你记住了我什么，而且我随时能改能删”**。

### 4.1 REST 接口（`src/routes/spaces.ts`）
- `GET /v1/memory/facts?category=`：返回分组后的活跃记忆卡片（含来源标注与隐私标签）。
- `POST /v1/memory/facts` / `PATCH /v1/memory/facts/:id` / `DELETE /v1/memory/facts/:id`：增删改单条记忆，修改后自动重生成 Markdown 镜像。
- `GET /v1/memory/files` & `PUT /v1/memory/files/:name`：直接读写 `USER.md`、`MEMORY.md`、`SOUL.md` 原始文本。
- `POST /v1/memory/import`：支持上传其他 AI 导出的聊天记录 `.zip`，后台异步走 `fastModel` 提炼出初始偏好。
- `POST /v1/memory/reset`：一键清空全部 L1/L2 记忆（前端强制二次确认）。

### 4.2 前端页面设计（`/settings/memory`）
- **顶部双模式分段器**：`可视化卡片` | `原始 Markdown`（满足小白与极客两种习惯）。
- **可视化卡片模式**：按 `身份与常住地` / `生活偏好` / `重要关系` / `作息习惯` / `当前项目` 分组展示；每条卡片显示陈述内容、隐私小盾牌图标（`private`）、来源提示（如“源自 12 月 5 日对话”），支持左滑删除或点击编辑。
- **底部操作**：`导入其他 AI 记忆 (.zip)` 与红色弱按钮 `清空并重置全部记忆`。

---

## 5. 上下文防撑爆与 Context Engineering 规范（Mastra + KV-Cache 最佳实践）

结合 Anthropic、Manus 与 Mastra 官方实践，避免“持续几个月的单条主对话”撑爆上下文或导致成本飙升：

### 5.1 启用 Mastra 原生 Observational Memory（观察式记忆）
- 不必从零手搓摘要器：直接启用 `@mastra/memory` 内置的 **Observational Memory (OM)** + **Memory Processors**（`MemoryInputFilter`、`MessageHistory`）。
- 当单条长对话历史超过 **`30,000 tokens`** 时，OM 自动将旧消息和冗长工具返回浓缩为高密度观察日志，并**追加到稳定前缀末尾**，既防止 Context Rot（上下文腐烂），又保留 Prompt Cache 命中率。

### 5.2 固定槽位预算与静态前缀（保住 KV-Cache 命中率）
单次常规请求输入控制在 **`24k~32k tokens`** 内，且严格遵守 **Append-Only 静态在前、动态在后**：
1. **静态前缀区（`<= 2k`，必须稳定不变以吃满 Prompt Cache）**：`System Prompt`（身份、规则、安全边界）+ 工具定义 + 核心稳定 `L2` 画像。
2. **观察日志 / 滚动摘要区（`<= 1.5k`）**：Mastra OM 观察日志或阶段边界压缩摘要。
3. **热对话窗口（`<= 12k`）**：最近 `12~16` 轮原文消息。
4. **尾部动态块（紧贴最新一条用户消息之前，绝不放在 System Prompt 头部）**：每分钟都在变的 `<user_live_context>`（本地时间、电量、步数、位置），避免电量变化 1% 就击穿全量 KV-Cache。

### 5.3 Tool-Result Clearing（工具结果手术刀清理）+ 子智能体隔离
- **当轮落盘截断**：单次工具返回超过 `2,000 tokens`（如网页正文、长邮件列表），原文写入 AIO 沙盒文件，只返回精简摘要 + 路径。
- **过轮自动折叠**：组装上下文时，保留 2 轮以前的 `tool_use` 调用记录，将庞大的 `tool_result` 正文替换为一行短占位符（`[历史工具结果已清理，必要时可重新调用]`）。
- **子智能体隔离**：网页调研、写 HTML Artifact、Android 无障碍连续点击全部在 Sub-Agent 临时窗口内完成，只把浓缩结论与产物链接带回主对话。

---

## 6. 给 Coding Agent 的实施顺序

1. **Step 1**：在 `src/storage/schema.ts` 新增 `memory_episodes` 与 `memory_facts` 表。
2. **Step 2**：实现 `src/services/memoryExtractor.ts`（挂在 `chatStream.ts` 结束后异步执行）与 `src/services/memoryRetriever.ts`（接入 `buildMuseSystemPrompt` 替换原来的静态 `memorySummary` 占位）。
3. **Step 3**：在 `cronScheduler.ts` 中加入凌晨 `03:00` 的夜间整理与 `USER.md / MEMORY.md / SOUL.md` 镜像生成任务。
4. **Step 4**：补齐 `/v1/memory/*` REST 接口与移动端 `/settings/memory` 双模式（卡片 + Markdown）编辑页。
