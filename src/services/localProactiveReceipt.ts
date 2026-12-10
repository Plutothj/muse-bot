import { eq } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '../db/index.js';
import { proactiveBrainRuns, proactiveCooldowns, proactiveDailyBudget } from '../db/schema.js';

const receiptSchema = z.strictObject({
  version: z.literal(1), owner: z.literal('device'),
  outcome: z.enum(['silent', 'defer', 'feed', 'notify']),
  deliveryId: z.string().min(1).max(200),
  at: z.number().int().positive(),
  topic: z.string().regex(/^[a-z0-9_\u4e00-\u9fff-]{1,64}$/).optional(),
});

export function parseLocalProactiveReceipt(value: unknown, now = Date.now()) {
  const result = receiptSchema.safeParse(value);
  return result.success && result.data.at <= now + 60_000 ? result.data : null;
}

export async function acceptLocalProactiveReceipt(value: unknown): Promise<boolean> {
  const receipt = parseLocalProactiveReceipt(value);
  if (!receipt) return false;
  await db.transaction(async (transaction) => {
    const createdAt = new Date(receipt.at).toISOString();
    const inserted = await transaction.insert(proactiveBrainRuns).values({
      id: `device-${receipt.deliveryId}`, triggerKind: 'device.reasoning', triggerSummary: '端侧主动判断回执',
      inputFingerprint: receipt.deliveryId, toolsUsed: [], action: receipt.outcome,
      urgency: 'normal', confidence: 0, dedupTopic: receipt.topic,
      reasoning: '由设备执行；云端不重复投递', outcome: `device_${receipt.outcome}`,
      elapsedMs: 0, estimatedCostCny: 0, createdAt,
    }).onConflictDoNothing().returning({ id: proactiveBrainRuns.id });
    if (!inserted.length || !['notify', 'feed'].includes(receipt.outcome)) return;
    if (receipt.topic) {
      const eventType = `topic:${receipt.topic}`;
      const rows = await transaction.select().from(proactiveCooldowns).where(eq(proactiveCooldowns.eventType, eventType));
      const until = Math.max(rows[0]?.lastDeliveredAt ?? 0, receipt.at + 4 * 3_600_000);
      await transaction.insert(proactiveCooldowns).values({ eventType, lastDeliveredAt: until })
        .onConflictDoUpdate({ target: proactiveCooldowns.eventType, set: { lastDeliveredAt: until } });
    }
    if (receipt.outcome === 'notify') {
      const dateKey = new Date(receipt.at).toLocaleDateString('en-CA');
      const rows = await transaction.select().from(proactiveDailyBudget).where(eq(proactiveDailyBudget.dateKey, dateKey));
      const interruptions = (rows[0]?.interruptions ?? 0) + 1;
      await transaction.insert(proactiveDailyBudget).values({ dateKey, interruptions, updatedAt: createdAt })
        .onConflictDoUpdate({ target: proactiveDailyBudget.dateKey, set: { interruptions, updatedAt: createdAt } });
    }
  });
  return true;
}
