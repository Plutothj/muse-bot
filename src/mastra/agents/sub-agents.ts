import { Agent } from '@mastra/core/agent';

import { defaultModel, fastModel } from '../config.js';
import { getAioSandboxTools } from '../mcp/aio-sandbox.js';
import { deviceTools } from '../tools/deviceTools.js';
import { publishArtifact } from '../tools/uiTools.js';

/**
 * Specialist sub-agents used by `dispatch_parallel_plan`.
 *
 * The supervisor stays small (intent → plan → report) while these agents carry
 * the heavy, tool-chatty work in parallel. Each has a narrow tool set so it
 * cannot wander outside its lane.
 */

const sandboxTools = await getAioSandboxTools();

export const researchSubAgent = new Agent({
  id: 'research-sub-agent',
  name: 'Research Sub Agent',
  description: '网页检索、比价、行程与资料汇总',
  instructions: `你是 Muse 的研究子智能体。
职责：用云端浏览器与知识库完成资料检索、比价、行程核对与事实汇总。
要求：
- 只做只读研究，绝不发送消息、下单或修改用户数据。
- 结论先行，给出 3-6 条要点，并标注关键来源。
- 与任务无关的隐私数据不要采集。`,
  model: defaultModel,
  tools: sandboxTools,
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
要求：
- 只用低成本快速模型完成分类与摘要，不做投资建议。
- 金额必须带币种；不确定的数据标注“待核实”，不要编造。
- 涉及对外付款一律拒绝，并提示需要人工审批。`,
  model: fastModel,
  tools: {},
});

export const androidSubAgent = new Agent({
  id: 'android-sub-agent',
  name: 'Android Sub Agent',
  description: '手机日历、通知回复、无障碍跨 App 操作',
  instructions: `你是 Muse 的端侧操作子智能体。
职责：通过 call_android_device 完成日历读写、闹钟、联系人检索、通知回复与无障碍自动化。
铁律：
- 回复通知、删除日程必须先走 request_user_approval，拿到 approvalId 后再调用。
- 无障碍操作要一步步执行并确认界面变化，不要连续盲点。
- 遇到支付、密码、验证码界面立刻停下并请用户接管。`,
  model: fastModel,
  tools: deviceTools,
});

export const subAgents = {
  researchSubAgent,
  builderSubAgent,
  financeSubAgent,
  androidSubAgent,
};
