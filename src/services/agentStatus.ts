import { pushToClients } from './serverPush.js';

export type AgentState = 'idle' | 'thinking' | 'working' | 'waiting_approval';

export type AgentStatusSnapshot = {
  state: AgentState;
  statusText: string;
  activeTaskCount: number;
  pendingApprovalCount: number;
  updatedAt: string;
};

const status: AgentStatusSnapshot = {
  state: 'idle',
  statusText: '在线 · 随时待命',
  activeTaskCount: 0,
  pendingApprovalCount: 0,
  updatedAt: new Date().toISOString(),
};

/** Chat turns currently streaming in this process. */
let chatRuns = 0;
let chatPhase: 'thinking' | 'working' = 'thinking';
let chatLabel = '思考中…';

/** Background jobs (user automations, scheduled summaries) keyed by run id. */
const backgroundTasks = new Map<string, string>();

function backgroundLabel(): string {
  const labels = [...backgroundTasks.values()];
  if (labels.length === 0) return '执行中…';
  if (labels.length === 1) return `后台任务 · ${labels[0]}`;
  return `后台任务 · ${labels.length} 项进行中`;
}

function publish(patch: Partial<AgentStatusSnapshot>): AgentStatusSnapshot {
  Object.assign(status, patch, { updatedAt: new Date().toISOString() });
  const snapshot = getAgentStatus();
  // Push every transition so the phone header flips immediately instead of
  // waiting up to 5s for the next poll.
  pushToClients({ type: 'agent_status', status: snapshot });
  return snapshot;
}

/**
 * Single owner of the headline state, priority: approval > chat turn >
 * background job > idle. Every mutation funnels through here, so a finishing
 * workflow can no longer reset a chat that is still streaming (the old manual
 * counter arithmetic did exactly that).
 */
function recompute(): AgentStatusSnapshot {
  const activeTaskCount = chatRuns + backgroundTasks.size;
  if (status.pendingApprovalCount > 0) {
    return publish({ state: 'waiting_approval', statusText: '等待你的批准', activeTaskCount });
  }
  if (chatRuns > 0) {
    return publish({ state: chatPhase, statusText: chatLabel, activeTaskCount });
  }
  if (backgroundTasks.size > 0) {
    return publish({ state: 'working', statusText: backgroundLabel(), activeTaskCount });
  }
  return publish({ state: 'idle', statusText: '在线 · 随时待命', activeTaskCount: 0 });
}

export function getAgentStatus(): AgentStatusSnapshot {
  return { ...status };
}

/** Raw override used by the dev/test POST endpoint. */
export function updateAgentStatus(patch: Partial<AgentStatusSnapshot>): AgentStatusSnapshot {
  return publish(patch);
}

export function beginChatTask(): AgentStatusSnapshot {
  chatRuns += 1;
  chatPhase = 'thinking';
  chatLabel = '思考中…';
  return recompute();
}

/** Thinking = model generating; working = tools/agents executing. */
export function setChatTaskPhase(
  phase: 'thinking' | 'working',
  label?: string,
): AgentStatusSnapshot {
  if (chatRuns === 0) return getAgentStatus();
  chatPhase = phase;
  chatLabel = label ?? (phase === 'thinking' ? '思考中…' : '正在处理…');
  return recompute();
}

export function endChatTask(): AgentStatusSnapshot {
  chatRuns = Math.max(0, chatRuns - 1);
  if (chatRuns === 0) {
    chatPhase = 'thinking';
    chatLabel = '思考中…';
  }
  return recompute();
}

export function beginBackgroundTask(id: string, label: string): AgentStatusSnapshot {
  backgroundTasks.set(id, label);
  return recompute();
}

export function endBackgroundTask(id: string): AgentStatusSnapshot {
  backgroundTasks.delete(id);
  return recompute();
}

export function setPendingApprovalCount(count: number): AgentStatusSnapshot {
  status.pendingApprovalCount = Math.max(0, Math.round(count));
  return recompute();
}
