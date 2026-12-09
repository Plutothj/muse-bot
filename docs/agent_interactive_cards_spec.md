# Muse Agent 交互式卡片统一设计规范（UI / 逻辑 / 双端协议）

> **适用仓库**：后端 `mastra-hono`（`src/mastra/tools/uiTools.ts`、`src/mastra/prompts/systemPrompt.ts`、`src/routes/spaces.ts`）与前端 `muse-bot-app`（`src/types/muse.ts`、`src/components/chat/`、`src/components/a2ui/catalog.tsx`）
> **视觉基线**：Apple-grade 极简 Liquid Glass 风格（Light `#FFFFFF` / Dark `#000000`、`0.5px` 极细边框、Muse Blue `#007AFF` / 柔蓝 `#EBF3FF`、**严禁纯黑重按钮与系统 Emoji 图标**，图标统一使用 `lucide-react-native`）
> **核心目标**：建立从「零风险轻选择」到「极高风险人工接管」的 5 类交互卡片完整体系，彻底消除“该给选择卡却发纯文字”“轻确认和高危审批长得一样”“答完卡片霸屏刷屏”三大体验断层。

## 1. 为什么必须统一卡片体系

当前代码库已具备重型审批卡（`request_user_approval` / `approval_request`）与 A2UI 基础表单控件（`ChoicePicker`、`Checkbox`、`TextField`、`Slider`、`Button`），但缺少中间层轻交互工具与统一状态机，导致三类高频问题：
1. **消歧退化为打字**：遇到重名联系人、2–5 选 1 方案时，模型只能输出纯文本“1. 张伟A 2. 张伟B，你选哪一个？”，强迫用户在手机上打字。
2. **风险视觉混淆**：若轻确认与发短信/拨号/删日程共用同一套卡片样式，用户极易形成“肌肉记忆乱点同意”。
3. **卡片生命周期缺失**：交互完成后卡片仍占半屏高度；或者用户没点按钮直接打字换话题时，旧卡片一直悬空在 `pending` 态。

## 2. 5 类交互卡片全景矩阵

| 卡片类型 | 典型场景 | 风险等级 | 触发方式 / 后端工具 | 是否弹系统通知 / 红点 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 轻选择卡（Choice Card）** | 重名联系人消歧、方案/餐厅/路线 2–5 选 1、下一步动作建议 | 零风险 | 新增 `ask_user_choice`（`data-choice-card`） | 否（纯对话内轻交互） |
| **2. 补参表单卡（Input / Form Card）** | 建日程缺时间/地点、预算区间滑块、偏好勾选（限 1–3 字段） | 零风险 | 新增 `request_user_input`（复用 `a2ui_surface` 或 `data-input-card`） | 否（纯对话内轻交互） |
| **3. 动作审批卡（Approval Card）** | 中风险：日程修改/跨服务写入；高风险：发短信、拨号、回复通知、删日程 | 中 / 高风险 | 已有 `request_user_approval`（`data-approval-request`） | 是（`muse_hitl` 高优通知 + 顶栏待批红点） |
| **4. 人工接管卡（Takeover Card）** | 无障碍控机遇到支付、密码、短信验证码、图形滑块 | 极高风险 | 已有 `android_phone_use`（`request_human_takeover`） | 是（需用户立即接管） |
| **5. 可撤销回执条（Undo Receipt）** | 新建日程、设闹钟、记待办、更新记忆等低风险可逆写入 | 低风险可逆 | 已有 `rollbackEngine`（`data-undo-receipt`） | 否（直接执行，不打扰） |

## 3. 统一生命周期与 4 条交互铁律

所有交互式卡片（1–4 类）共用同一套状态机：`pending` → `submitting` → `resolved` | `rejected` | `expired` | `superseded`。

