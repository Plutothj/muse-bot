import WebSocket from 'ws';

/**
 * HTTP + WS helpers for the protocol-level E2E suite.
 *
 * Defaults target the local dev server (`pnpm dev`, port 3000) with
 * `MUSE_TEST_ENDPOINTS=1`. Override with BASE / TOKEN when pointed elsewhere.
 */

export const BASE_URL = process.env.BASE ?? 'http://localhost:3000';
export const TOKEN = process.env.TOKEN ?? '';

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...extra,
  };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  return headers;
}

export async function apiJson<T = unknown>(
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: authHeaders((init?.headers as Record<string, string>) ?? {}),
  });
  const body = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, body };
}

/** Polls until `fn` returns a truthy value, then returns it. */
export async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  { timeoutMs = 10_000, intervalMs = 100 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

/**
 * Connects a virtual Android device to the device channel.
 *
 * It does not answer tool calls; it only records pushes, which is what the
 * banner/approval-card UI assertions need. The real phone remains primary if it
 * is connected, so this client never steals automation traffic.
 */
export function connectMockAndroidDevice(deviceId = `e2e-${Date.now()}`): Promise<{
  ws: WebSocket;
  received: any[];
  close: () => void;
}> {
  const wsUrl =
    BASE_URL.replace(/^http/, 'ws') +
    `/v1/ws?deviceId=${encodeURIComponent(deviceId)}` +
    (TOKEN ? `&token=${encodeURIComponent(TOKEN)}` : '');

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const received: any[] = [];
    const timer = setTimeout(() => reject(new Error('ws connect timeout')), 5000);

    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });

    ws.on('message', (raw) => {
      let message: any;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      received.push(message);
      // `hello` is sent after registration, so it is the safe point to start
      // pushing: a frame sent before this could race the socket map insert.
      if (message.type === 'hello') {
        clearTimeout(timer);
        resolve({ ws, received, close: () => ws.close() });
      }
    });
  });
}
