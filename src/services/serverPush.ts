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
  | { type: 'approval_expired'; approvalId: string }
  | { type: 'context_snapshot'; snapshot: Partial<LiveContextSnapshot> }
  | { type: 'progress'; threadId: string; text: string }
  | { type: 'agent_status'; status: AgentStatusSnapshot }
  | { type: 'workflow_run'; workflowId: string; runId: string; status: string; logs?: unknown[] }
  /**
   * A chat turn finished while the app may not be streaming it any more.
   *
   * The SSE connection dies when Android backgrounds the app (or Doze kills
   * it), so the model keeps running but the phone has no idea the answer
   * exists. This event carries a notification-safe preview over the long-lived
   * device socket so the phone can raise a `muse_chat` banner exactly once.
   */
  | {
      type: 'chat_reply_ready';
      threadId: string;
      messageId: string;
      /** Plain text: markdown already stripped, safe for a notification body. */
      previewText: string;
      title: string;
      finishedAt: string;
    }
  /**
   * Unified notification envelope.
   *
   * The five widgets and every OS notification read from the same shape so the
   * client never has to infer a channel from the event type. `type` maps to the
   * seven notification classes in the app spec.
   */
  | {
      type: 'notification';
      notification: {
        type:
          | 'approval_request'
          | 'live_task_progress'
          | 'chat_reply'
          | 'proactive_notice'
          | 'briefing'
          | 'undo_receipt'
          | 'daemon';
        title: string;
        body: string;
        channelId?: string;
        deepLink?: string;
        actions?: Array<{ id: string; label: string; payload?: Record<string, unknown> }>;
        /** Same id replaces the previous notification instead of stacking. */
        identifier?: string;
        createdAt: string;
      };
    }
  | { type: 'places_updated'; updatedAt: string };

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
