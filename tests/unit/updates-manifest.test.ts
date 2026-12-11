import { describe, expect, it } from 'vitest';

import { resolveUpdatesPublicBase } from '../../src/services/updatesManifest.js';

describe('resolveUpdatesPublicBase', () => {
  it('prefers an explicitly configured base', () => {
    expect(
      resolveUpdatesPublicBase({
        configuredBase: 'https://updates.example.com/',
        forwardedProto: 'http',
        requestUrl: 'http://internal:3000/updates',
      }),
    ).toBe('https://updates.example.com');
  });

  it('uses the reverse proxy protocol and host', () => {
    expect(
      resolveUpdatesPublicBase({
        forwardedProto: 'https',
        forwardedHost: 'api.puwei-itech.com',
        requestUrl: 'http://app:3000/updates',
      }),
    ).toBe('https://api.puwei-itech.com');
  });

  it('defaults public hosts to https when the proxy sends no protocol', () => {
    expect(
      resolveUpdatesPublicBase({
        requestUrl: 'http://api.puwei-itech.com/updates',
      }),
    ).toBe('https://api.puwei-itech.com');
  });

  it('keeps http for local development hosts', () => {
    expect(
      resolveUpdatesPublicBase({
        requestUrl: 'http://localhost:3000/updates',
      }),
    ).toBe('http://localhost:3000');
    expect(
      resolveUpdatesPublicBase({
        requestUrl: 'http://127.0.0.1:3000/updates',
      }),
    ).toBe('http://127.0.0.1:3000');
  });

  it('reads the first value from comma-separated proxy headers', () => {
    expect(
      resolveUpdatesPublicBase({
        forwardedProto: 'https, http',
        forwardedHost: 'api.puwei-itech.com, app',
        requestUrl: 'http://app:3000/updates',
      }),
    ).toBe('https://api.puwei-itech.com');
  });
});
