import { describe, expect, it } from 'vitest';

import { apiJson } from './helpers/client.js';

describe('Proactive gate and memory surfaces', () => {
  it('silences a non-critical event during quiet hours instead of buzzing', async () => {
    const { status, body } = await apiJson<{
      decision?: { tier?: number; suppressed?: boolean; reason?: string };
      settings?: { quietHours?: { enabled?: boolean } };
    }>('/v1/test/proactive/decide', {
      method: 'POST',
      body: JSON.stringify({
        nowIso: '2026-12-09T23:30:00+08:00',
        event: {
          eventId: `evt-e2e-quiet-${Date.now()}`,
          type: 'input.clipboard_detected',
          occurredAt: '2026-12-09T23:30:00+08:00',
          payload: { match: 'SF1234567890' },
          snapshotDelta: {},
        },
      }),
    });

    expect(status).toBe(200);
    expect(body.decision?.suppressed).toBe(true);
    expect(body.decision?.tier).toBe(1);
    expect(body.decision?.reason).toBe('context_quiet_hours');
  });

  it('exposes the profile facts the drawer reads for the display name', async () => {
    const profile = await apiJson<{ fields?: unknown[]; filled?: unknown[] }>('/v1/memory/profile');
    expect(profile.status).toBe(200);
    expect(Array.isArray(profile.body.fields ?? profile.body.filled)).toBe(true);

    const facts = await apiJson<{ items?: Array<{ factKey?: string; content?: string }> }>(
      '/v1/memory/facts',
    );
    expect(facts.status).toBe(200);
    expect(Array.isArray(facts.body.items)).toBe(true);
  });
});
