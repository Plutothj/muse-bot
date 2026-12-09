import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { Hono } from 'hono'
import type { HonoBindings, HonoVariables } from '@mastra/hono'
import {
  ensureBucket,
  getObjectBytes,
  getObjectStream,
  getPublicObjectUrl,
  objectStorageEnabled,
  putObject,
  storageHealth,
} from './storage/object-store.js'
import { ingestUploadedText } from './mastra/knowledge.js'
import { listDevices, notifyAll, registerDevice } from './storage/events.js'
import { getAgentStatus, updateAgentStatus } from './services/agentStatus.js'
import { ingestContextEvents } from './services/contextIngest.js'
import { getLiveSnapshot, setLiveSnapshot } from './services/liveContext.js'
import { chatStreamHandler } from './services/chatStream.js'
import { ensureMainThread } from './storage/spaces.js'
import { initSchema } from './db/bootstrap.js'
import spaces from './routes/spaces.js'
import workflows from './routes/workflows.js'
import memory from './routes/memory.js'
import skills from './routes/skills.js'
import tools from './routes/tools.js'
import runtime from './routes/runtime.js'
import { createDeviceUpgrade } from './ws/routes.js'
import { listConnectedDevices, primaryDeviceId } from './ws/deviceHub.js'
import { startScheduler } from './services/cronScheduler.js'

// Schema + seed before any route can be hit.
await initSchema()
await ensureMainThread()
await ensureBucket()

const app = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>()

const sandboxBase = process.env.AIO_SANDBOX_URL ?? 'http://localhost:8080'
const sandboxKey = process.env.AIO_SANDBOX_API_KEY
const workspaceRoot = process.env.AIO_SANDBOX_WORKSPACE ?? '/home/gem/workspace'
const maxUploadBytes = Number(process.env.MAX_UPLOAD_MB ?? 25) * 1024 * 1024

const inlineTypes: Record<string, string> = {
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
}

const apiToken = process.env.BOT_API_TOKEN

app.get('/health', async (c) => {
  // Storage is a hard dependency for uploads, so surface it instead of
  // reporting a healthy service that silently rejects files.
  const storage = await storageHealth().catch(() => ({
    enabled: objectStorageEnabled,
    backend: 'unknown',
    bucket: '',
    reachable: false,
  }))
  return c.json({ status: 'ok', storage })
})

const devOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:8081,http://localhost:19006,http://localhost:8082')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)

app.use('*', async (c, next) => {
  const origin = c.req.header('Origin')
  if (origin && devOrigins.includes(origin)) {
    c.header('Access-Control-Allow-Origin', origin)
    c.header('Vary', 'Origin')
    c.header('Access-Control-Allow-Credentials', 'true')
  }
  if (c.req.method === 'OPTIONS') {
    c.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS')
    c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-AIO-API-Key')
    c.header('Access-Control-Max-Age', '86400')
    return c.body(null, 204)
  }
  return next()
})

app.use('/api/*', async (c, next) => {
  if (!apiToken) return next()
  if (c.req.header('Authorization') === `Bearer ${apiToken}`) return next()
  return c.json({ error: 'Unauthorized' }, 401)
})

app.use('/v1/*', async (c, next) => {
  if (!apiToken) return next()
  if (c.req.header('Authorization') === `Bearer ${apiToken}`) return next()
  return c.json({ error: 'Unauthorized' }, 401)
})

app.use('/files/*', async (c, next) => {
  if (!apiToken) return next()
  if (c.req.header('Authorization') === `Bearer ${apiToken}`) return next()
  if (c.req.query('token') === apiToken) return next()
  return c.json({ error: 'Unauthorized' }, 401)
})

const requireToken = async (c: any, next: () => Promise<void>) => {
  if (!apiToken) return next()
  if (c.req.header('Authorization') === `Bearer ${apiToken}`) return next()
  if (c.req.query('token') === apiToken) return next()
  return c.json({ error: 'Unauthorized' }, 401)
}

app.use('/uploads', requireToken)
app.use('/uploads/*', requireToken)

app.get('/', (c) => {
  return c.text('Hello Hono!')
})

