import { eq } from 'drizzle-orm';

import { db } from '../db/index.js';
import { userSettings } from '../db/schema.js';
import type { ProactivityLevel } from '../types/context.js';

/**
 * Proactivity + quiet-hours settings. The mobile settings screen toggles these,
 * and the proactive engine reads them before every delivery decision.
 */
const DEFAULT_QUIET_HOURS = { enabled: true, start: '23:00', end: '07:30' };

export type ProactivitySettings = {
  level: ProactivityLevel;
  quietHours: { enabled: boolean; start: string; end: string };
  shadowMode: boolean;
  updatedAt: string;
};

export async function readProactivity(userId = 'owner'): Promise<ProactivitySettings> {
  const rows = await db.select().from(userSettings).where(eq(userSettings.userId, userId));

  const row = rows[0];
  if (!row) {
    return {
      level: 'balanced',
      quietHours: DEFAULT_QUIET_HOURS,
      shadowMode: false,
      updatedAt: new Date(0).toISOString(),
    };
  }

  return {
    level: row.proactivity as ProactivityLevel,
    quietHours: { ...DEFAULT_QUIET_HOURS, ...row.quietHours },
    shadowMode: Boolean(row.shadowMode),
    updatedAt: row.updatedAt,
  };
}

export async function writeProactivity(
  userId: string,
  level: ProactivityLevel,
  quietHoursPatch?: { enabled?: boolean; start?: string; end?: string },
  shadowModePatch?: boolean,
): Promise<ProactivitySettings> {
  const current = await readProactivity(userId);
  const updatedAt = new Date().toISOString();
  const quietHours = {
    ...current.quietHours,
    ...(quietHoursPatch?.enabled !== undefined ? { enabled: quietHoursPatch.enabled } : {}),
    ...(quietHoursPatch?.start ? { start: quietHoursPatch.start } : {}),
    ...(quietHoursPatch?.end ? { end: quietHoursPatch.end } : {}),
  };
  const shadowMode = shadowModePatch !== undefined ? shadowModePatch : current.shadowMode;

  await db
    .insert(userSettings)
    .values({ userId, proactivity: level, quietHours, shadowMode, updatedAt })
    .onConflictDoUpdate({
      target: userSettings.userId,
      set: { proactivity: level, quietHours, shadowMode, updatedAt },
    });

  return { level, quietHours, shadowMode, updatedAt };
}

// ---------------------------------------------------------------------------
// Connectors
// ---------------------------------------------------------------------------

export type ConnectorSwitch = { read: boolean; write: boolean };
export type ConnectorMap = Record<string, ConnectorSwitch>;

/**
 * Defaults for the connectors the settings screen shows. Kept server-side so a
 * fresh install and a reinstalled app agree on what "connected" means.
 */
const DEFAULT_CONNECTORS: ConnectorMap = {
  gmail: { read: true, write: false },
  calendar: { read: true, write: true },
  notion: { read: true, write: false },
  drive: { read: true, write: false },
  health: { read: false, write: false },
};

export async function readConnectors(userId = 'owner'): Promise<ConnectorMap> {
  const rows = await db.select().from(userSettings).where(eq(userSettings.userId, userId));
  const stored = rows[0]?.connectors ?? {};
  return { ...DEFAULT_CONNECTORS, ...stored };
}

/**
 * Merges a single connector patch.
 *
 * Write implies read: a connector that may send but not read is not a coherent
 * state the agent can act on, so enabling write also enables read.
 */
export async function writeConnector(
  userId: string,
  connectorId: string,
  patch: Partial<ConnectorSwitch>,
): Promise<ConnectorMap> {
  const current = await readConnectors(userId);
  const existing = current[connectorId] ?? { read: false, write: false };
  const next: ConnectorSwitch = {
    read: patch.read ?? existing.read,
    write: patch.write ?? existing.write,
  };
  if (next.write) next.read = true;

  const connectors: ConnectorMap = { ...current, [connectorId]: next };
  const updatedAt = new Date().toISOString();

  await db
    .insert(userSettings)
    .values({
      userId,
      proactivity: 'balanced',
      quietHours: DEFAULT_QUIET_HOURS,
      connectors,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: userSettings.userId,
      set: { connectors, updatedAt },
    });

  return connectors;
}
