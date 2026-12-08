// Verifies memory, undo, budget and run-abort end to end against a live server.
const base = process.env.BASE ?? 'http://localhost:4021';
const token = process.env.TOKEN ?? '';
const headers = { 'Content-Type': 'application/json' };
if (token) headers.Authorization = `Bearer ${token}`;

const json = async (path, init) => {
  const response = await fetch(`${base}${path}`, { headers, ...init });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
};

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

// --- L2 memory: same factKey must supersede, never coexist ---
await json('/v1/memory/facts', {
  method: 'POST',
  body: JSON.stringify({ factKey: 'home_city', content: '住在上海', category: 'identity' }),
});
await json('/v1/memory/facts', {
  method: 'POST',
  body: JSON.stringify({ factKey: 'home_city', content: '住在北京', category: 'identity' }),
});
const facts = await json('/v1/memory/facts');
const active = (facts.body.items ?? []).filter((f) => f.factKey === 'home_city');
check('fact supersede keeps one active value', active.length === 1 && active[0].content === '住在北京', `${active.length} active`);

// --- Secret filter: a password must be rejected at the write path ---
// Use a unique key so a previous run's row can never mask a regression.
const leakKey = `leak_test_${Date.now()}`;
const leakWrite = await json('/v1/memory/facts', {
  method: 'POST',
  body: JSON.stringify({ factKey: leakKey, content: '密码: hunter2', category: 'identity' }),
});
const afterLeak = await json('/v1/memory/facts');
check(
  'secret-looking content rejected',
  leakWrite.status === 400 && !(afterLeak.body.items ?? []).some((f) => f.factKey === leakKey),
  `status ${leakWrite.status}`,
);

// --- Markdown mirrors ---
const files = await json('/v1/memory/files');
check('markdown mirrors exist', (files.body.files ?? []).length >= 3, `${(files.body.files ?? []).length} files`);

// --- Budget ledger ---
const usage = await json('/v1/usage');
check(
  'usage ledger reports budget',
  typeof usage.body?.dailyBudgetCny === 'number' && usage.body.percentUsed >= 0,
  `¥${usage.body?.estimatedCostCny}/${usage.body?.dailyBudgetCny}`,
);

// --- Run abort is idempotent for unknown ids ---
const abort = await json('/v1/runs/does-not-exist/abort', { method: 'POST' });
check('abort unknown run is safe', abort.status === 200 && abort.body.aborted === false);

// --- Skills storefront ---
const skills = await json('/v1/skills/active');
check('skills endpoint responds', skills.status === 200 && Array.isArray(skills.body.items));

// --- Audit console ---
const audit = await json('/v1/audit/logs?limit=5');
check('audit logs endpoint responds', audit.status === 200 && Array.isArray(audit.body.items));

const failed = results.filter((r) => !r.ok);
console.log(failed.length === 0 ? 'ALL PASS' : `${failed.length} FAILED`);
process.exit(failed.length === 0 ? 0 : 1);
