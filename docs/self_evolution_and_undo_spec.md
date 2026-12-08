# 自我进化（技能自动沉淀）与“一键后悔药”回滚引擎实现规范

> **文档定位**：本规范为 Muse / Jarvis 进阶阶段的核心演进蓝图，聚焦两大建立长期护城河与极致信任感的能力——**Skill Crystallization（从日常重复行为中自动提炼专属技能并越用越顺手）**与 **Undo / Rollback Engine（事后操作快照与透明控制台一键回滚）**，完全基于现有 `muse-bot`（Mastra + LibSQL）与 Expo Android 架构扩展。

---

## 1. 模块一：自我进化与技能自动沉淀（Skill Crystallization）

让 Agent 不只是“记住你的偏好”，而是能**把你的高频多步习惯沉淀成可一键触发、可自我迭代的专属技能**。

### 1.1 LibSQL 数据表设计（`src/storage/schema.ts`）

```sql
-- 1. 多步任务执行轨迹（用于模式挖掘）
CREATE TABLE IF NOT EXISTS execution_traces (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  intent_summary TEXT NOT NULL,       -- 一句话抽象意图，如 "出差前准备与报销建表"
  tool_sequence_json TEXT NOT NULL,   -- e.g., ["calendar_list", "weather_get", "publish_artifact"]
  step_count INTEGER NOT NULL,
  had_user_correction INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);

-- 2. 用户专属沉淀技能库（支持版本演进）
CREATE TABLE IF NOT EXISTS user_skills (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,          -- e.g., "business-trip-prep"
  slash_command TEXT UNIQUE NOT NULL, -- e.g., "/出差准备"
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  trigger_hints_json TEXT NOT NULL,   -- 触发关键词/场景提示
  instructions_md TEXT NOT NULL,      -- 标准执行步骤与注意点（注入 Agent）
  required_tools_json TEXT NOT NULL,
  status TEXT DEFAULT 'candidate',    -- 'candidate'(待确认) | 'active' | 'disabled'
  version INTEGER DEFAULT 1,
  usage_count INTEGER DEFAULT 0,
  updated_at TEXT NOT NULL
);
```

### 1.2 夜间技能挖掘与自我迭代闭环（`src/services/skillCrystallizer.ts`）
1. **轨迹采集**：每当 `museAgent` 或 `dispatchParallelPlan` 成功完成一次 `step_count >= 2` 的任务，异步将归一化后的工具链与抽象意图写入 `execution_traces`。
2. **凌晨 `03:00` 自动聚类提炼（挂在 `cronScheduler.ts`）**：
   - 拉取近 30 天轨迹，调用 `fastModel` 按意图聚类；
   - 当某一类多步操作满足 **出现次数 `>= 3`** 且尚未固化为技能时，生成一条 `status = 'candidate'` 的 `user_skills` 记录；
   - 自动在 `ideas` 表插入一张带 **`🧬 技能进化`** 徽章的卡片：
     > *“我发现你最近 3 次出差都让我查了机场车程、看目的地天气并新建差旅报销表。要不要把它固化成一键技能 `/出差准备`？”*
3. **一键固化与热生效**：
   - 用户在 `Ideas` 点击「固化为我的技能」-> 调用 `POST /v1/skills/:id/promote` -> 置为 `active`。
   - 生效后立即同步两处：
     - **前端输入框**：输入 `/` 时自动出现在快捷技能浮层顶部；
     - **后端路由**：`intentRouter` 与 `museAgent` 自动加载该技能的 `instructions_md`，直接按你习惯的顺序执行。
4. **使用中持续进化（Self-Revision）**：
   - 当用户在执行 `/出差准备` 后补充纠错（如“下次记得顺便把高铁票也查一下”），异步 `memoryExtractor` 识别为技能改进指令，自动将 `instructions_md` 迭代至 `version + 1`，并在气泡里轻提示：“已记住，下次用 `/出差准备` 会自动加上高铁对比”。

---

## 2. 模块二：“一键后悔药”回滚引擎（Undo / Rollback Engine）

