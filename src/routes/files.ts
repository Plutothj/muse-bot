import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { Hono } from 'hono'
import type { HonoBindings, HonoVariables } from '@mastra/hono'

import {
  getObjectBytes,
  getObjectStream,
  objectStorageEnabled,
  putObject,
} from '../storage/object-store.js'
import { upsertArtifact } from '../storage/spaces.js'
import { ingestUploadedText } from '../mastra/knowledge.js'
import type { ArtifactRecord, ArtifactType } from '../types/spaces.js'

/**
 * File serving and uploads.
 *
 * Split out of `app.ts`, which had grown into a 380-line entry point holding
 * route bodies, MinIO plumbing and sandbox mirroring side by side. The entry
 * file now only wires routers together and boots.
 *
 * Two path families exist and both are exercised by the phone:
 *   - `/files/*`  — reads straight out of the AIO sandbox workspace
 *   - `/uploads*` — versioned uploads, object storage preferred, sandbox as the
 *                   fallback when object storage is not configured
 */

const sandboxBase = process.env.AIO_SANDBOX_URL ?? 'http://localhost:8080'
const sandboxKey = process.env.AIO_SANDBOX_API_KEY
const workspaceRoot = process.env.AIO_SANDBOX_WORKSPACE ?? '/home/gem/workspace'
const maxUploadBytes = Number(process.env.MAX_UPLOAD_MB ?? 25) * 1024 * 1024

const INLINE_TYPES: Record<string, string> = {
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  // Images must be served with a real image MIME type: the chat pipeline uses
  // the response header to decide whether an attachment can enter the model as
  // an image part. `application/octet-stream` made every screenshot look like a
  // generic file.
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  pdf: 'application/pdf',
}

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

function inferMimeType(filename: string, rawType?: string | null): string {
  const clean = (rawType ?? '').split(';')[0].trim().toLowerCase()
  if (clean && clean !== 'application/octet-stream') return clean
  const ext = filename.split('.').pop()?.toLowerCase() ?? ''
  return INLINE_TYPES[ext] ?? (clean || 'application/octet-stream')
}

