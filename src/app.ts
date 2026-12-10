import { Hono } from 'hono'
import type { HonoBindings, HonoVariables } from '@mastra/hono'
import {
  ensureBucket,
  objectStorageEnabled,
  storageHealth,
} from './storage/object-store.js'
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
import files from './routes/files.js'
import models from './routes/models.js'
import updates from './routes/updates.js'
import { createDeviceUpgrade } from './ws/routes.js'
import { listConnectedDevices, primaryDeviceId } from './ws/deviceHub.js'
import { startScheduler } from './services/cronScheduler.js'

// Schema + seed before any route can be hit.
await initSchema()
await ensureMainThread()
await ensureBucket()

const app = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>()

const apiToken = process.env.BOT_API_TOKEN
const devOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:8081,http://localhost:19006,http://localhost:8082')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)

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

app.use('*', async (c, next) => {
  const origin = c.req.header('Origin')
  if (origin && devOrigins.includes(origin)) {
    c.header('Access-Control-Allow-Origin', origin)
    c.header('Vary', 'Origin')
    c.header('Access-Control-Allow-Credentials', 'true')
  }
  if (c.req.method === 'OPTIONS') {
    c.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS')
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
  // The WebSocket handler documents `?token=` for clients that cannot set an
  // Authorization header on an upgrade (browsers, some embedded runtimes).
  // Without this exception that documented path always died on this guard.
  if (c.req.path === '/v1/ws' && c.req.query('token') === apiToken) return next()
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

// File serving and versioned uploads live in their own router; they need the
// sandbox/object-store plumbing that used to bloat this entry file.
app.route('/', files)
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
  const body = await c.req.json<{ events?: unknown[]; snapshot?: Record<string, unknown> }>()
  if (body.snapshot && typeof body.snapshot === 'object') {
    setLiveSnapshot(body.snapshot as never)
  }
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
app.route('/v1', models)
// Self-hosted Expo Updates: public by design (the phone checks it before auth).
app.route('/updates', updates)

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
