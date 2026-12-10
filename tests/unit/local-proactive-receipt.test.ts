import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { db } from '../../src/db/index.js';
import { proactiveBrainRuns, proactiveDailyBudget } from '../../src/db/schema.js';
import { acceptLocalProactiveReceipt, parseLocalProactiveReceipt } from '../../src/services/localProactiveReceipt.js';

beforeAll(async () => {
  await db.run(`CREATE TABLE IF NOT EXISTS proactive_brain_runs (id TEXT PRIMARY KEY, trigger_kind TEXT NOT NULL, trigger_summary TEXT NOT NULL, input_fingerprint TEXT NOT NULL, tools_used_json TEXT NOT NULL, action TEXT NOT NULL, urgency TEXT NOT NULL, confidence REAL NOT NULL, dedup_topic TEXT, reasoning TEXT NOT NULL, title TEXT, message TEXT, outcome TEXT NOT NULL, elapsed_ms INTEGER NOT NULL, estimated_cost_cny REAL NOT NULL, created_at TEXT NOT NULL)`);
  await db.run(`CREATE TABLE IF NOT EXISTS proactive_daily_budget (date_key TEXT PRIMARY KEY, interruptions INTEGER NOT NULL DEFAULT 0, proactive_draft_approvals INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`);
  await db.run(`CREATE TABLE IF NOT EXISTS proactive_cooldowns (event_type TEXT PRIMARY KEY, last_delivered_at INTEGER NOT NULL)`);
});

describe('device proactive receipts', () => {
  it('validates the boundary and rejects malformed or future receipts', () => {
    const receipt = { version: 1, owner: 'device', deliveryId: 'one', at: Date.now(), outcome: 'silent' };
    expect(parseLocalProactiveReceipt(receipt)).not.toBeNull();
    expect(parseLocalProactiveReceipt({ ...receipt, topic: '运动_休息' })).not.toBeNull();
    expect(parseLocalProactiveReceipt({ ...receipt, outcome: 'execute' })).toBeNull();
    expect(parseLocalProactiveReceipt({ ...receipt, at: Date.now() + 120_000 })).toBeNull();
    expect(parseLocalProactiveReceipt({ ...receipt, tool: 'send_email' })).toBeNull();
  });
  it('deduplicates shared batch receipts durably and counts interruptions only once', async () => {
    const receipt = { version: 1, owner: 'device', deliveryId: 'durable-batch', at: Date.now(), outcome: 'notify', topic: 'movement_break' };
    expect(await acceptLocalProactiveReceipt(receipt)).toBe(true);
    expect(await acceptLocalProactiveReceipt(receipt)).toBe(true);
    const runs = await db.select().from(proactiveBrainRuns).where(eq(proactiveBrainRuns.id, 'device-durable-batch'));
    const budget = await db.select().from(proactiveDailyBudget);
    expect(runs).toHaveLength(1);
    expect(budget[0]?.interruptions).toBe(1);
  });
  it('feed and deferred decisions do not spend interruption budget', async () => {
    for (const outcome of ['feed', 'defer']) {
      await acceptLocalProactiveReceipt({ version: 1, owner: 'device', deliveryId: outcome, at: Date.now(), outcome });
    }
    expect((await db.select().from(proactiveDailyBudget))[0]?.interruptions).toBe(1);
    expect(await acceptLocalProactiveReceipt(undefined)).toBe(false);
  });
});