事前有 **HITL 审批**守住高危底线，事后有 **一键回滚**兜底中低风险自动操作——只有“改错了能秒撤回”，用户才敢真正放手让助理后台干活。

### 2.1 操作前快照账本（LibSQL `action_audit_log`）

```sql
CREATE TABLE IF NOT EXISTS action_audit_log (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  action_type TEXT NOT NULL,          -- 'calendar_upsert' | 'memory_update' | 'expense_tag' | 'artifact_edit' | 'goal_step' | 'external_send'
  summary TEXT NOT NULL,              -- 展示在活动日志的一句话，如 "修改周六电影日程为 19:30"
  is_reversible INTEGER NOT NULL,     -- 1=可一键撤销，0=物理不可逆（如已发出邮件/微信）
  before_snapshot_json TEXT,          -- 操作前完整状态快照（用于精准还原）
  after_snapshot_json TEXT,
  rollback_status TEXT DEFAULT 'none',-- 'none' | 'rolled_back' | 'expired'
  created_at TEXT NOT NULL,
  rolled_back_at TEXT
);
```

### 2.2 分类回滚策略（`src/services/rollbackEngine.ts`）

| 操作类型 (`action_type`) | 是否可逆 | 执行前快照内容 | 点击「撤销」后的自动还原动作 |
| :--- | :--- | :--- | :--- |
| **`calendar_upsert`** | ✅ 可逆 | 原日程详情（新建则为 `null`） | 新建则下发 `device.calendar_delete_event` 删除；修改则按原字段恢复 |
| **`memory_update`** | ✅ 可逆 | 被替换的旧 `memory_facts` ID 与状态 | 将新事实置 `deleted`，把旧 `superseded` 事实恢复为 `active` 并重写 `MEMORY.md` |
| **`artifact_edit`** | ✅ 可逆 | 上一版 `html_content` / 版本号 | 立即回退至修改前版本并同步刷新客户端 |
| **`expense_tag` / `goal_step`** | ✅ 可逆 | 原分类 / 原勾选状态 | 还原数据库字段并刷新看板总计 |
| **`external_send` / `payment`** | ❌ 不可逆 | 留存审计凭证 | UI 明确标示 `外部已发出 · 不可撤销`（事前由 HITL 强制拦截） |

### 2.3 移动端交互与接口
- **后端接口**：
  - `GET /v1/audit/logs?limit=50`：供透明控制台「实时活动」页拉取完整审计流；
  - `POST /v1/audit/:id/rollback`：校验 `is_reversible === 1 && rollback_status === 'none'`（默认支持 7 天内回滚），执行对应还原动作并将状态置为 `rolled_back`。
- **前端体验（点击顶部 Muse 头像 -> 活动记录 BottomSheet）**：
  - 每条可逆的已完成写操作右侧展示一颗轻巧的 **`撤销`** 胶囊按钮（浅灰底 + 深灰字，`32px` 高）；
  - 点击后触发 `Haptics.ImpactFeedbackStyle.Medium` -> 按钮切加载态 -> 完成后该行变为柔和灰态 `已撤销`，底部弹出 Toast（如 `已撤销：周六日程已恢复为 19:00`）。

---

## 3. 给 Coding Agent 的实施顺序

1. **Step 1**：在 `src/storage/schema.ts` 新增 `execution_traces`、`user_skills`、`action_audit_log` 三张表。
2. **Step 2**：实现 `src/services/rollbackEngine.ts` 与 `POST /v1/audit/:id/rollback`，并在日历、记忆、Artifact、Goal 写工具中统一接入操作前快照记录。
3. **Step 3**：实现 `src/services/skillCrystallizer.ts` 并挂入凌晨 `03:00` 定时任务，打通 `POST /v1/skills/:id/promote` 与 `/` 快捷技能接口（`GET /v1/skills?status=active`）。
4. **Step 4**：移动端升级「透明控制台」活动列表（增加「撤销」按钮与已撤销态）以及 `Ideas` 页的 `🧬 技能进化` 卡片，输入框 `/` 浮层直接拉取用户已固化的专属技能。
