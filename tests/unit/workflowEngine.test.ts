import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
const mocks = vi.hoisted(() => ({ getWorkflow: vi.fn(), generate: vi.fn(), createApproval: vi.fn(), notifyAll: vi.fn() }));
vi.mock('../../src/storage/workflows.js', () => ({ getWorkflow: mocks.getWorkflow }));
vi.mock('../../src/storage/spaces.js', () => ({ createApproval: mocks.createApproval }));
vi.mock('../../src/storage/events.js', () => ({ notifyAll: mocks.notifyAll }));
vi.mock('../../src/services/approvalBroker.js', () => ({ newApprovalId: () => 'approval-engine-test' }));
vi.mock('../../src/services/serverPush.js', () => ({ pushToClients: vi.fn() }));
vi.mock('../../src/mastra/index.js', () => ({ mastra: { getAgent: () => ({ generate: mocks.generate }) } }));
import { userAutomationWorkflow } from '../../src/mastra/workflows/user-automation-workflow.js';

const inputData = { workflowId: 'wf-engine-test', businessRunId: 'run-engine-test', stepIndex: 0, totalSteps: 2, outputs: [] };
const steps = [
  { stepId: 'one', label: '收集', agentOrTool: 'weather', requiresApproval: false },
  { stepId: 'two', label: '输出', agentOrTool: 'weather', requiresApproval: false },
];
beforeEach(() => {
  new Mastra({ workflows: { userAutomationWorkflow }, storage: new InMemoryStore() });
  vi.clearAllMocks();
  mocks.getWorkflow.mockResolvedValue({ id: inputData.workflowId, name: 'test', steps });
  mocks.generate.mockResolvedValueOnce({ text: '第一步结果' }).mockResolvedValueOnce({ text: '第二步结果' });
  mocks.createApproval.mockResolvedValue(undefined);
  mocks.notifyAll.mockResolvedValue(undefined);
});

describe('installed Mastra automation engine contract', () => {
  it('returns the complete flat outputs array after all dowhile iterations', async () => {
    const run = await userAutomationWorkflow.createRun();
    const result = await run.start({ inputData });
    expect(result.status).toBe('success');
    if (result.status !== 'success') throw new Error('unexpected workflow status');
    expect(result.result.outputs).toEqual(['第一步结果', '第二步结果']);
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    expect(mocks.generate.mock.calls[0][1].abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('suspends before an approval step, then resumes without replaying completed work', async () => {
    mocks.getWorkflow.mockResolvedValue({ id: inputData.workflowId, name: 'test', steps: [steps[0], { ...steps[1], requiresApproval: true }] });
    const run = await userAutomationWorkflow.createRun();
    const suspended = await run.start({ inputData });
    expect(suspended.status).toBe('suspended');
    expect(mocks.generate).toHaveBeenCalledOnce();
    const completed = await run.resume({ step: 'run-automation-step', resumeData: { approved: true, approvalId: 'approval-engine-test' } });
    expect(completed.status).toBe('success');
    if (completed.status !== 'success') throw new Error('unexpected workflow status');
    expect(completed.result.outputs).toEqual(['第一步结果', '第二步结果']);
    expect(mocks.generate).toHaveBeenCalledTimes(2);
  });

  it('passes cancellation to the running model and does not execute later steps', async () => {
    mocks.generate.mockReset().mockImplementation((_prompt, options) => new Promise((_resolve, reject) => {
      options.abortSignal.addEventListener('abort', () => reject(new Error('model aborted')), { once: true });
    }));
    const run = await userAutomationWorkflow.createRun();
    const pending = run.start({ inputData });
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledOnce());
    await run.cancel();
    const result = await pending;
    expect(result.status).toBe('canceled');
    expect(mocks.generate.mock.calls[0][1].abortSignal.aborted).toBe(true);
    expect(mocks.generate).toHaveBeenCalledOnce();
  });
});
