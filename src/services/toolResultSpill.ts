import { posix } from 'node:path';

/**
 * Spills oversized tool output to the AIO sandbox workspace.
 *
 * The truncated prompt keeps a pointer ("full content written to file"), and the
 * agent can re-read the file if it genuinely needs the rest. This is what keeps
 * one huge web page from permanently occupying the context.
 */
const sandboxBase = process.env.AIO_SANDBOX_URL ?? 'http://localhost:8080';
const sandboxKey = process.env.AIO_SANDBOX_API_KEY;
const workspaceRoot = process.env.AIO_SANDBOX_WORKSPACE ?? '/home/gem/workspace';
const SPILL_DIR = `${workspaceRoot}/.muse/tool-results`;

export async function spillToolResult(entry: {
  toolCallId: string;
  toolName: string;
  body: string;
}): Promise<string | null> {
  // Keep the filename filesystem-safe and unique per call.
  const safeTool = entry.toolName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40) || 'tool';
  const safeId = entry.toolCallId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40) || crypto.randomUUID();
  const path = posix.join(SPILL_DIR, `${safeTool}-${safeId}.txt`);

  const response = await fetch(new URL('/v1/file/write', sandboxBase), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sandboxKey ? { 'X-AIO-API-Key': sandboxKey } : {}),
    },
    body: JSON.stringify({
      file: path,
      content: Buffer.from(entry.body, 'utf8').toString('base64'),
      encoding: 'base64',
    }),
  });

  if (!response.ok) {
    console.warn(`[toolResultSpill] write failed (${response.status}) for ${path}`);
    return null;
  }
  return path;
}
