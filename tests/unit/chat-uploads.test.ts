import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'

const storage = vi.hoisted(() => ({ enabled: true, objects: new Map<string, Uint8Array>(), fail: false }))
vi.mock('../../src/storage/object-store.js', () => ({
  get objectStorageEnabled() { return storage.enabled },
  putObject: async (key: string, bytes: Uint8Array) => {
    if (storage.fail) throw new Error('storage unavailable')
    storage.objects.set(key, bytes)
  },
  getObjectBytes: async (key: string) => storage.objects.get(key) ?? null,
  getObjectStream: async (key: string) => {
    const bytes = storage.objects.get(key)
    return bytes ? { contentLength: bytes.byteLength, body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close() } }) } : null
  },
}))
vi.mock('../../src/storage/spaces.js', () => ({ upsertArtifact: vi.fn() }))
vi.mock('../../src/mastra/knowledge.js', () => ({ ingestUploadedText: vi.fn() }))
import files from '../../src/routes/files.js'

beforeEach(() => {
  storage.enabled = true
  storage.fail = false
  storage.objects.clear()
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })))
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

function upload() {
  const form = new FormData()
  form.set('file', new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'photo.png', { type: 'image/png' }))
  return files.request('/uploads', { method: 'POST', body: form })
}

it('stores image bytes and metadata before returning a durable private API reference', async () => {
  const uploaded = await upload()
  expect(uploaded.status).toBe(200)
  const result = z.object({ storage: z.literal('minio'), fileId: z.string(), url: z.string() }).parse(await uploaded.json())
  expect(result.url).toBe(`/uploads/${result.fileId}`)
  expect(storage.objects.has(`uploads/${result.fileId}/meta.json`)).toBe(true)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30 * 24 * 60 * 60 * 1000)
  vi.resetModules()
  const reopened = (await import('../../src/routes/files.js')).default
  const response = await reopened.request(result.url)
  expect(response.status).toBe(200)
  expect(response.headers.get('location')).toBeNull()
  expect(response.headers.get('cache-control')).toBe('private, no-cache')
  expect(response.headers.get('vary')).toBe('Authorization')
  expect(response.headers.get('content-type')).toBe('image/png')
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]))
})

it('does not falsely acknowledge a durable image upload when MinIO is missing or fails', async () => {
  storage.enabled = false
  const unavailable = await upload()
  expect(unavailable.status).toBe(503)
  expect(storage.objects.size).toBe(0)
  storage.enabled = true
  storage.fail = true
  expect((await upload()).status).toBe(500)
  expect(storage.objects.size).toBe(0)
})

it('returns a missing-file response instead of an expired redirect', async () => {
  expect((await files.request('/uploads/missing')).status).toBe(404)
})
