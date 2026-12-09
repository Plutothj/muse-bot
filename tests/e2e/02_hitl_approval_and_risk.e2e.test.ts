import { describe, expect, it } from 'vitest';

import { apiJson, waitFor } from './helpers/client.js';

type ApprovalRow = {
  id: string;
  actionType: string;
  status: string;
  scope?: string;
  payload?: { title?: string };
};

type ResolveBody = {
  approval?: ApprovalRow;
  resumed?: boolean;
  resumedVia?: string;
  alreadyResolved?: boolean;
  decision?: { status?: string; scope?: string };
};

let sequence = 0;

/**
 * Creates a pending approval through the test hook and finds its row.
 *
 * The test endpoint parks the HTTP request until the approval is resolved, so
 * `parked` is the future that proves the waiter actually woke.
 */
async function createPending(actionType: string, title: string) {
  const parked = apiJson<ResolveBody>('/v1/test/approval', {
    method: 'POST',
    body: JSON.stringify({ title, serviceName: 'E2E', actionType, timeoutMs: 8000 }),
  });

  const row = await waitFor(async () => {
    const { body } = await apiJson<{ approvals?: ApprovalRow[] }>('/v1/test/approvals');
    return (
      body.approvals?.find(
        (approval) =>
          approval.status === 'pending' &&
          approval.actionType === actionType &&
          approval.payload?.title === title,
      ) ?? null
    );
  });

  return { parked, id: row.id };
}

describe('HITL approvals: risk tiers, scope downgrade and CAS', () => {
  it('medium risk accepts scope=always and wakes the parked request', async () => {
    sequence += 1;
    const title = `修改日历会议 ${Date.now()}-${sequence}`;
    const { parked, id } = await createPending('calendar_update', title);

    const resolved = await apiJson<ResolveBody>(`/v1/approvals/${id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ status: 'approved', scope: 'always' }),
    });

    expect(resolved.status).toBe(200);
    expect(resolved.body.resumed).toBe(true);
    expect(resolved.body.approval?.scope).toBe('always');

    const settled = await parked;
    expect(settled.body.decision?.status).toBe('approved');
    expect(settled.body.decision?.scope).toBe('always');
  });

  it('high risk (send_sms) downgrades scope=always to once and never grants standing access', async () => {
    sequence += 1;
    const title = `发送短信给物业 ${Date.now()}-${sequence}`;
    const { parked, id } = await createPending('send_sms', title);

    const resolved = await apiJson<ResolveBody>(`/v1/approvals/${id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ status: 'approved', scope: 'always' }),
    });

    expect(resolved.status).toBe(200);
    expect(resolved.body.resumed).toBe(true);
    // The server keeps the client from turning a one-off SMS into a standing
    // grant; it downgrades rather than rejects, so the action still completes.
    expect(resolved.body.approval?.scope).toBe('once');

    const granted = await apiJson<{ permissions?: Array<{ id: string }> }>('/v1/permissions');
    expect(granted.body.permissions?.some((permission) => permission.id === id)).toBe(false);

    await parked;
  });

  it('two concurrent once-approvals produce exactly one execution', async () => {
    sequence += 1;
    const title = `发送短信并发 ${Date.now()}-${sequence}`;
    const { parked, id } = await createPending('send_sms', title);

    const [first, second] = await Promise.all([
      apiJson<ResolveBody>(`/v1/approvals/${id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ status: 'approved', scope: 'once' }),
      }),
      apiJson<ResolveBody>(`/v1/approvals/${id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ status: 'approved', scope: 'once' }),
      }),
    ]);

    const resumedCount = [first, second].filter((result) => result.body.resumed === true).length;
    const alreadyResolvedCount = [first, second].filter(
      (result) => result.body.alreadyResolved === true,
    ).length;

    expect(resumedCount).toBe(1);
    expect(alreadyResolvedCount).toBe(1);
    await parked;
  });
});
