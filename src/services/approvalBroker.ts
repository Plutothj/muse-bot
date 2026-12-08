import { randomUUID } from 'node:crypto';

import type { ApprovalScope } from '../types/spaces.js';

/**
 * In-process bridge between a tool that needs a human decision and the HTTP
 * call that delivers it.
 *
 * The tool awaits `createApproval()`; the mobile client renders the card and
 * POSTs `/v1/approvals/:id/resolve`, which resolves the promise. Nothing is
 * polled and the tool simply never continues until a decision lands — that is
 * the guarantee that keeps write-actions behind the approval UI.
 */
type Resolver = {
  resolve: (value: ApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type ApprovalDecision = {
  status: 'approved' | 'rejected' | 'expired';
  scope: ApprovalScope;
};

const pending = new Map<string, Resolver>();

export const DEFAULT_APPROVAL_TIMEOUT_MS = Number(process.env.APPROVAL_TIMEOUT_MS ?? 10 * 60 * 1000);

/**
 * Registers an approval id and returns a promise that settles on decision or
 * timeout. Timed-out approvals resolve as `expired`, never as approved.
 */
export function waitForApproval(
  approvalId: string,
  timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
): Promise<ApprovalDecision> {
  return new Promise<ApprovalDecision>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(approvalId);
      resolve({ status: 'expired', scope: 'once' });
    }, timeoutMs);
    // Timers must not hold the process open.
    timer.unref?.();
    pending.set(approvalId, { resolve, timer });
  });
}

/** Resolves a waiting tool. Returns false when nobody was listening. */
export function settleApproval(approvalId: string, status: 'approved' | 'rejected', scope: ApprovalScope): boolean {
  const entry = pending.get(approvalId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pending.delete(approvalId);
  entry.resolve({ status, scope });
  return true;
}

/** Rejects every waiter on shutdown so streams can close cleanly. */
export function cancelAllApprovals(): void {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer);
    entry.resolve({ status: 'rejected', scope: 'once' });
    pending.delete(id);
  }
}

export function pendingApprovalCount(): number {
  return pending.size;
}

export function newApprovalId(): string {
  return `approval-${randomUUID()}`;
}
