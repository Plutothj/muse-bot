export type ThreadStatus = 'idle' | 'running' | 'waiting';

export type ThreadRecord = {
  id: string;
  title: string;
  isMain: boolean;
  status: ThreadStatus;
  updatedAt: string;
};

export type ChatRole = 'user' | 'assistant' | 'system';
export type ChatMessageStatus = 'streaming' | 'done' | 'error' | 'queued';

export type ChatMessageRecord = {
  id: string;
  threadId: string;
  role: ChatRole;
  parts: unknown[];
  seq: number;
  status: ChatMessageStatus;
  createdAt: string;
};

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';
export type ApprovalScope = 'once' | 'task' | 'always';

export type ApprovalRecord = {
  id: string;
  threadId: string;
  actionType: string;
  payload: Record<string, unknown>;
  scope: ApprovalScope;
  status: ApprovalStatus;
  createdAt: string;
  resolvedAt?: string | null;
};

export type IdeaStatus = 'active' | 'dismissed' | 'executed';

export type IdeaRecord = {
  id: string;
  title: string;
  description: string;
  category: 'daily' | 'productivity' | 'finance' | 'health' | 'shopping';
  isDaily: boolean;
  contextHint?: string;
  promptToRun: string;
  status: IdeaStatus;
  createdAt: string;
};

export type GoalStatus = 'active' | 'needs_input' | 'completed';

export type GoalStep = { id: string; text: string; done: boolean };

export type GoalRecord = {
  id: string;
  title: string;
  progress: number;
  status: GoalStatus;
  scheduleLabel?: string;
  steps: GoalStep[];
  linkedArtifactIds?: string[];
  updatedAt: string;
};

export type FeedRecord = {
  id: string;
  title: string;
  editionLabel: string;
  summaryBullets: string[];
  isRead: boolean;
  createdAt: string;
};

export type ArtifactType = 'interactive_web' | 'spreadsheet' | 'document' | 'pdf' | 'media';

export type ArtifactRecord = {
  id: string;
  title: string;
  type: ArtifactType;
  summary: string;
  htmlContent?: string;
  fileUrl?: string;
  goalId?: string;
  updatedAt: string;
};

export type WorkflowTrigger =
  | { type: 'cron'; cronExpr: string; humanLabel: string }
  | { type: 'context_event'; eventType: string; condition?: string; humanLabel: string }
  | { type: 'manual'; humanLabel: string };

export type WorkflowStepDef = {
  stepId: string;
  label: string;
  agentOrTool: string;
  requiresApproval?: boolean;
  prompt?: string;
};

export type WorkflowOutputSurface = 'feed' | 'chat_proactive' | 'artifact';

export type WorkflowDefinition = {
  trigger: WorkflowTrigger;
  steps: WorkflowStepDef[];
  outputSurface: WorkflowOutputSurface;
};

export type WorkflowStatus = 'success' | 'failed' | 'waiting_approval' | 'running' | 'cancelled';

export type WorkflowRecord = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  trigger: WorkflowTrigger;
  steps: WorkflowStepDef[];
  outputSurface: WorkflowOutputSurface;
  lastRunAt?: string;
  lastRunStatus?: WorkflowStatus;
  nextRunAt?: string;
  timezone?: string;
  createdAt: string;
  updatedAt: string;
};

export type WorkflowRunRecord = {
  id: string;
  workflowId: string;
  status: WorkflowStatus;
  logs: Array<{ at: string; stepId?: string; message: string; level: 'info' | 'error' }>;
  outputRef?: string;
  startedAt: string;
  finishedAt?: string;
};
