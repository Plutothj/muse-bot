import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';

import { resolveUpdatesPublicBase } from '../services/updatesManifest.js';

/**
 * Self-hosted Expo Updates endpoint (protocol v1).
 *
 * The phone checks `GET /updates` with `expo-platform` and
 * `expo-runtime-version`; this returns the manifest published for that runtime
 * version, and `/updates/files/*` serves the Hermes bundle and assets next to
 * it. Publishing is done by `muse-app/scripts/publish-update.mjs`, which stages
 * `manifest-<runtime>.json` + `files/` under `MUSE_UPDATES_DIR`.
 *
 * The route is intentionally unauthenticated: `expo-updates` fetches it before
 * the app (and its bearer token) exists. Nothing sensitive lives here — the
 * bundle is the same JS that ships inside the APK, and manifests are public.
 */

const updates = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

const UPDATES_DIR =
  process.env.MUSE_UPDATES_DIR?.trim() || path.resolve(process.cwd(), 'updates');
const PUBLIC_BASE = (process.env.MUSE_UPDATES_PUBLIC_BASE?.trim() || '').replace(/\/+$/, '');

const CONTENT_TYPES: Record<string, string> = {
  hbc: 'application/javascript',
  js: 'application/javascript',
  json: 'application/json; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
};

function contentTypeFor(file: string): string {
  const ext = path.extname(file).slice(1).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/** Absolute base for manifest file URLs, honouring proxy headers. */
function publicBase(c: {
  req: { url: string; header: (name: string) => string | undefined };
}): string {
  return resolveUpdatesPublicBase({
    configuredBase: PUBLIC_BASE,
    forwardedProto: c.req.header('x-forwarded-proto'),
    forwardedHost: c.req.header('x-forwarded-host'),
    requestUrl: c.req.url,
  });
}

updates.get('/', async (c) => {
  const platform = c.req.header('expo-platform');
  if (platform !== 'android') {
    return c.json({ error: 'unsupported platform' }, 404);
  }
  const runtimeVersion = c.req.header('expo-runtime-version');
  if (!runtimeVersion) {
    return c.json({ error: 'missing expo-runtime-version' }, 400);
  }

  const safeRuntime = runtimeVersion.replace(/[^A-Za-z0-9._-]/g, '_');
  const manifestPath = path.join(UPDATES_DIR, `manifest-${safeRuntime}.json`);
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(raw.replace(/\{origin\}/g, publicBase(c)));
    c.header('expo-protocol-version', '1');
    c.header('expo-sfv-version', '0');
    c.header('cache-control', 'no-cache');
    return c.json(manifest);
  } catch {
    return c.json({ error: 'no update published for this runtime version' }, 404);
  }
});

// Named regex param: an anonymous `/files/*` exposes no `param('*')` value in
// Hono 4, while `:file{.+}` keeps the nested path intact.
updates.get('/files/:file{.+}', async (c) => {
  const relative = c.req.param('file') ?? '';
  if (!relative) {
    return c.json({ error: 'missing file' }, 404);
  }
  const root = path.resolve(UPDATES_DIR, 'files');
  const target = path.resolve(root, relative);
  // Path traversal guard: the resolved target must stay inside the files root.
  if (target !== root && !target.startsWith(root + path.sep)) {
    return c.json({ error: 'invalid path' }, 400);
  }

  try {
    const stat = await fs.stat(target);
    if (!stat.isFile()) {
      return c.json({ error: 'not found' }, 404);
    }
    const stream = Readable.toWeb(createReadStream(target)) as unknown as ReadableStream;
    return new Response(stream, {
      headers: {
        'content-type': contentTypeFor(target),
        'content-length': String(stat.size),
        // File names are content-hashed by `expo export`; a new publish writes
        // new names, so a long cache never serves stale code.
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
  } catch {
    return c.json({ error: 'not found' }, 404);
  }
});

export default updates;