function inferArtifactType(extension: string, contentType: string): ArtifactType {
  if (extension === 'pdf' || contentType === 'application/pdf') return 'pdf'
  if (['csv', 'xls', 'xlsx'].includes(extension)) return 'spreadsheet'
  if (
    contentType.startsWith('image/') ||
    contentType.startsWith('audio/') ||
    contentType.startsWith('video/')
  ) {
    return 'media'
  }
  return 'document'
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${bytes} B`
}

async function writeMeta(fileId: string, meta: FileMeta): Promise<void> {
  await putObject(
    `uploads/${fileId}/meta.json`,
    new TextEncoder().encode(JSON.stringify(meta)),
    'application/json',
  )
}

async function readMeta(fileId: string): Promise<FileMeta | null> {
  const bytes = await getObjectBytes(`uploads/${fileId}/meta.json`)
  if (!bytes) return null
  return JSON.parse(new TextDecoder().decode(bytes)) as FileMeta
}

/**
 * Direct server-side read for `/uploads/:fileId` so internal callers (e.g.
 * multimodal chat) never self-fetch over public Nginx/HTTPS URLs.
 */
export async function readUploadBytes(
  fileId: string,
): Promise<{ bytes: Uint8Array; contentType: string; name: string } | null> {
  if (!objectStorageEnabled) return null
  const meta = await readMeta(fileId)
  if (!meta || meta.versions.length === 0) return null
  const latest = meta.versions[meta.versions.length - 1]
  const bytes = await getObjectBytes(latest.key)
  if (!bytes) return null
  return {
    bytes,
    contentType: inferMimeType(meta.name, latest.contentType),
    name: meta.name,
  }
}

/** Direct server-side read for `/files/*` out of the AIO sandbox workspace. */
export async function readSandboxFileBytes(
  relative: string,
): Promise<{ bytes: Uint8Array; contentType: string; name: string } | null> {
  const filePath = posix.normalize(posix.join(workspaceRoot, decodeURIComponent(relative)))
  if (!filePath.startsWith(`${workspaceRoot}/`)) return null
  const url = new URL('/v1/file/download', sandboxBase)
  url.searchParams.set('path', filePath)
  const upstream = await fetch(url, {
    headers: sandboxKey ? { 'X-AIO-API-Key': sandboxKey } : {},
    signal: AbortSignal.timeout(10_000),
  })
  if (!upstream.ok) return null
  const name = posix.basename(filePath)
  return {
    bytes: new Uint8Array(await upstream.arrayBuffer()),
    contentType: inferMimeType(name, upstream.headers.get('content-type')),
    name,
  }
}

/**
 * Mirrors an upload into the sandbox workspace.
 *
 * The agent's file tools operate on the sandbox filesystem, so a file that only
 * exists in object storage is invisible to them. A failed mirror is logged and
 * not fatal: the download path still works through `/uploads/:id`.
 */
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

const files = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>()

files.get('/files/*', async (c) => {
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
  const contentType = download
    ? 'application/octet-stream'
    : INLINE_TYPES[extension] ?? 'application/octet-stream'

  c.header('Content-Type', contentType)
  c.header('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${filename}"`)
  return c.body(await upstream.arrayBuffer())
})

files.post('/uploads', async (c) => {
  const form = await c.req.formData()
  const file = form.get('file')
  if (!(file instanceof File)) return c.json({ error: 'file field is required' }, 400)
  if (file.size > maxUploadBytes) return c.json({ error: 'file too large' }, 413)

  const rawDisplayName = String(form.get('name') || file.name || 'upload.bin').trim() || 'upload.bin'
  const displayName = posix.basename(rawDisplayName)
  const name = safeName(displayName)
  const fileId = randomUUID()
  const contentType = inferMimeType(displayName, file.type)
  if (contentType.startsWith('image/') && !objectStorageEnabled) {
    return c.json({ error: '图片持久存储未配置，请配置 MinIO/S3 后重试' }, 503)
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  const key = `uploads/${fileId}/v1`

  let storage = 'sandbox'
  if (objectStorageEnabled) {
    await putObject(key, bytes, contentType)
    await writeMeta(fileId, {
      name: displayName,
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

  // Text files are also indexed so the agent can answer from their contents
  // without a separate "read this file" turn.
  const extension = displayName.split('.').pop()?.toLowerCase() ?? ''
  const isText =
    contentType.startsWith('text/') || ['md', 'markdown', 'txt', 'csv', 'json'].includes(extension)
  let indexed = false
  if (isText) {
    try {
      await ingestUploadedText(fileId, displayName, new TextDecoder().decode(bytes))
      indexed = true
    } catch (error) {
      console.warn('[upload] knowledge ingest failed', error)
    }
  }

  // Always hand back the API path: /uploads/:id proxies the object, so the
  // device never needs network access to MinIO itself.
  const url = objectStorageEnabled ? `/uploads/${fileId}` : `/files/uploads/${fileId}/v1/${name}`

  const addToLibraryRaw = String(form.get('addToLibrary') ?? '').toLowerCase()
  let artifact: ArtifactRecord | undefined
  if (addToLibraryRaw === '1' || addToLibraryRaw === 'true') {
    const sizeLabel = formatByteSize(bytes.byteLength)
    artifact = await upsertArtifact({
      id: `doc-${fileId}`,
      title: displayName,
      type: inferArtifactType(extension, contentType),
      summary: indexed
        ? `已上传文档 · ${sizeLabel} · 已建立个人知识索引`
        : `已上传文件 · ${sizeLabel}`,
      fileUrl: url,
    })
  }

  return c.json({ fileId, name: displayName, version: 1, url, sandboxPath, storage, indexed, artifact })
})

files.get('/uploads/:fileId', async (c) => {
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
  c.header('Cache-Control', 'private, no-cache')
  c.header('Vary', 'Authorization')
  c.header(
    'Content-Disposition',
    `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(meta.name)}"`,
  )
  if (object.contentLength) c.header('Content-Length', String(object.contentLength))
  return c.body(object.body)
})

files.get('/uploads/:fileId/versions', async (c) => {
  if (!objectStorageEnabled) return c.json({ error: 'object storage is not configured' }, 400)
  const meta = await readMeta(c.req.param('fileId'))
  if (!meta) return c.json({ error: 'file not found' }, 404)
  return c.json({ fileId: c.req.param('fileId'), name: meta.name, versions: meta.versions })
})

export default files
