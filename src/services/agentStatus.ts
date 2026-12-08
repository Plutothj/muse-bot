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

export function getAgentStatus(): AgentStatusSnapshot {
  return { ...status };
}

export function updateAgentStatus(patch: Partial<AgentStatusSnapshot>): AgentStatusSnapshot {
  Object.assign(status, patch, { updatedAt: new Date().toISOString() });
  return getAgentStatus();
}