### 铁律 1：答完即折叠（防刷屏）
- **交互中（`pending`）**：完整展开选项、表单或参数预览。
- **提交中（`submitting`）**：当前按钮显示轻加载态并锁定全卡，严格防连点重复触发。
- **已决断（`resolved` / `rejected`）**：通过 `Reanimated` 平滑高度过渡，**立刻折叠为单行紧凑回执条**（高度 `40–44px`），不再占用半屏空间且不可二次修改：
  - 轻选择卡折叠态：`[CheckCircle2] 已选择 · 张伟（138****5678）`
  - 补参表单卡折叠态：`[SlidersHorizontal] 已提交 · 预算 ¥300-500 · 靠窗`
  - 审批卡折叠态（批准）：`[ShieldCheck] 已批准 · 发送短信给张伟（仅本次）`
  - 审批卡折叠态（拒绝）：`[XCircle] 已取消 · 未发送短信`

### 铁律 2：用户直接打字不死锁（隐式覆盖规则）
- 当会话中存在 `pending` 的**轻选择卡**或**补参表单卡**，而用户没有点击卡片、直接在底部输入框发送了新消息（例如“都不要，改明天晚上吧”）：
  - 前端自动将该卡片状态置为 `superseded`（整体透明度降至 `0.55`，右上角显示小标签「已跳过」，不可再点），新消息正常发往后端继续对话。
- 当存在 `pending` 的**高风险审批卡（发短信/拨号/删日程）**时：
  - **严禁通过聊天文本隐式批准**；用户若继续聊别的话题，该审批卡保持待决或显式提示取消，必须点击明确按钮（或通知栏「批准」）才可执行。

### 铁律 3：不抢键盘、单手可达
- 轻选择卡、审批卡、接管卡出现时**不自动拉起软键盘**，避免键盘把卡片顶出视野。
- 仅在用户点击补参表单卡内的 `TextField` 或轻选择卡底部的「其他（直接输入）」时才聚焦输入框。
- 所有主操作按钮最小触控高度 `44px`，危险操作（「拒绝/取消」）与主确认按钮保持清晰视觉间距，防误触。

### 铁律 4：卡片数量节制
- 单轮回复中**最多出现 1 张需要用户决策的交互卡**（可与 1 条可撤销回执条并存），禁止同一轮连甩多张选择卡或表单卡轰炸用户。

## 4. 5 类卡片的 Apple-grade 视觉与布局规范

所有卡片遵循统一外框基座：圆角 `18px`，浅色模式背景 `#FFFFFF` / 深色模式 `#141416`，`0.5px` 细边框（浅色 `rgba(0,0,0,0.08)` / 深色 `rgba(255,255,255,0.10)`），内边距 `14px 16px`，左侧与 AI 文本气泡对齐。

### 4.1 轻选择卡（Choice Card）
- **头部**：1 行标题（`15px SemiBold`）+ 可选 1 行极简副标题（`13px`，次级灰）。
- **选项区**：
  - **2–3 个短选项**：横向流式柔蓝胶囊（浅色 `#EBF3FF` 字 `#0064E0`；深色 `rgba(0,122,255,0.16)` 字 `#60A5FA`），无阴影。
  - **带描述的 2–5 个选项（如重名联系人、行程方案）**：纵向柔和列表项（每行含主标题 + 右/下方灰字副标，如 `张伟` / `产品部 · 138****5678`），带 `0.5px` 分隔线。
- **交互模式**：
  - `mode: 'single'`：**点一下即直接提交并折叠**，零多余确认步。
  - `mode: 'multi'`：点击切换选中态（左侧出现 `Check` 图标 + 柔蓝填充），底部出现 Muse Blue 主按钮「确认选择（N）」。
- **底部退路**：始终提供轻量灰字入口「都不是 / 直接输入」，点击后自动聚焦底部输入框并把卡片置灰。

### 4.2 补参表单卡（Input / Form Card）
- **字段上限**：严格 **1–3 个字段**（支持 `text`、`single_select`、`multi_select`、`slider`、`toggle`、`datetime`），直接复用 `src/components/a2ui/catalog.tsx` 控件，避免重造一套表单组件。
- **底部操作栏**：右侧 Muse Blue 主按钮「提交」，左侧极简文字按钮「跳过」。