app.get('/files/*', async (c) => {
  const relative = decodeURIComponent(c.req.path.slice('/files/'.length))
  const filePath = posix.normalize(posix.join(workspaceRoot, relative))
  if (!filePath.startsWith(`${workspaceRoot}/`)) {
    return c.json({ error: 'Path is outside the sandbox workspace' }, 400)
  }

  const url = new URL('/v1/file/download', sandboxBase)
  url.searchParams.set('path', filePath)

  const upstream = await fetch(url, {
    headers: sandboxKey ? { 'X-AIO-API-Key': sandboxKey } : {},
  })
  if (!upstream.ok) {
    return c.json({ error: `Sandbox file error: ${upstream.status}` }, upstream.status as 404)
  }

  const filename = posix.basename(filePath)
  const download = c.req.query('download') === '1'
  const extension = filename.split('.').pop()?.toLowerCase() ?? ''
  const contentType = download ? 'application/octet-stream' : inlineTypes[extension] ?? 'application/octet-stream'

  c.header('Content-Type', contentType)
  c.header('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${filename}"`)
  return c.body(await upstream.arrayBuffer())
})

type FileVersion = {
  version: number
  key: string
  contentType: string
  size: number
  createdAt: string
}

type FileMeta = {
  name: string
  versions: FileVersion[]
}

function safeName(name: string): string {
  return posix.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'upload.bin'
}

async function writeMeta(fileId: string, meta: FileMeta): Promise<void> {
  await putObject(`uploads/${fileId}/meta.json`, new TextEncoder().encode(JSON.stringify(meta)), 'application/json')
}

async function readMeta(fileId: string): Promise<FileMeta | null> {
  const bytes = await getObjectBytes(`uploads/${fileId}/meta.json`)
  if (!bytes) return null
  return JSON.parse(new TextDecoder().decode(bytes)) as FileMeta
}

async function mirrorToSandbox(relative: string, bytes: Uint8Array): Promise<string> {
  const path = `${workspaceRoot}/uploads/${relative}`
  const response = await fetch(new URL('/v1/file/write', sandboxBase), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sandboxKey ? { 'X-AIO-API-Key': sandboxKey } : {}),
    },
    body: JSON.stringify({
      file: path,
      content: Buffer.from(bytes).toString('base64'),
      encoding: 'base64',
    }),
  })
  if (!response.ok) throw new Error(`sandbox write failed: ${response.status}`)
  return path
}

app.post('/uploads', async (c) => {
  const form = await c.req.formData()
  const file = form.get('file')
  if (!(file instanceof File)) return c.json({ error: 'file field is required' }, 400)
  if (file.size > maxUploadBytes) return c.json({ error: 'file too large' }, 413)

  const name = safeName(file.name || 'upload.bin')
  const fileId = randomUUID()
  const contentType = file.type || 'application/octet-stream'
  const bytes = new Uint8Array(await file.arrayBuffer())
  const key = `uploads/${fileId}/v1`

  let storage = 'sandbox'
  if (objectStorageEnabled) {
    await putObject(key, bytes, contentType)
    await writeMeta(fileId, {
      name,
      versions: [
        {
          version: 1,
          key,
          contentType,
          size: bytes.byteLength,
          createdAt: new Date().toISOString(),
        },
      ],
    })
    storage = 'minio'
  }

  let sandboxPath: string | null = null
  try {
    sandboxPath = await mirrorToSandbox(`${fileId}/v1/${name}`, bytes)
  } catch (error) {
    console.warn('[upload] sandbox mirror failed', error)
  }

  const extension = name.split('.').pop()?.toLowerCase() ?? ''
  const isText = contentType.startsWith('text/') || ['md', 'markdown', 'txt', 'csv', 'json'].includes(extension)
  if (isText) {
    try {
      await ingestUploadedText(fileId, name, new TextDecoder().decode(bytes))
    } catch (error) {
      console.warn('[upload] knowledge ingest failed', error)
    }
  }

  // Always hand back the API path: /uploads/:id proxies the object, so the
  // device never needs network access to MinIO itself.
  const url = objectStorageEnabled ? `/uploads/${fileId}` : `/files/uploads/${fileId}/v1/${name}`
  return c.json({ fileId, name, version: 1, url, sandboxPath, storage })
})

app.get('/uploads/:fileId', async (c) => {
  if (!objectStorageEnabled) return c.json({ error: 'object storage is not configured' }, 400)
  const meta = await readMeta(c.req.param('fileId'))
  if (!meta) return c.json({ error: 'file not found' }, 404)
  const latest = meta.versions[meta.versions.length - 1]
  const download = c.req.query('download') === '1'

  // Proxy the bytes rather than redirecting to MinIO. A signed URL points at
  // the internal endpoint (e.g. minio:9000), which the phone cannot resolve;
  // proxying also keeps the object private behind BOT_API_TOKEN.
  const object = await getObjectStream(latest.key)
  if (!object) return c.json({ error: 'object not found' }, 404)

  c.header('Content-Type', latest.contentType || 'application/octet-stream')
  c.header(
    'Content-Disposition',
    `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(meta.name)}"`,
  )
  if (object.contentLength) c.header('Content-Length', String(object.contentLength))
  return c.body(object.body)
})

