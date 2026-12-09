import { describe, expect, it } from 'vitest';

import { apiJson } from './helpers/client.js';

describe('Location precision and WGS-84 address resolution', () => {
  it('injects an exact snapshot and keeps the coordinates', async () => {
    const { status, body } = await apiJson<{
      snapshot: { location?: { precision?: string; lat?: number; lng?: number; city?: string } };
    }>('/v1/test/snapshot', {
      method: 'POST',
      body: JSON.stringify({
        location: { precision: 'exact', lat: 39.9929, lng: 116.4732, city: '北京' },
      }),
    });

    expect(status).toBe(200);
    expect(body.snapshot.location?.precision).toBe('exact');
    expect(body.snapshot.location?.lat).toBeCloseTo(39.9929, 4);
  });

  it('resolves WGS-84 coordinates to a Beijing address without a false "no permission"', async () => {
    const { status, body } = await apiJson<{
      found?: boolean;
      city?: string;
      address?: string;
      error?: string;
    }>('/v1/location/resolve?lat=39.9929&lng=116.4732&crs=wgs84');

    // 503 means the Amap web key is missing in this environment; surface the
    // server's reason instead of pretending the location stack passed.
    expect(status, body.error).toBe(200);
    expect(body.found).toBe(true);
    expect(body.city ?? '').toContain('北京');
  });
});