### 4.3 动作审批卡（Approval Card — 中/高风险双档视觉区分）
- **中风险（日程写入、内部同步、工作流启用）**：
  - 顶栏图标：`ShieldAlert`（Muse Blue `#007AFF`）+ 服务名标签 + 动作标题。
  - 中部：键值预览表（最多 4 行，如时间、标题、地点）。
  - 授权范围条：分段选择器 `仅本次 | 本次任务 | 总是允许`（默认 `仅本次`）。
  - 底部按钮：左「拒绝」（柔灰描边），右「批准」（Muse Blue `#007AFF`）。
- **高风险（`device.send_sms`、`device.place_call`、`device.reply_notification`、`device.calendar_delete_event`）**：
  - 边框强化为 `0.5px` 琥珀/警示红（`#F59E0B` 或 `#EF4444`），顶部带柔和警示浅底徽章（`高风险 · 将对外触达他人`）。
  - **明文全量预览**：发短信必须完整展示「收件人姓名 + 完整号码 + 短信正文全文」（严禁省略号截断）；拨号必须展示「号码 + 呼出方式（打开拨号盘 / 直接拨出）」。
  - 授权范围锁定为 `仅本次`（不允许对发短信/拨号勾“总是允许”）。
  - 底部按钮：左「取消」（柔灰），右「确认发送 / 确认拨号」（实心高对比主按钮，文案必须写明具体动词，不能只写“确定”）。

### 4.4 人工接管卡（Takeover Card）
- **视觉**：顶部 `Hand` 图标（琥珀色 `#D97706`）+ 标题「需要你亲自操作一步」+ 原因说明（如“检测到支付密码/短信验证码界面，Muse 已自动暂停”）。
- **底部按钮**：主按钮「去手机界面处理」（切回目标 App），下方并排次按钮「我已处理，继续」与「取消任务」。

### 4.5 可撤销回执条（Undo Receipt Bar）
- **视觉**：单行玻璃条（圆角 `14px`，高度 `42px`），左侧 `CheckCircle2`（柔绿 `#10B981`）+ 简述（如「已创建日程：周五 19:00 聚餐」），右侧轻胶囊按钮「撤销」（调现有 `/v1/actions/:id/undo`）。撤销成功后变为 `已撤销`。

## 5. 双端协议与后端工具定义

### 5.1 后端新增工具（`src/mastra/tools/uiTools.ts`）

**1. `ask_user_choice`（轻选择卡）**

```ts
export const askUserChoiceSchema = z.object({
  title: z.string().max(40).describe('简短明确的问题标题'),
  subtitle: z.string().max(80).optional().describe('可选补充说明'),
  mode: z.enum(['single', 'multi']).default('single'),
  allowFreeText: z.boolean().default(true),
  options: z
    .array(
      z.object({
        id: z.string(),
        label: z.string().max(32),
        description: z.string().max(60).optional(),
        badge: z.string().max(12).optional(), // 例如 "推荐" / "常用"
      }),
    )
    .min(2)
    .max(5),
});
```

**2. `request_user_input`（轻量补参表单卡）**

```ts
export const requestUserInputSchema = z.object({
  title: z.string().max(40),
  subtitle: z.string().max(80).optional(),
  submitLabel: z.string().default('提交'),
  fields: z
    .array(
      z.object({
        name: z.string(),
        label: z.string(),
        type: z.enum(['text', 'single_select', 'multi_select', 'slider', 'toggle', 'datetime']),
        required: z.boolean().default(true),
        placeholder: z.string().optional(),
        defaultValue: z.unknown().optional(),
        options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
        min: z.number().optional(),
        max: z.number().optional(),
        step: z.number().optional(),
      }),
    )
    .min(1)
    .max(3),
});
```

### 5.2 前端消息扩展（`src/types/muse.ts`）
在 `MessageKind` 中补充 3 个标准类型，与现有 `approval_request` 并列：
- `'choice_card'`（对应 SSE/WS `data-choice-card`）
- `'input_card'`（对应 SSE/WS `data-input-card`）
- `'takeover_card'`（对应 SSE/WS `data-takeover-card`）
- `'undo_receipt'`（对应 SSE/WS `data-undo-receipt`）

