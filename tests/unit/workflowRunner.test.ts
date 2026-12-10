import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getWorkflow: vi.fn(), recordWorkflowRun: vi.fn(), bumpWorkflowOutcome: vi.fn(),
  findSuspendedRunByApproval: vi.fn(), getWorkflowRun: vi.fn(), clearRunApproval: vi.fn(),
  upsertFeed: vi.fn(), getFeedById: vi.fn(), createMessage: vi.fn(), push: vi.fn(), begin: vi.fn(), end: vi.fn(),
  start: vi.fn(), resume: vi.fn(), cancel: vi.fn(), createRun: vi.fn(), deliverToUser: vi.fn(),
  formatGenerate: vi.fn(),
}));
vi.mock('@mastra/core/agent', () => ({
  Agent: class {
    generate = mocks.formatGenerate;
  },
}));
vi.mock('../../src/storage/workflows.js', () => ({ ...mocks, createWorkflow: vi.fn(), listWorkflowRuns: vi.fn(), listWorkflows: vi.fn(), setWorkflowEnabled: vi.fn() }));
vi.mock('../../src/storage/spaces.js', () => ({ upsertFeed: mocks.upsertFeed, getFeedById: mocks.getFeedById, createMessage: mocks.createMessage }));
vi.mock('../../src/services/serverPush.js', () => ({ pushToClients: mocks.push, setServerPusher: vi.fn() }));
vi.mock('../../src/ws/deviceHub.js', () => ({ deliverToUser: mocks.deliverToUser }));
vi.mock('../../src/services/agentStatus.js', () => ({ beginBackgroundTask: mocks.begin, endBackgroundTask: mocks.end }));
vi.mock('../../src/mastra/workflows/user-automation-workflow.js', () => ({ AUTOMATION_WORKFLOW_NAME: 'userAutomationWorkflow' }));
vi.mock('../../src/mastra/index.js', () => ({ mastra: { getWorkflow: () => ({ createRun: mocks.createRun }) } }));

import { runWorkflow, resumeWorkflowRun } from '../../src/services/workflowRunner.js';
import { abortRun, listActiveRuns, finishRun } from '../../src/services/runRegistry.js';

const workflow = {
  id: 'wf-test', name: '晨间简报', enabled: true, description: '',
  trigger: { type: 'manual', humanLabel: '手动' },
  steps: [{ stepId: 'step-1', label: '天气', agentOrTool: 'weather' }],
  outputSurface: 'feed', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getWorkflow.mockResolvedValue({ ...workflow });
  mocks.recordWorkflowRun.mockResolvedValue(undefined);
  mocks.bumpWorkflowOutcome.mockResolvedValue({ disabled: false, consecutiveFailures: 0 });
  mocks.upsertFeed.mockResolvedValue(undefined);
  mocks.getFeedById.mockResolvedValue(null);
  mocks.deliverToUser.mockResolvedValue(undefined);
  mocks.formatGenerate.mockResolvedValue({ object: undefined });
  mocks.createMessage.mockResolvedValue({ createdAt: '2026-12-09T08:00:00Z' });
  mocks.cancel.mockResolvedValue(undefined);
  mocks.createRun.mockResolvedValue({ start: mocks.start, resume: mocks.resume, cancel: mocks.cancel });
  mocks.start.mockResolvedValue({ status: 'success', result: { outputs: ['晴天', '地铁正常'] } });
});
afterEach(() => { for (const run of listActiveRuns()) finishRun(run.runId); });

