import type { LiveContextSnapshot } from '../types/context.js';
import type { AgentStatusSnapshot } from './agentStatus.js';

/**
 * Push channel abstraction shared by the WS hub and the proactive engine.
 *
 * Kept as a registry rather than an import so the engine never depends on the
 * WebSocket module (and tests can inject a stub).
 */
export type ServerPushEvent =
  | { type: 'thread_message'; threadId: string; messageId: string; parts: unknown[]; createdAt: string }
  | { type: 'approval_request'; approvalId: string; threadId: string; payload: Record<string, unknown> }
  | { type: 'approval_resolved'; approvalId: string; status: 'approved' | 'rejected' }
  | { type: 'context_snapshot'; snapshot: Partial<LiveContextSnapshot> }
  | { type: 'progress'; threadId: string; text: string }
  | { type: 'agent_status'; status: AgentStatusSnapshot }
  | { type: 'workflow_run'; workflowId: string; runId: string; status: string; logs?: unknown[] };

type Pusher = (event: ServerPushEvent) => number;

let pusher: Pusher = () => 0;

/** Wired by the WS hub at boot. Returns how many sockets accepted the event. */
export function setServerPusher(next: Pusher): void {
  pusher = next;
}

/** Broadcasts to every live client; callers fall back to push when the count is 0. */
export function pushToClients(event: ServerPushEvent): number {
  try {
    return pusher(event);
  } catch (error) {
    console.warn('[push] delivery failed', error);
    return 0;
  }
}
