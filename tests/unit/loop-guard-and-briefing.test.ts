import { describe, expect, it } from 'vitest';

import { RunLoopGuard } from '../../src/services/loopGuard.js';
import { sanitizeBriefingBullets } from '../../src/services/workflowRunner.js';

describe('RunLoopGuard', () => {
  it('allows up to 4 consecutive identical Android navigation/observation calls before blocking', () => {
    const guard = new RunLoopGuard();
    const backCall = {
      tool: 'device.android_phone_use',
      args: { actions: [{ action: 'global', key: 'BACK' }] },
    };

    for (let i = 0; i < 4; i += 1) {
      expect(guard.beforeToolCall('call_android_device', backCall).blocked).toBe(false);
    }
    // 5th consecutive identical BACK call (4th repeat) is blocked.
    const blocked = guard.beforeToolCall('call_android_device', backCall);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain('禁止死循环');
  });

  it('allows read_ui_tree polling up to 4 times consecutively', () => {
    const guard = new RunLoopGuard();
    const readCall = { tool: 'device.read_ui_tree', args: {} };

    for (let i = 0; i < 4; i += 1) {
      expect(guard.beforeToolCall('call_android_device', readCall).blocked).toBe(false);
    }
    expect(guard.beforeToolCall('call_android_device', readCall).blocked).toBe(true);
  });

  it('blocks non-repeatable tool calls on the 3rd consecutive identical call', () => {
    const guard = new RunLoopGuard();
    const clickCall = {
      tool: 'device.android_phone_use',
      args: { actions: [{ action: 'click_node', nodeId: 12 }] },
    };

    expect(guard.beforeToolCall('call_android_device', clickCall).blocked).toBe(false);
    expect(guard.beforeToolCall('call_android_device', clickCall).blocked).toBe(false);
    expect(guard.beforeToolCall('call_android_device', clickCall).blocked).toBe(true);
  });

  it('aborts Android automation after 3 identical screen hashes in a row', () => {
    const guard = new RunLoopGuard();
    expect(guard.recordToolResult('call_android_device', true, 'hash-a').abortAndroid).toBeUndefined();
    expect(guard.recordToolResult('call_android_device', true, 'hash-a').abortAndroid).toBeUndefined();
    expect(guard.recordToolResult('call_android_device', true, 'hash-a').abortAndroid).toBe(true);
  });
});

describe('sanitizeBriefingBullets', () => {
  it('strips workflow execution process narration while keeping real briefing items', () => {
    const raw = [
      '我来检索过去 24 小时 AI Agent 领域的最新进展，先并行跑几组关键词。\n• Meta Muse Ember 1.1 发布',
      '筛选完成。从本轮检索的候选中挑出 8 条。\n已过滤营销通稿与窗口外条目。\n以下为简报正文：\n1. Google Gemini 企业智能体全球上线',
      '第 3 步完成，简报已发布到 Feed。\n• 标题：早安简报\n• 内容：8 条要点\n• Feed ID: feed-123',
    ];

    const cleaned = sanitizeBriefingBullets(raw);
    expect(cleaned).toEqual([
      '• Meta Muse Ember 1.1 发布',
      '1. Google Gemini 企业智能体全球上线',
    ]);
  });
});
