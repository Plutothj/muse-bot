import { randomUUID } from 'node:crypto';

import { notifyAll } from '../storage/events.js';
import { setServerPusher, type ServerPushEvent } from '../services/serverPush.js';

/**
 * Bidirectional device channel.
 *
 * The phone keeps one WebSocket open (the app's foreground service does this in
 * production). Cloud tools call `invokeDeviceTool()` which parks a promise keyed
 * by `callId`, sends the request down the socket, and resolves when the phone
 * answers with a `tool_result` frame. That turns "call an Android capability"
 * into an ordinary awaitable for the agent.
 *
 * Only the primary device receives automation calls: two phones reacting to one
 * screen action would fight over the UI.
 */

export type DeviceToolCallRequest = {
  callId: string;
  tool: string;
  args: Record<string, unknown>;
  /** The native layer refuses to run a sensitive tool without this bit. */
  requiresUserConfirm: boolean;
  /**
   * The cloud already obtained the user's approval for this exact call.
   * The phone must execute it instead of raising a second approval card.
   */
  preApproved?: boolean;
  expiresAt: string;
};

export type DeviceToolResult = {
  ok: boolean;
  result?: unknown;
  error?: string;
};

type DeviceSocket = {
  id: string;
  userId: string;
  deviceId: string;
  platform: string;
  ws: WebSocketLike;
  isPrimary: boolean;
  connectedAt: number;
  lastSeenAt: number;
};

/** The subset of the `ws` WebSocket we rely on, so tests can inject fakes. */
export type WebSocketLike = {
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  readyState: number;
};

type PendingCall = {
  resolve: (value: DeviceToolResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  deviceId: string;
};

const sockets = new Map<string, DeviceSocket>();
const pendingCalls = new Map<string, PendingCall>();

/**
 * Comms dry run (test only).
 *
 * When enabled through `/v1/test/comms-dry-run`, SMS and call dispatch still
 * passes every approval and number-screening check, but the final frame never
 * reaches the phone. E2E runs can assert the whole chain without messaging a
 * real person.
 */
let commsDryRun = false;

export function setCommsDryRun(enabled: boolean): void {
  commsDryRun = Boolean(enabled);
}

export function isCommsDryRun(): boolean {
  return commsDryRun;
}

/** Serializes screen-driving automation so parallel agents cannot fight. */
let screenQueue: Promise<unknown> = Promise.resolve();
const SCREEN_TOOLS = new Set(['device.android_phone_use']);

export const DEVICE_TIMEOUT_MS = Number(process.env.DEVICE_TOOL_TIMEOUT_MS ?? 25_000);

export function registerDeviceSocket(input: {
  userId?: string;
  deviceId: string;
  platform?: string;
  ws: WebSocketLike;
}): DeviceSocket {
  const existing = sockets.get(input.deviceId);
  // A reconnect replaces the old socket: the stale one is already dead.
  if (existing) {
    try {
      existing.ws.close(4000, 'replaced by newer connection');
    } catch {
      // Already closed.
    }
  }
  const hasPrimary = [...sockets.values()].some((socket) => socket.isPrimary && socket.deviceId !== input.deviceId);
  const socket: DeviceSocket = {
    id: randomUUID(),
    userId: input.userId ?? 'owner',
    deviceId: input.deviceId,
    platform: input.platform ?? 'android',
    ws: input.ws,
    isPrimary: !hasPrimary,
    connectedAt: Date.now(),
    lastSeenAt: Date.now(),
  };
  sockets.set(input.deviceId, socket);
  console.log(`[deviceHub] ${socket.deviceId} connected (primary=${socket.isPrimary})`);
  send(socket, { type: 'hello', deviceId: socket.deviceId, isPrimary: socket.isPrimary, serverTime: new Date().toISOString() });
  return socket;
}

export function unregisterDeviceSocket(deviceId: string): void {
  const socket = sockets.get(deviceId);
  if (!socket) return;
  sockets.delete(deviceId);
  console.log(`[deviceHub] ${deviceId} disconnected`);
  // Fail fast for anything that was mid-flight on this device.
  for (const [callId, pending] of pendingCalls) {
    if (pending.deviceId !== deviceId) continue;
    clearTimeout(pending.timer);
    pendingCalls.delete(callId);
    pending.reject(new Error('device disconnected before answering'));
  }
  if (socket.isPrimary) {
    const next = [...sockets.values()][0];
    if (next) {
      next.isPrimary = true;
      send(next, { type: 'primary_assigned', deviceId: next.deviceId });
    }
  }
}

export function setPrimaryDevice(deviceId: string): boolean {
  const target = sockets.get(deviceId);
  if (!target) return false;
  for (const socket of sockets.values()) socket.isPrimary = socket === target;
  send(target, { type: 'primary_assigned', deviceId });
  return true;
}

export function listConnectedDevices(): Array<{
  deviceId: string;
  platform: string;
  isPrimary: boolean;
  connectedAt: string;
  lastSeenAt: string;
}> {
  return [...sockets.values()].map((socket) => ({
    deviceId: socket.deviceId,
    platform: socket.platform,
    isPrimary: socket.isPrimary,
    connectedAt: new Date(socket.connectedAt).toISOString(),
    lastSeenAt: new Date(socket.lastSeenAt).toISOString(),
  }));
}

export function primaryDeviceId(): string | null {
  return [...sockets.values()].find((socket) => socket.isPrimary)?.deviceId ?? null;
}

function send(socket: DeviceSocket, payload: unknown): boolean {
  try {
    socket.ws.send(JSON.stringify(payload));
    return true;
  } catch (error) {
    console.warn(`[deviceHub] send to ${socket.deviceId} failed`, error);
    return false;
  }
}

/** Handles one downlink text frame from a phone. */
export function handleDeviceFrame(deviceId: string, raw: string): void {
  const socket = sockets.get(deviceId);
  if (socket) socket.lastSeenAt = Date.now();
  if (raw === 'ping') {
    if (socket) send(socket, { type: 'pong' });
    return;
  }
  if (raw === 'pong') return;

  let frame: { type?: string; callId?: string; ok?: boolean; result?: unknown; error?: string };
  try {
    frame = JSON.parse(raw);
  } catch {
    return;
  }

  if (frame.type === 'tool_result' && frame.callId) {
    settleCall(frame.callId, {
      ok: Boolean(frame.ok),
      result: frame.result,
      error: frame.error,
    });
    return;
  }

  if (frame.type === 'hello' && socket) {
    socket.lastSeenAt = Date.now();
  }
}

function settleCall(callId: string, result: DeviceToolResult): void {
  const pending = pendingCalls.get(callId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingCalls.delete(callId);
  pending.resolve(result);
}

/**
 * Sends a tool call to the primary phone and waits for its answer.
 * Throws when no primary device is online so the agent can tell the user.
 */
export async function invokeDeviceTool(
  call: Omit<DeviceToolCallRequest, 'callId' | 'expiresAt' | 'preApproved'> & {
    callId?: string;
    timeoutMs?: number;
    preApproved?: boolean;
  },
): Promise<DeviceToolResult> {
  if (commsDryRun && (call.tool === 'device.send_sms' || call.tool === 'device.place_call')) {
    return {
      ok: true,
      result: {
        message: `[dry-run] ${call.tool} 已通过审批校验，未发送至运营商`,
        data: { dryRun: true, tool: call.tool, args: call.args },
      },
    };
  }

  const device = [...sockets.values()].find((socket) => socket.isPrimary);
  if (!device) {
    throw new Error('device_offline: 没有在线的主设备，无法调用手机能力');
  }

  const run = () => {
    const callId = call.callId ?? `call-${randomUUID()}`;
    const timeoutMs =
      call.timeoutMs ?? (SCREEN_TOOLS.has(call.tool) ? Math.max(DEVICE_TIMEOUT_MS, 60_000) : DEVICE_TIMEOUT_MS);
    const request: DeviceToolCallRequest = {
      callId,
      tool: call.tool,
      args: call.args,
      requiresUserConfirm: call.requiresUserConfirm,
      preApproved: call.preApproved ?? false,
      expiresAt: new Date(Date.now() + timeoutMs).toISOString(),
    };

    return new Promise<DeviceToolResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCalls.delete(callId);
        reject(new Error(`device_timeout: ${call.tool} 在 ${timeoutMs}ms 内没有返回`));
      }, timeoutMs);
      timer.unref?.();
      pendingCalls.set(callId, { resolve, reject, timer, deviceId: device.deviceId });
      if (!send(device, request)) {
        clearTimeout(timer);
        pendingCalls.delete(callId);
        reject(new Error('device_send_failed'));
      }
    });
  };

  if (!SCREEN_TOOLS.has(call.tool)) return run();

  // Queue screen automation: every call waits for the previous one.
  const queued = screenQueue.then(run, run);
  screenQueue = queued.catch(() => undefined);
  return queued;
}

