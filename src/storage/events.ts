import { and, desc, eq } from 'drizzle-orm';

import { db } from '../db/index.js';
import { deviceTokens, liveSnapshots, notificationEvents } from '../db/schema.js';

// Tables are created in schema.ts at boot; this module only reads/writes.

export async function registerDevice(token: string, platform: string): Promise<void> {
  await db
    .insert(deviceTokens)
    .values({ token, platform, createdAt: new Date().toISOString() })
    .onConflictDoUpdate({ target: deviceTokens.token, set: { platform } });
}

export async function listDevices(): Promise<Array<{ token: string; platform: string }>> {
  const rows = await db.select({ token: deviceTokens.token, platform: deviceTokens.platform }).from(deviceTokens);
  return rows.map((row) => ({ token: row.token, platform: row.platform }));
}

export async function recordEvent(input: {
  kind: string;
  reference: string;
  title: string;
  body: string;
}): Promise<void> {
  await db.insert(notificationEvents).values({
    kind: input.kind,
    reference: input.reference,
    title: input.title,
    body: input.body,
    createdAt: new Date().toISOString(),
  });
}

export type ExpoPushOptions = {
  channelId?: string;
  categoryId?: string;
  priority?: 'default' | 'normal' | 'high';
  sound?: 'default' | null;
};

function inferPushOptions(data?: Record<string, unknown>): ExpoPushOptions {
  const kind = typeof data?.kind === 'string' ? data.kind : typeof data?.event === 'string' ? data.event : '';
  if (kind === 'approval' || kind === 'approval_request') {
    const highRisk = data?.riskLevel === 'high';
    const isProactiveDraft = data?.proactiveOrigin === true;
    return {
      channelId: isProactiveDraft ? 'muse_proactive_v2_system' : 'muse_approval_system',
      categoryId: highRisk ? 'APPROVAL_HIGH_RISK' : 'APPROVAL_CATEGORY',
      priority: isProactiveDraft ? 'default' : 'high',
      sound: 'default',
    };
  }
  if (kind === 'chat_reply' || kind === 'chat_reply_ready') {
    return {
      channelId: 'muse_chat_system',
      priority: 'high',
      sound: 'default',
    };
  }
  return {
    channelId: 'muse_proactive_v2_system',
    categoryId: 'PROACTIVE_CATEGORY',
    priority: 'default',
    sound: 'default',
  };
}

export async function sendExpoPush(
  token: string,
  title: string,
  body: string,
  data?: Record<string, unknown>,
  options?: ExpoPushOptions,
): Promise<boolean> {
  const resolved = { ...inferPushOptions(data), ...(options ?? {}) };
  const response = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to: token,
      title,
      body,
      data: data ?? {},
      channelId: resolved.channelId,
      categoryId: resolved.categoryId,
      priority: resolved.priority,
      sound: resolved.sound,
    }),
  });
  return response.ok;
}

export async function notifyAll(
  title: string,
  body: string,
  data?: Record<string, unknown>,
  options?: ExpoPushOptions,
): Promise<{ sent: number }> {
  const devices = await listDevices();
  let sent = 0;
  for (const device of devices) {
    if (await sendExpoPush(device.token, title, body, data, options)) sent += 1;
  }
  await recordEvent({ kind: 'push', reference: 'broadcast', title, body });
  return { sent };
}

/** Latest notification-ish events, used by the activity console fallback. */
export async function listRecentEvents(limit = 50) {
  const rows = await db
    .select()
    .from(notificationEvents)
    .orderBy(desc(notificationEvents.createdAt))
    .limit(Math.min(Math.max(limit, 1), 200));
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    reference: row.reference,
    title: row.title,
    body: row.body,
    createdAt: row.createdAt,
  }));
}

// ---------------------------------------------------------------------------
// Live snapshot persistence
// ---------------------------------------------------------------------------

export async function readSnapshot(userId = 'owner'): Promise<Record<string, unknown> | null> {
  const rows = await db
    .select({ snapshot: liveSnapshots.snapshot })
    .from(liveSnapshots)
    .where(eq(liveSnapshots.userId, userId));
  return rows[0]?.snapshot ?? null;
}

export async function writeSnapshot(
  snapshot: Record<string, unknown>,
  userId = 'owner',
): Promise<void> {
  const updatedAt = new Date().toISOString();
  await db
    .insert(liveSnapshots)
    .values({ userId, snapshot, updatedAt })
    .onConflictDoUpdate({
      target: liveSnapshots.userId,
      set: { snapshot, updatedAt },
    });
}

export { and, eq };
