import { describe, expect, it } from 'vitest';

import { apiJson } from './helpers/client.js';

describe('Backend health & test-only snapshot injection', () => {
  it('GET /health reports a live server', async () => {
    const { status, body } = await apiJson<{ status?: string }>('/health');
    expect(status).toBe(200);
    expect(body.status).toBe('ok');
  });

  it('POST /v1/test/snapshot merges nested groups into the live snapshot', async () => {
    const { status, body } = await apiJson<{
      ok: boolean;
      snapshot: {
        location?: { precision?: string; lat?: number; lng?: number; city?: string };
        device?: { batteryLevel?: number; networkType?: string };
      };
    }>('/v1/test/snapshot', {
      method: 'POST',
      body: JSON.stringify({
        location: { precision: 'exact', lat: 39.9929, lng: 116.4732, city: '北京' },
        device: { batteryLevel: 0.42, networkType: 'wifi' },
      }),
    });

    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.snapshot.location?.lat).toBeCloseTo(39.9929, 4);
    expect(body.snapshot.location?.lng).toBeCloseTo(116.4732, 4);
    expect(body.snapshot.device?.batteryLevel).toBeCloseTo(0.42, 2);
  });
});