/** Broadcasts a generic Muse event to every connected socket. */
export function broadcastServerEvent(event: ServerPushEvent): number {
  const frame = JSON.stringify({ type: 'muse_event', event });
  let delivered = 0;
  for (const socket of sockets.values()) {
    try {
      socket.ws.send(frame);
      delivered += 1;
    } catch {
      // Counted as not delivered; onclose will clean up.
    }
  }
  return delivered;
}

/**
 * Delivers an event to the app, preferring the live socket and falling back to
 * Expo push (which may be unavailable in mainland China without FCM, hence the
 * always-on WebSocket as the primary path).
 *
 * The fallback carries the notification envelope as push `data` so the phone can
 * route it to the right channel and deep link. Without that the banner opened
 * the app at whatever screen was last active.
 */
export async function deliverToUser(
  event: ServerPushEvent,
  fallback: {
    title: string;
    body: string;
    /** Sent as Expo push `data`; the client reads `notification` from it. */
    data?: Record<string, unknown>;
    identifier?: string;
  },
): Promise<{ delivered: number; pushed: boolean }> {
  const delivered = broadcastServerEvent(event);
  if (delivered > 0) return { delivered, pushed: false };
  try {
    const result = await notifyAll(fallback.title, fallback.body, {
      event: event.type,
      ...(fallback.identifier ? { identifier: fallback.identifier } : {}),
      ...(fallback.data ?? {}),
    });
    return { delivered: 0, pushed: result.sent > 0 };
  } catch (error) {
    console.warn('[deviceHub] push fallback failed', error);
    return { delivered: 0, pushed: false };
  }
}

// The push registry lets other services fan out without importing the hub.
setServerPusher(broadcastServerEvent);

export function connectedDeviceCount(): number {
  return sockets.size;
}