describe('workflow acceptance, output and lifecycle', () => {
  it('uses the accepted id for engine, persisted run and published completion', async () => {
    const result = await runWorkflow({ workflowId: workflow.id, runId: 'run-accepted' });
    expect(result.id).toBe('run-accepted');
    expect(result.status).toBe('success');
    expect(mocks.createRun).toHaveBeenCalledWith({ runId: 'auto-run-accepted' });
    expect(mocks.upsertFeed).toHaveBeenCalledWith(expect.objectContaining({ summaryBullets: ['晴天', '地铁正常'] }));
    expect(mocks.push).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-accepted', status: 'success' }));
    expect(listActiveRuns()).toEqual([]);
    expect(mocks.end).toHaveBeenCalledWith('run-accepted');
    expect(mocks.bumpWorkflowOutcome).toHaveBeenCalledWith(workflow.id, true);
  });

  it('appears in the activity registry while executing and forwards stop to the engine', async () => {
    let complete!: (value: unknown) => void;
    mocks.start.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    const pending = runWorkflow({ workflowId: workflow.id, runId: 'run-active' });
    await vi.waitFor(() => expect(mocks.start).toHaveBeenCalled());
    expect(listActiveRuns()).toEqual([expect.objectContaining({ runId: 'run-active', label: '自动化「晨间简报」' })]);
    expect(abortRun('run-active')).toBe(true);
    expect(mocks.cancel).toHaveBeenCalledOnce();
    complete({ status: 'canceled' });
    expect((await pending).status).toBe('cancelled');
    expect(mocks.upsertFeed).not.toHaveBeenCalled();
    expect(mocks.bumpWorkflowOutcome).not.toHaveBeenCalled();
    expect(listActiveRuns()).toEqual([]);
  });

  it('does not mark empty results successful or create an empty briefing', async () => {
    mocks.start.mockResolvedValue({ status: 'success', result: { outputs: [' ', ''] } });
    const result = await runWorkflow({ workflowId: workflow.id });
    expect(result.status).toBe('failed');
    expect(result.logs.at(-1)?.message).toContain('没有生成可发布的结果');
    expect(mocks.upsertFeed).not.toHaveBeenCalled();
    expect(listActiveRuns()).toEqual([]);
  });

  it('records publishing failures instead of reporting a successful run', async () => {
    mocks.upsertFeed.mockRejectedValueOnce(new Error('feed write failed'));
    const result = await runWorkflow({ workflowId: workflow.id });
    expect(result.status).toBe('failed');
    expect(result.logs.at(-1)?.message).toBe('feed write failed');
  });

  it('persists chat results before broadcasting so they survive a reconnect', async () => {
    mocks.getWorkflow.mockResolvedValue({ ...workflow, outputSurface: 'chat_proactive' });
    const result = await runWorkflow({ workflowId: workflow.id });
    expect(result.status).toBe('success');
    expect(mocks.createMessage).toHaveBeenCalledWith(expect.objectContaining({ id: result.outputRef, threadId: 'main', role: 'assistant', status: 'done' }));
    expect(mocks.deliverToUser).toHaveBeenCalledOnce();
  });

  it('reuses publishedFeedId without creating a duplicate raw-outputs feed edition', async () => {
    mocks.start.mockResolvedValue({
      status: 'success',
      result: { outputs: ['第 3 步完成，简报已发布到 Feed'], publishedFeedId: 'feed-clean-1' },
    });
    mocks.getFeedById.mockResolvedValue({
      id: 'feed-clean-1',
      title: '每日 Agent 资讯简报',
      editionLabel: '早安简报',
      summaryBullets: ['1. Google Gemini 企业智能体全球上线'],
      isRead: false,
      createdAt: '2026-12-10T01:00:00Z',
    });
    const result = await runWorkflow({ workflowId: workflow.id, runId: 'run-dedup-feed' });
    expect(result.status).toBe('success');
    expect(result.outputRef).toBe('feed-clean-1');
    expect(mocks.upsertFeed).not.toHaveBeenCalled();
    expect(mocks.deliverToUser).toHaveBeenCalledOnce();
  });

  it('retains approval linkage when the engine exposes suspended as string ids', async () => {
    mocks.start.mockResolvedValue({ status: 'suspended', suspended: ['run-automation-step'], steps: { 'run-automation-step': { suspendPayload: { approvalId: 'approval-1', label: '付款' } } } });
    const result = await runWorkflow({ workflowId: workflow.id, runId: 'run-wait' });
    expect(result.status).toBe('waiting_approval');
    expect(mocks.recordWorkflowRun).toHaveBeenLastCalledWith(expect.objectContaining({ pendingApprovalId: 'approval-1', suspendedStepId: 'run-automation-step', mastraRunId: 'auto-run-wait' }));
    expect(listActiveRuns()).toEqual([]);
  });

  it('cleans status and registry even when initial persistence and failure persistence throw', async () => {
    mocks.recordWorkflowRun.mockRejectedValue(new Error('database unavailable'));
    await expect(runWorkflow({ workflowId: workflow.id, runId: 'run-broken' })).rejects.toThrow('database unavailable');
    expect(listActiveRuns()).toEqual([]);
    expect(mocks.end).toHaveBeenCalledWith('run-broken');
  });

  it('does not count a declined approval as a workflow defect', async () => {
    mocks.findSuspendedRunByApproval.mockResolvedValue({ id: 'run-resume', workflowId: workflow.id, mastraRunId: 'auto-run-resume', suspendedStepId: 'run-automation-step' });
    mocks.getWorkflowRun.mockResolvedValue({ startedAt: '2026-12-09T08:00:00Z', logs: [] });
    mocks.resume.mockResolvedValue({ status: 'failed', error: new Error('用户拒绝执行步骤') });
    const result = await resumeWorkflowRun({ approvalId: 'approval-1', approved: false });
    expect(result?.status).toBe('cancelled');
    expect(mocks.clearRunApproval).toHaveBeenCalledWith('run-resume');
    expect(mocks.bumpWorkflowOutcome).not.toHaveBeenCalled();
    expect(listActiveRuns()).toEqual([]);
  });
});