app.get('/uploads/:fileId/versions', async (c) => {
  if (!objectStorageEnabled) return c.json({ error: 'object storage is not configured' }, 400)
  const meta = await readMeta(c.req.param('fileId'))
  if (!meta) return c.json({ error: 'file not found' }, 404)
  return c.json({ fileId: c.req.param('fileId'), name: meta.name, versions: meta.versions })
})

app.post('/devices', async (c) => {
  const body = await c.req.json<{ token?: string; platform?: string }>()
  if (!body.token) return c.json({ error: 'token is required' }, 400)
  await registerDevice(body.token, body.platform ?? 'unknown')
  return c.json({ ok: true })
})

app.get('/devices', async (c) => {
  return c.json({ devices: await listDevices() })
})

app.post('/notifications/test', async (c) => {
  return c.json(await notifyAll('Muse 测试通知', '主动通知链路已打通。', { source: 'test' }))
})

app.get('/v1/agent/status', (c) => c.json(getAgentStatus()))

app.post('/v1/context/events', async (c) => {
  const body = await c.req.json<{ events?: unknown[] }>()
  const events = Array.isArray(body.events) ? body.events : []
  const result = await ingestContextEvents(events as never)

  // Context-event triggers for user automations run after ingest so the
  // snapshot used by the workflow is already updated.
  const { triggerEventWorkflows } = await import('./services/cronScheduler.js')
  for (const event of events as Array<{ type?: string; payload?: Record<string, unknown> }>) {
    if (event?.type) void triggerEventWorkflows(event.type, event.payload ?? {})
  }

  return c.json({ ok: true, ...result })
})

app.get('/v1/context/snapshot', (c) => c.json(getLiveSnapshot() ?? {}))

/**
 * Snapshot push from the device.
 *
 * The app has always called `pushContextSnapshot()` on foreground and after a
 * sensor sync, but only the GET half of this route existed — every push 404'd
 * silently and the cloud kept serving whatever the very first seed contained.
 * That is why the agent reported a city and battery percentage that had not been
 * true for hours.
 */
app.post('/v1/context/snapshot', async (c) => {
  const body = await c.req
    .json<{ snapshot?: Record<string, unknown> }>()
    .catch(() => ({}) as { snapshot?: Record<string, unknown> })
  const snapshot = body.snapshot
  if (!snapshot || typeof snapshot !== 'object') {
    return c.json({ error: 'snapshot is required' }, 400)
  }
  setLiveSnapshot(snapshot as never)
  return c.json({ ok: true })
})

// Connected device diagnostics (WS hub, not Expo tokens).
app.get('/v1/devices/connected', (c) =>
  c.json({ devices: listConnectedDevices(), primaryDeviceId: primaryDeviceId() }),
)

app.post('/v1/chat/stream', chatStreamHandler)

// Debug override for the process-wide agent snapshot. Gated because any
// authenticated client could otherwise fake "waiting approval" in every UI.
if (process.env.MUSE_TEST_ENDPOINTS === '1') {
  app.post('/v1/agent/status', async (c) => {
    const body = await c.req.json<{
      state?: 'idle' | 'thinking' | 'working' | 'waiting_approval'
      statusText?: string
      activeTaskCount?: number
      pendingApprovalCount?: number
    }>()
    return c.json(updateAgentStatus(body))
  })
}

// Spaces, approvals, messages, workflows, memory and plans.
app.route('/v1', spaces)
app.route('/v1', workflows)
app.route('/v1/memory', memory)
app.route('/v1/skills', skills)
app.route('/v1', tools)
// Run control, usage budget and the audit/undo console share one router.
app.route('/v1', runtime)

// Opt-in diagnostics for end-to-end tests (never exposed in production).
if (process.env.MUSE_TEST_ENDPOINTS === '1') {
  const { default: testing } = await import('./routes/testing.js')
  app.route('/v1/test', testing)
}

// WebSocket upgrade for the device channel.
const { injectWebSocket } = createDeviceUpgrade(app)

// Background jobs (morning brief, evening recap, memory tidy, user workflows).
// A scheduling failure must never take the HTTP server down.
try {
  await startScheduler()
} catch (error) {
  console.warn('[cron] scheduler failed to start', error)
}

export { injectWebSocket }
export default app
