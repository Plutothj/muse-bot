export type AuditActionType =
  | 'calendar_upsert'
  | 'memory_update'
  | 'artifact_edit'
  | 'expense_tag'
  | 'goal_step'
  | 'feed_write'
  | 'external_send'
  | 'payment'
  // Outbound comms. Logged for traceability, never reversible: once a message
  // is delivered or a call connects there is nothing to undo.
  | 'sms_sent'
  | 'call_placed';

export type AuditLogEntry = {
  id: string;
  runId: string;
  actionType: AuditActionType;
  summary: string;
  isReversible: boolean;
  beforeSnapshot: Record<string, unknown> | null;
  afterSnapshot: Record<string, unknown> | null;
  rollbackStatus: 'none' | 'rolled_back' | 'expired';
  createdAt: string;
  rolledBackAt?: string;
};

export type RollbackResult =
  | { ok: true; status: number; message: string; rolledBackAt: string }
  | { ok: false; status: number; error: string };

export type UserSkillStatus = 'candidate' | 'active' | 'disabled';

export type UserSkill = {
  id: string;
  slug: string;
  slashCommand: string;
  name: string;
  description: string;
  triggerHints: string[];
  instructionsMd: string;
  requiredTools: string[];
  status: UserSkillStatus;
  version: number;
  usageCount: number;
  updatedAt: string;
};

export type ExecutionTrace = {
  id: string;
  threadId: string;
  intentSummary: string;
  toolSequence: string[];
  stepCount: number;
  hadUserCorrection: boolean;
  createdAt: string;
};
