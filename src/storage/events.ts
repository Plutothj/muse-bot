import { createClient } from '@libsql/client';

const dbUrl = process.env.EVENTS_DB_URL ?? process.env.KNOWLEDGE_DB_URL ?? 'file:./knowledge.db';
const client = createClient({ url: dbUrl });

await client.execute(`
  CREATE TABLE IF NOT EXISTS device_tokens (
    token TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`);

await client.execute(`
  CREATE TABLE IF NOT EXISTS notification_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    reference TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`);

export async function registerDevice(token: string, platform: string): Promise<void> {
  await client.execute({
    sql: `INSERT INTO device_tokens (token, platform, created_at) VALUES (?, ?, ?)
          ON CONFLICT(token) DO UPDATE SET platform = excluded.platform`,
    args: [token, platform, new Date().toISOString()],
  });
}

export async function listDevices(): Promise<Array<{ token: string; platform: string }>> {
  const result = await client.execute('SELECT token, platform FROM device_tokens');
  return result.rows.map((row) => ({
    token: String(row.token),
    platform: String(row.platform),
  }));
}

export async function recordEvent(input: {
  kind: string;
  reference: string;
  title: string;
  body: string;
}): Promise<void> {
  await client.execute({
    sql: `INSERT INTO notification_events (kind, reference, title, body, created_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [input.kind, input.reference, input.title, input.body, new Date().toISOString()],
  });
}

export async function sendExpoPush(
  token: string,
  title: string,
  body: string,
  data?: Record<string, unknown>,
): Promise<boolean> {
  const response = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: token, title, body, data: data ?? {} }),
  });
  return response.ok;
}

export async function notifyAll(
  title: string,
  body: string,
  data?: Record<string, unknown>,
): Promise<{ sent: number }> {
  const devices = await listDevices();
  let sent = 0;
  for (const device of devices) {
    if (await sendExpoPush(device.token, title, body, data)) sent += 1;
  }
  await recordEvent({ kind: 'push', reference: 'broadcast', title, body });
  return { sent };
}
