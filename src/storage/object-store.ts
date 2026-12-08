import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
  CreateBucketCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Object storage (MinIO).
 *
 * MinIO speaks the S3 API, so this stays on the AWS SDK and only needs the right
 * endpoint and path-style addressing. MinIO is the intended backend; the same
 * code still works against any S3-compatible store (TOS, R2, real S3) because
 * nothing here is MinIO-specific beyond the defaults.
 *
 * Config precedence: `MINIO_*` wins, `S3_*` is accepted for compatibility with
 * existing deployments.
 */
const endpoint = process.env.MINIO_ENDPOINT ?? process.env.S3_ENDPOINT ?? '';
const bucket = process.env.MINIO_BUCKET ?? process.env.S3_BUCKET ?? '';
const accessKeyId = process.env.MINIO_ROOT_USER ?? process.env.S3_ACCESS_KEY_ID ?? '';
const secretAccessKey = process.env.MINIO_ROOT_PASSWORD ?? process.env.S3_SECRET_ACCESS_KEY ?? '';
const region = process.env.MINIO_REGION ?? process.env.S3_REGION ?? 'us-east-1';

/**
 * Path-style is required for MinIO on a custom endpoint: virtual-host style
 * would turn `minio:9000` into `bucket.minio:9000`, which does not resolve.
 * The env var exists only for S3-compatible providers that demand it otherwise.
 */
const forcePathStyle = process.env.MINIO_FORCE_PATH_STYLE !== 'false';

/** Public base for links the client fetches directly (optional). */
const publicBase = process.env.MINIO_PUBLIC_URL ?? '';

export const objectStorageEnabled = Boolean(endpoint && bucket && accessKeyId && secretAccessKey);
export const objectStorageBackend = objectStorageEnabled ? 'minio' : 'none';

const client = objectStorageEnabled
  ? new S3Client({
      endpoint,
      region,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle,
    })
  : null;

/**
 * Creates the bucket when it is missing.
 *
 * A fresh MinIO volume has no buckets, and an upload failing with NoSuchBucket
 * looks like a credentials problem, so this runs once at boot and stays quiet
 * when the bucket already exists.
 */
export async function ensureBucket(): Promise<void> {
  if (!client || !bucket) return;

  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    console.log(`[storage] MinIO bucket "${bucket}" ready at ${endpoint}`);
    return;
  } catch {
    // Fall through to creation: missing bucket or no access to HeadBucket.
  }

  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    console.log(`[storage] created MinIO bucket "${bucket}"`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Racing processes can both try to create it; that is not a failure.
    if (/BucketAlreadyOwnedByYou|BucketAlreadyExists/i.test(message)) {
      console.log(`[storage] bucket "${bucket}" already exists`);
      return;
    }
    console.warn(`[storage] could not ensure bucket "${bucket}": ${message}`);
  }
}

export async function putObject(key: string, body: Uint8Array, contentType: string): Promise<void> {
  if (!client || !bucket) throw new Error('Object storage is not configured');
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

export async function getObjectBytes(key: string): Promise<Uint8Array | null> {
  if (!client || !bucket) throw new Error('Object storage is not configured');
  const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!response.Body) return null;
  return new Uint8Array(await response.Body.transformToByteArray());
}

/**
 * Streams an object for proxying.
 *
 * Signed URLs only work if the client can reach the storage endpoint, which is
 * not true when MinIO runs on a private Docker network and the phone is on the
 * internet. Streaming through the API keeps downloads working in both cases.
 */
export async function getObjectStream(key: string): Promise<{
  body: ReadableStream;
  contentType?: string;
  contentLength?: number;
} | null> {
  if (!client || !bucket) throw new Error('Object storage is not configured');

  const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!response.Body) return null;

  return {
    body: response.Body.transformToWebStream() as ReadableStream,
    contentType: response.ContentType,
    contentLength: response.ContentLength,
  };
}

export async function getSignedDownloadUrl(
  key: string,
  filename?: string,
  expiresIn = 900,
): Promise<string> {
  if (!client || !bucket) throw new Error('Object storage is not configured');
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ResponseContentDisposition: filename ? `attachment; filename="${filename}"` : undefined,
    }),
    { expiresIn },
  );
}

/**
 * A URL the device can actually open.
 *
 * Prefers `MINIO_PUBLIC_URL` (e.g. a reverse-proxied hostname) and only falls
 * back to the internal signed URL, which is unusable from outside the network.
 */
export async function getPublicObjectUrl(
  key: string,
  filename?: string,
  expiresIn = 900,
): Promise<string> {
  if (publicBase) {
    const trimmed = publicBase.replace(/\/$/, '');
    const encoded = key.split('/').map(encodeURIComponent).join('/');
    return `${trimmed}/${bucket}/${encoded}`;
  }
  return getSignedDownloadUrl(key, filename, expiresIn);
}

export async function deleteObject(key: string): Promise<void> {
  if (!client || !bucket) throw new Error('Object storage is not configured');
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

/** Storage health, surfaced by /health for deployment checks. */
export async function storageHealth(): Promise<{
  enabled: boolean;
  backend: string;
  bucket: string;
  reachable: boolean;
}> {
  if (!client || !bucket) {
    return { enabled: false, backend: objectStorageBackend, bucket, reachable: false };
  }
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return { enabled: true, backend: 'minio', bucket, reachable: true };
  } catch {
    return { enabled: true, backend: 'minio', bucket, reachable: false };
  }
}
