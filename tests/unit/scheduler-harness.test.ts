import { describe, expect, it } from 'vitest';

import {
  computeNextRunAt,
  computeRetryDelayMs,
  evaluateDueJob,
} from '../../src/services/schedulerHarness.js';

describe('schedulerHarness scheduling and misfire recovery', () => {
  it('computes 09:00 Asia/Shanghai as 01:00 UTC instead of 09:00 UTC', () => {
    const nextIso = computeNextRunAt('0 9 * * *', 'Asia/Shanghai', new Date('2026-12-09T20:00:00.000Z'));
    expect(nextIso).toBe('2026-12-10T01:00:00.000Z');
  });

  it('catches up missed runs within the misfire window and skips stale ones', () => {
    const now = Date.parse('2026-12-10T01:25:00.000Z'); // 09:25 CST

    // 09:00 CST missed by 25 minutes -> run_due (catch up!)
    expect(
      evaluateDueJob(
        { enabled: true, nextRunAt: '2026-12-10T01:00:00.000Z' },
        now,
        60 * 60_000,
      ),
    ).toBe('run_due');

    // 07:00 CST missed by 2h25m -> skip_stale (> 60m window)
    expect(
      evaluateDueJob(
        { enabled: true, nextRunAt: '2026-12-09T23:00:00.000Z' },
        now,
        60 * 60_000,
      ),
    ).toBe('skip_stale');

    // Future 10:00 CST -> wait
    expect(
      evaluateDueJob(
        { enabled: true, nextRunAt: '2026-12-10T02:00:00.000Z' },
        now,
        60 * 60_000,
      ),
    ).toBe('wait');
  });

  it('prioritizes retryAt over future nextRunAt and bounds backoff', () => {
    const now = Date.parse('2026-12-10T01:05:00.000Z');
    expect(
      evaluateDueJob(
        {
          enabled: true,
          nextRunAt: '2026-12-11T01:00:00.000Z',
          retryAt: '2026-12-10T01:02:00.000Z',
        },
        now,
      ),
    ).toBe('run_retry');

    expect(computeRetryDelayMs(1)).toBe(120_000);
    expect(computeRetryDelayMs(2)).toBe(300_000);
    expect(computeRetryDelayMs(3)).toBeNull();
  });
});
