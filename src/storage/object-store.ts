import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

const endpoint = process.env.S3_ENDPOINT
const bucket = process.env.S3_BUCKET
const accessKeyId = process.env.S3_ACCESS_KEY_ID
const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY
const region = process.env.S3_REGION ?? 'auto'

export const objectStorageEnabled = Boolean(endpoint && bucket && accessKeyId && secretAccessKey)

const client = objectStorageEnabled
  ? new S3Client({
      endpoint: endpoint!,
      region,
      credentials: { accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey! },
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
    })
  : null

export async function putObject(key: string, body: Uint8Array, contentType: string): Promise<void> {
  if (!client || !bucket) throw new Error('Object storage is not configured')
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  )
}

export async function getObjectBytes(key: string): Promise<Uint8Array | null> {
  if (!client || !bucket) throw new Error('Object storage is not configured')
  const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
  if (!response.Body) return null
  return new Uint8Array(await response.Body.transformToByteArray())
}

export async function getSignedDownloadUrl(key: string, filename?: string, expiresIn = 900): Promise<string> {
  if (!client || !bucket) throw new Error('Object storage is not configured')
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ResponseContentDisposition: filename ? `attachment; filename="${filename}"` : undefined,
    }),
    { expiresIn },
  )
}

export async function deleteObject(key: string): Promise<void> {
  if (!client || !bucket) throw new Error('Object storage is not configured')
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
}
