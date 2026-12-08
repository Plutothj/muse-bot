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
  updatedAt: string;
};

export async function readProactivity(userId = 'owner'): Promise<ProactivitySettings> {
  const rows = await db.select().from(userSettings).where(eq(userSettings.userId, userId));

  const row = rows[0];
  if (!row) {
    return {
      level: 'balanced',
      quietHours: DEFAULT_QUIET_HOURS,
      updatedAt: new Date(0).toISOString(),
    };
  }

  return {
    level: row.proactivity as ProactivityLevel,
    quietHours: { ...DEFAULT_QUIET_HOURS, ...row.quietHours },
    updatedAt: row.updatedAt,
  };
}

export async function writeProactivity(
  userId: string,
  level: ProactivityLevel,
  quietHoursPatch?: { enabled?: boolean; start?: string; end?: string },
): Promise<ProactivitySettings> {
  const current = await readProactivity(userId);
  const updatedAt = new Date().toISOString();
  const quietHours = {
    ...current.quietHours,
    ...(quietHoursPatch?.enabled !== undefined ? { enabled: quietHoursPatch.enabled } : {}),
    ...(quietHoursPatch?.start ? { start: quietHoursPatch.start } : {}),
    ...(quietHoursPatch?.end ? { end: quietHoursPatch.end } : {}),
  };

  await db
    .insert(userSettings)
    .values({ userId, proactivity: level, quietHours, updatedAt })
    .onConflictDoUpdate({
      target: userSettings.userId,
      set: { proactivity: level, quietHours, updatedAt },
    });

  return { level, quietHours, updatedAt };
}
