// Drives the real cross-process HITL loop:
//   test route parks a waiter in the server process → HTTP resolve wakes it.
const base = process.env.BASE ?? 'http://localhost:4011';
const token = process.env.TOKEN ?? '';
const headers = { 'Content-Type': 'application/json' };
if (token) headers.Authorization = `Bearer ${token}`;

// The test route blocks until resolved, so fire it and resolve from outside.
const pendingCall = fetch(`${base}/v1/test/approval`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ title: '跨进程审批验证', serviceName: '微信' }),
}).then(async (response) => ({ status: response.status, body: await response.json() }));

// Wait for the approval row to appear so we resolve the right id.
let approvalId = null;
for (let attempt = 0; attempt < 100 && !approvalId; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  const response = await fetch(`${base}/v1/test/approvals`, { headers });
  const data = await response.json();
  const pending = (data.approvals ?? []).find((row) => row.status === 'pending');
  if (pending) approvalId = pending.id;
}

if (!approvalId) {
  console.error('FAIL: no pending approval appeared');
  process.exit(1);
}
console.log('pending approval:', approvalId);

const resolveResponse = await fetch(`${base}/v1/approvals/${approvalId}/resolve`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ status: 'approved', scope: 'always' }),
});
const resolveBody = await resolveResponse.json();
console.log('resolve:', resolveResponse.status, 'resumed=', resolveBody.resumed);

const settled = await pendingCall;
console.log('parked waiter returned:', JSON.stringify(settled.body));

const ok =
  resolveBody.resumed === true &&
  settled.body.decision?.status === 'approved' &&
  settled.body.decision?.scope === 'always';

console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
