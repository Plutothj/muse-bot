import type { ApprovalRecord } from '../types/spaces.js';

/**
 * Classifies an approval as high-risk.
 *
 * A high-risk approval is one where a wrong tap is unrecoverable or reaches
 * another person: sending an SMS, placing a call, replying to someone else's
 * notification, deleting a shared calendar entry, or moving money.
 *
 * Three signals, because the model supplies the classification itself and no
 * single field is reliable:
 *   1. `riskLevel === 'high'` — the explicit judgement;
 *   2. `actionType === 'payment'` — always high, whatever the model said;
 *   3. the device tool name appearing in the details — the model can call
 *      `request_user_approval` with `actionType: 'other'` for an SMS, and the
 *      only trace left is the text it wrote.
 *
 * Erring toward "high" is deliberate: the cost of treating a medium action as
 * high is one extra confirmation; the cost of the reverse is a message already
 * sent to a real person.
 */
const HIGH_RISK_TOOLS = [
  'device.send_sms',
  'device.place_call',
  'device.reply_notification',
  'device.calendar_delete_event',
];

/**
 * Action types that are high-risk on their own.
 *
 * `send_sms` / `place_call` must not rely on the model putting the tool name in
 * `details`: an approval created with only an actionType would otherwise be
 * downgradeable to a standing grant.
 */
const HIGH_RISK_ACTION_TYPES = new Set([
  'payment',
  'send_sms',
  'place_call',
  'reply_notification',
  'calendar_delete_event',
  'calendar_delete',
]);

export function isHighRiskApproval(approval: {
  actionType?: string;
  payload?: Record<string, unknown> | null;
}): boolean {
  const payload = (approval.payload ?? {}) as {
    riskLevel?: unknown;
    details?: Array<{ label?: unknown; value?: unknown }>;
  };

  if (payload.riskLevel === 'high') return true;
  if (approval.actionType && HIGH_RISK_ACTION_TYPES.has(approval.actionType)) return true;

  const haystack = (payload.details ?? [])
    .map((detail) => `${detail?.label ?? ''} ${detail?.value ?? ''}`)
    .join(' ')
    .toLowerCase();
  return HIGH_RISK_TOOLS.some((tool) => haystack.includes(tool));
}

/**
 * Scopes a high-risk approval may offer.
 *
 * "Always allow" is meaningless for these: the grant outlives the exact call it
 * was given for, so the next SMS to a different person would go out without a
 * card. Enforced here as the single source of truth, so the card the user sees
 * and the value the server accepts cannot disagree.
 */
export const HIGH_RISK_SCOPES = ['once'] as const;

/** Drops standing-grant scopes when the action is high risk. */
export function sanitiseScopes(
  approval: { actionType?: string; payload?: Record<string, unknown> | null },
  scopes: readonly string[] | undefined,
): string[] {
  if (!isHighRiskApproval(approval)) return [...(scopes ?? ['once', 'task', 'always'])];
  // Keep only what HIGH_RISK_SCOPES allows, but never return an empty list: the
  // card still needs one selectable value.
  const allowed = scopes?.filter((scope) => (HIGH_RISK_SCOPES as readonly string[]).includes(scope));
  return allowed && allowed.length > 0 ? allowed : ['once'];
}

/** Convenience for a stored row. */
export function isHighRiskRecord(record: Pick<ApprovalRecord, 'actionType' | 'payload'>): boolean {
  return isHighRiskApproval(record);
}
