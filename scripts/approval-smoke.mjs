// Verifies the HITL loop: an approval created by a tool blocks until the phone
// resolves it, and resolve is idempotent on a second call.
import { newApprovalId, waitForApproval } from '../dist/services/approvalBroker.js';
import { createApproval, getApproval } from '../dist/storage/spaces.js';

const base = process.env.BASE ?? 'http://localhost:4010';
const token = process.env.TOKEN ?? '';
const headers = { 'Content-Type': 'application/json' };
if (token) headers.Authorization = `Bearer ${token}`;

const approvalId = newApprovalId();
await createApproval({
  id: approvalId,
  threadId: 'main',
  actionType: 'external_post',
  payload: { title: '代发回复给老王', serviceName: '微信', riskLevel: 'high' },
});

const pending = waitForApproval(approvalId, 15_000);

const resolve = async (body) => {
  const response = await fetch(`${base}/v1/approvals/${approvalId}/resolve`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

const first = await resolve({ status: 'approved', scope: 'task' });
console.log('resolve:', first.status, JSON.stringify(first.body));

const decision = await pending;
console.log('tool resumed with:', JSON.stringify(decision));

const second = await resolve({ status: 'rejected' });
console.log('second resolve idempotent:', second.status, 'alreadyResolved=', second.body.alreadyResolved);

const row = await getApproval(approvalId);
console.log('final row:', row?.status, row?.scope);

const ok = decision.status === 'approved' && decision.scope === 'task' && row?.status === 'approved';
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
