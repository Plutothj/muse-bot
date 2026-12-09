import { describe, expect, it } from 'vitest';

import { apiJson, connectMockAndroidDevice, waitFor } from './helpers/client.js';

describe('Push fan-out and comms dry-run', () => {
  it('broadcasts a server push to a connected device socket', async () => {
    const client = await connectMockAndroidDevice();
    const nonce = `ping-${Date.now()}`;
    try {
      const pushed = await apiJson<{ ok: boolean; delivered: number }>('/v1/test/push', {
        method: 'POST',
        body: JSON.stringify({ type: 'test_ping', nonce }),
      });

      expect(pushed.status).toBe(200);
      expect(pushed.body.delivered).toBeGreaterThanOrEqual(1);

      const frame = await waitFor(() =>
        Promise.resolve(
          client.received.find(
            (message) => message.type === 'muse_event' && message.event?.nonce === nonce,
          ),
        ),
      );
      expect(frame.event.nonce).toBe(nonce);
    } finally {
      client.close();
    }
  });

  it('dry-runs send_sms end to end without a phone', async () => {
    const enabled = await apiJson<{ commsDryRun: boolean }>('/v1/test/comms-dry-run', {
      method: 'POST',
      body: JSON.stringify({ enabled: true }),
    });
    expect(enabled.body.commsDryRun).toBe(true);

    try {
      const invoked = await apiJson<{
        ok?: boolean;
        result?: { message?: string; data?: { dryRun?: boolean; tool?: string } };
      }>('/v1/device-tools/invoke', {
        method: 'POST',
        body: JSON.stringify({
          tool: 'device.send_sms',
          args: { phoneNumber: '13800138000', body: 'Muse E2E dry run' },
          requiresUserConfirm: true,
        }),
      });

      expect(invoked.status).toBe(200);
      expect(invoked.body.ok).toBe(true);
      expect(invoked.body.result?.data?.dryRun).toBe(true);
      expect(invoked.body.result?.data?.tool).toBe('device.send_sms');
    } finally {
      await apiJson('/v1/test/comms-dry-run', {
        method: 'POST',
        body: JSON.stringify({ enabled: false }),
      });
    }
  });
});
