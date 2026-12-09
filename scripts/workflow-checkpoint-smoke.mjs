/**
 * Workflow checkpoint smoke test.
 *
 * Phase 1 creates a two-step automation with an approval-gated second step and
 * runs it until it suspends. Phase 2 runs in a SEPARATE PROCESS, which is the
 * real restart: it resolves the approval and resumes from the persisted snapshot.
 *
 *   npx tsx --env-file=.env scripts/workflow-checkpoint-smoke.mts prepare
 *   npx tsx --env-file=.env scripts/workflow-checkpoint-smoke.mts resume
 *
 * The split is the point. Resuming in the same process would prove nothing —
 * an in-memory Map would pass that.
 */
const phase = process.argv[2] ?? 'prepare';

const { initSchema } = await import('../src/db/bootstrap.js');
await initSchema();

const { createWorkflow, getWorkflow, listWorkflowRuns } = await import('../src/storage/workflows.js');
const { listApprovals, resolveApprovalIfPending } = await import('../src/storage/spaces.js');
const { runWorkflow, resumeWorkflowRun } = await import('../src/services/workflowRunner.js');

const NAME = 'checkpoint-smoke';
const ID = `wf-${NAME}`;

function ok(name, pass, detail = '') {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!pass) process.exitCode = 1;
}

if (phase === 'prepare') {
  await createWorkflow({
    id: ID,
    name: NAME,
    description: 'smoke',
    enabled: true,
    definition: {
      trigger: { type: 'manual', humanLabel: '手动' },
      steps: [
        { stepId: 'step-1', label: '收集信息', agentOrTool: 'research', requiresApproval: false, prompt: '用一句话说明测试目的' },
        { stepId: 'step-2', label: '需要批准', agentOrTool: 'android', requiresApproval: true, prompt: '记录一条测试日程' },
      ],
      outputSurface: 'feed',
    },
  });

  const run = await runWorkflow({ workflowId: ID, reason: 'manual' });
  ok('suspends on the gated step', run.status === 'waiting_approval', run.status);

  const runs = await listWorkflowRuns(ID, 1);
  ok('business row records waiting_approval', runs[0]?.status === 'waiting_approval', runs[0]?.status);

  const pending = await listApprovals('pending');
  console.log(`PENDING_APPROVAL=${pending[0]?.id ?? ''}`);
  ok('approval row created', Boolean(pending[0]?.id), pending[0]?.id ?? 'none');
  process.exit(process.exitCode ?? 0);
}

if (phase === 'resume') {
  const pending = await listApprovals('pending');
  const approvalId = pending[0]?.id;
  ok('approval survived the restart', Boolean(approvalId), approvalId ?? 'none');
  if (!approvalId) process.exit(1);

  // The whole point of the CAS: the first tap wins, a second one is a no-op.
  const first = await resolveApprovalIfPending({ id: approvalId, status: 'approved', scope: 'once' });
  const second = await resolveApprovalIfPending({ id: approvalId, status: 'approved', scope: 'once' });
  ok('first resolve applies', first);
  ok('duplicate resolve is rejected', second === false);

  const run = await resumeWorkflowRun({ approvalId, approved: true });
  ok('resumes from the snapshot', run?.status === 'success', run?.status ?? 'no run');

  const runs = await listWorkflowRuns(ID, 1);
  ok('business row is success', runs[0]?.status === 'success', runs[0]?.status);

  // A replayed step would show as an extra "开始：" line from the engine.
  process.exit(process.exitCode ?? 0);
}

console.log('usage: prepare | resume');