每张卡片在 Store 中统一携带：
```ts
export type CardLifecycleStatus = 'pending' | 'submitting' | 'resolved' | 'rejected' | 'expired' | 'superseded';

export type InteractiveCardMeta = {
  interactionId: string;
  status: CardLifecycleStatus;
  resolvedSummary?: string; // 折叠后的单行回执文案
  workflowRunId?: string;   // 若由 Mastra Workflow 挂起产生，用于精确 resume
};
```

### 5.3 统一回传通道（单轮对话 + Mastra Workflow 双轨打通）
- **动作审批卡**：继续走现有 `POST /v1/approvals/:id/resolve`（已接入原子防重 + 内存快路径 / Mastra `run.resume()` 双轨）。
- **轻选择卡 & 补参表单卡**：统一走 **`POST /v1/interactions/:id/respond`**，请求体 `{ threadId, kind: 'choice' | 'input' | 'takeover', value: unknown, displayLabel: string }`：
  - 若该 `interactionId` 绑定了 Mastra Workflow `mastraRunId` → 直接调 `run.resume({ step, resumeData: value })` 续跑。
  - 若属于普通单轮对话 → 前端把卡片折叠为 `resolvedSummary`，同时以一条带结构化元数据 `{ interactionId, value }` 的用户消息发给 `/v1/chat/stream`（UI 气泡或直接省去冗余气泡，只保留卡片折叠回执），模型立刻拿到用户选择继续完成任务。

## 6. 给模型的选卡硬规则（直接写入 `src/mastra/prompts/systemPrompt.ts`）

在 `buildStaticSystemPrompt()` 中追加以下固定决策段，确保模型稳定选对卡片：

```markdown
## 交互卡片选择铁律
1. **低风险可逆操作（新建日程、设闹钟、记待办、更新记忆）**：直接执行，不要反问“要不要帮你做”，执行后自动给出可撤销回执。
2. **2–5 个明确选项消歧（重名联系人、多方案选择、偏好二选一）**：必须调用 `ask_user_choice` 给出选择卡，禁止用纯文本列 1/2/3 让用户手动打字回复。
3. **缺少 1–3 个结构化参数（日期/预算/地点等）**：调用 `request_user_input` 给出轻量表单卡，字段不超过 3 个。
4. **高风险或对外触达操作（发短信、拨号、回复通知、删除日程）**：强制调用 `request_user_approval`，绝不能用轻选择卡替代审批卡；发短信/拨号前必须先查通讯录并在预览中展示完整号码与正文。
5. **单轮最多发 1 张决策类卡片**：严禁同一轮连续抛出多张选择卡或表单卡。
```

## 7. 落地顺序与验收清单

| 阶段 | 双端改动 | 必过验收场景 |
| :--- | :--- | :--- |
| **Phase 1（轻选择卡闭环）** | 后端 `uiTools.ts` 加 `ask_user_choice` + 更新 `systemPrompt.ts`；前端新增 `ChoiceCard.tsx`（含 4 态折叠 + 打字自动 `superseded`） | 1. 通讯录搜出 2 个“张伟”→ 自动出柔蓝选择卡，点选后 1 秒折叠成单行回执并继续发短信审批；2. 不点选择卡直接打字“算了不发了”→ 卡片自动置灰标「已跳过」 |
| **Phase 2（高风险审批差异化 + 折叠态）** | 前端升级现有 `ApprovalCard`：区分中/高风险边框与明文预览，批准/拒绝后平滑折叠为单行回执条 | 发短信审批卡完整展示号码+正文且锁死「仅本次」，点击批准后折叠为单行，不再占半屏 |
| **Phase 3（补参表单卡 + 接管卡 + Workflow 联动）** | 后端加 `request_user_input` 与 `POST /v1/interactions/:id/respond`；前端用 A2UI 控件封装 `InputCard.tsx` 与 `TakeoverCard.tsx` | 1. 问“帮我规划周末亲子游”→ 出 3 字段轻量表单卡（人数/预算/车程）→ 提交后折叠并直接生成行程；2. 接管卡点击「我已处理，继续」恢复后续步骤 |
