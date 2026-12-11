import { describe, expect, it } from 'vitest';

import { computeWorldFingerprint } from '../../src/services/atomicContextBuilder.js';
import { applyBrainPolicyGuardrails } from '../../src/services/proactiveBrainRunner.js';
import type { ProactiveBrainDecision } from '../../src/mastra/agents/proactive-brain.js';

function decision(patch: Partial<ProactiveBrainDecision>): ProactiveBrainDecision {
  return {
    action: 'notify_user',
    urgency: 'low',
    confidence: 0.5,
    dedupTopic: 'checkin_sleep_today',
    cooldownHours: 6,
    expiresInMinutes: 180,
    reasoning: 'test',
    ...patch,
  } as ProactiveBrainDecision;
}

const base = {
  contextBlockedReason: null,
  draftApprovalsExhausted: false,
  topicInCooldown: false,
  isManualProbe: false,
};

describe('patrol checkin guardrails', () => {
  it('does not downgrade a low-confidence checkin opener in balanced mode', () => {
    const out = applyBrainPolicyGuardrails({ decision: decision({}), level: 'balanced', ...base });
    expect(out.effectiveAction).toBe('notify_user');
  });

  it('still downgrades a non-checkin low-confidence interruption to feed', () => {
    const out = applyBrainPolicyGuardrails({
      decision: decision({ dedupTopic: 'rain_today' }),
      level: 'balanced',
      ...base,
    });
    expect(out).toMatchObject({ effectiveAction: 'write_feed', guardrailNote: 'downgraded_low_confidence_feed' });
  });

  it('keeps cooldown and context blocks on checkins', () => {
    expect(
      applyBrainPolicyGuardrails({ decision: decision({}), level: 'balanced', ...base, topicInCooldown: true }),
    ).toMatchObject({ effectiveAction: 'silent', guardrailNote: 'deduped_topic' });
    expect(
      applyBrainPolicyGuardrails({
        decision: decision({}),
        level: 'balanced',
        ...base,
        contextBlockedReason: 'quiet_hours',
      }),
    ).toMatchObject({ effectiveAction: 'defer_until_free' });
  });

  it('does not let checkins through in urgent_only mode', () => {
    const out = applyBrainPolicyGuardrails({
      decision: decision({ confidence: 0.95 }),
      level: 'urgent_only',
      ...base,
    });
    expect(out).toMatchObject({ effectiveAction: 'write_feed', guardrailNote: 'downgraded_urgent_only' });
  });
});

describe('patrol fingerprint bucket', () => {
  const input = { snapshot: null, goalSummaryHash: '', ideaCount: 0 };

  it('differs across patrol hour buckets even with a static world', () => {
    const morning = computeWorldFingerprint({ ...input, patrolBucket: 'patrol:2026-12-11:9:silence1' });
    const midday = computeWorldFingerprint({ ...input, patrolBucket: 'patrol:2026-12-11:11:silence1' });
    expect(midday).not.toBe(morning);
  });

  it('is stable within the same patrol bucket', () => {
    const a = computeWorldFingerprint({ ...input, patrolBucket: 'patrol:2026-12-11:9:silence1' });
    const b = computeWorldFingerprint({ ...input, patrolBucket: 'patrol:2026-12-11:9:silence1' });
    expect(b).toBe(a);
  });
});
