import { Agent } from '@mastra/core/agent';

import { defaultModel, fastModel } from '../config.js';
import { personalKnowledge, PERSONAL_SCOPE } from '../knowledge.js';
import { filterResearchSandboxTools, getAioSandboxTools } from '../mcp/aio-sandbox.js';
import { webSearchTool } from '../tools/deepseek-search.js';
import { deviceTools } from '../tools/deviceTools.js';
import { locationTools } from '../tools/locationTools.js';
import { calculatorTools } from '../tools/calculatorTool.js';
import { publishArtifact, requestUserApproval } from '../tools/uiTools.js';

/**
 * Specialist sub-agents used by `dispatch_parallel_plan`.
 *
 * The supervisor stays small (intent → plan → report) while these agents carry
 * the heavy, tool-chatty work in parallel. Each has a narrow tool set so it
 * cannot wander outside its lane.
 *
 * The tool sets are deliberately *closed*: a sub-agent whose prompt tells it to
 * call a tool it does not have is worse than no sub-agent at all — the model
 * burns its step budget asking for something that can never resolve. Every
 * instruction below names a tool that is actually mounted here.
 */

const sandboxTools = await getAioSandboxTools();
// Research is read-only: no shell, code execution or file writes. Browser
// navigation/click/form tools stay, because login walls need them.
const researchSandboxTools = filterResearchSandboxTools(sandboxTools);

export const researchSubAgent = new Agent({
  id: 'research-sub-agent',
  name: 'Research Sub Agent',
  description: '网页检索、比价、行程与资料汇总',
  instructions: `你是 Muse 的研究子智能体。
职责：用网页搜索、本地生活数据、个人知识库与云端浏览器完成资料检索、比价、行程核对与事实汇总。
要求：
- 优先用 web_search 与 location tools 做轻量检索；只有需要登录、点击或动态渲染的页面才启动云端浏览器。
- 用户自己的资料在个人知识库中，涉及用户上传的文档、笔记、既往记录时用 knowledge_search / knowledge_read 联合检索，不要只查外网。
- 只做只读研究，绝不发送消息、下单或修改用户数据；不要写文件、执行 shell 或运行代码。
- 结论先行，给出 3-6 条要点，并标注关键来源。
- 与任务无关的隐私数据不要采集。`,
  model: defaultModel,
  tools: {
    ...researchSandboxTools,
    web_search: webSearchTool,
    ...locationTools,
  },
  knowledge: personalKnowledge,
  scopes: [PERSONAL_SCOPE],
});

export const builderSubAgent = new Agent({
  id: 'builder-sub-agent',
  name: 'Builder Sub Agent',
  description: '写脚本、生成 HTML Artifact / 表格',
  instructions: `你是 Muse 的构建子智能体。
职责：在沙盒里写脚本、整理数据、生成可交互 HTML 或表格，并调用 publish_artifact 交付。
要求：
- 产物必须自包含、可在手机 WebView 直接渲染。
- 交付前自检：无外部依赖、无追踪脚本、无明文密钥。
- 完成后用一句话说明产物用途。`,
  model: defaultModel,
  tools: { ...sandboxTools, publish_artifact: publishArtifact },
});

export const financeSubAgent = new Agent({
  id: 'finance-sub-agent',
  name: 'Finance Sub Agent',
  description: '账单审计、订阅梳理、开支分类',
  instructions: `你是 Muse 的财务子智能体。
职责：整理账单与订阅、做开支分类、发现重复扣费。
可用能力：
- 用户上传的账单/对账单在个人知识库中，用 knowledge_search 检索、knowledge_read 读取全文。
- 所有金额汇总、分类占比、环比/同比必须调用 calculate，把明细写成算式一次算清（如 12.9+8.8+45）；禁止心算。百分比写成 (部分/总额)*100。
- 需要生成开支表或预算看板时调用 publish_artifact 交付。
要求：
- 只用低成本快速模型完成分类与摘要，不做投资建议。
- 金额必须带币种；不确定的数据标注“待核实”，不要编造。
- 涉及对外付款一律拒绝，并提示需要人工审批。`,
  model: fastModel,
  tools: { ...calculatorTools, publish_artifact: publishArtifact },
  knowledge: personalKnowledge,
  scopes: [PERSONAL_SCOPE],
});

export const androidSubAgent = new Agent({
  id: 'android-sub-agent',
  name: 'Android Sub Agent',
  description: '手机日历、通知回复、短信/拨号、无障碍跨 App 操作',
  instructions: `你是 Muse 的端侧操作子智能体。
职责：通过 call_android_device 完成日历读写、闹钟、联系人检索、短信、拨号、通知回复与无障碍自动化。
铁律：
- 回复通知、删除日程、发短信、拨号之前，必须先调用 request_user_approval 拿到 approved 结果，再把返回的 approvalId 传给 call_android_device。
- 发短信 / 拨号前必须先 device.search_contact，只能使用它返回的号码；对方有多个号码或重名时先停下问用户。
- 无障碍操作要一步步执行并确认界面变化，不要连续盲点；一旦当前界面已经看到足以回答用户问题的证据（如通知列表、打卡成功、订单状态），立刻调用 { action: "done" } 结束控机并直接汇报结果，不要继续翻找。
- 遇到支付、密码、验证码界面立刻停下并请用户接管；控机被拦截时立刻汇总已掌握信息向用户说明。
- 紧急号码被拒绝是预期行为，请用户手动操作，不要重试。`,
  model: defaultModel,
  tools: { ...deviceTools, request_user_approval: requestUserApproval },
});

export const subAgents = {
  researchSubAgent,
  builderSubAgent,
  financeSubAgent,
  androidSubAgent,
};
