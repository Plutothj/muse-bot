/**
 * Absolute base for Expo Updates manifest file URLs.
 *
 * The container is reached over plain HTTP behind nginx, so `request.url`
 * alone yields `http://api.example.com` — Android 9+ blocks cleartext and
 * expo-updates then silently fails. Honour the reverse proxy headers, and
 * default public hosts to HTTPS while keeping local development on HTTP.
 */
export type UpdatesPublicBaseInput = {
  /** Explicit override, e.g. MUSE_UPDATES_PUBLIC_BASE. */
  configuredBase?: string | null;
  /** Raw `x-forwarded-proto` header, possibly a comma-separated list. */
  forwardedProto?: string | null;
  /** Raw `x-forwarded-host` header, possibly a comma-separated list. */
  forwardedHost?: string | null;
  /** The request URL as seen by the app server. */
  requestUrl: string;
};

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function firstHeaderValue(value: string | null | undefined): string | undefined {
  const first = value?.split(',')[0]?.trim();
  return first || undefined;
}

export function resolveUpdatesPublicBase(input: UpdatesPublicBaseInput): string {
  const configured = (input.configuredBase ?? '').trim().replace(/\/+$/, '');
  if (configured) return configured;

  const url = new URL(input.requestUrl);
  const host = firstHeaderValue(input.forwardedHost) ?? url.host;
  const proto = firstHeaderValue(input.forwardedProto)?.toLowerCase();

  // A proxy-provided scheme is authoritative; otherwise public hosts are
  // HTTPS-only (the manifest is fetched by a release app) and local hosts keep
  // whatever scheme the dev server used.
  const protocol =
    proto === 'https' || proto === 'http' ? `${proto}:` : LOCAL_HOST.test(host) ? url.protocol : 'https:';

  return `${protocol}//${host}`;
}
