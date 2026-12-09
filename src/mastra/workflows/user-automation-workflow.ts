import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';

import { getWorkflow } from '../../storage/workflows.js';
import { createApproval } from '../../storage/spaces.js';
import { notifyAll } from '../../storage/events.js';
import { newApprovalId } from '../../services/approvalBroker.js';
import { pushToClients } from '../../services/serverPush.js';

/**
 * Native runtime for user-authored automations.
 *
 * ## Why this exists
 *
 * The previous runner kept the whole step chain in a JS loop with a logger. That
 * is fine while the process lives and useless the moment it does not: a step
 * waiting on an approval after a redeploy was simply gone, and the user was left
 * with a card that approved nothing.
 *
 * This workflow puts the chain on Mastra's engine, which snapshots each step
 * into the configured `LibSQLStore`. A suspended run survives a restart, and
 * `resume()` picks it up from the exact step that was waiting — no custom state
 * table, no in-process `Map`.
 *
 * ## Shape
 *
 * One step in a `.dowhile` loop, not N generated steps: the number of steps is
 * user data and can change between runs, while a registered workflow is fixed
 * at boot. The loop carries `stepIndex` and the collected outputs in its own
 * state, so each iteration is independently snapshotted.
 */

const loopStateSchema = z.object({
  workflowId: z.string(),
  /** Business run id, i.e. the `workflow_runs.id` the app polls. */
  businessRunId: z.string(),
  totalSteps: z.number(),
  stepIndex: z.number(),
  outputs: z.array(z.string()),
});

export type AutomationLoopState = z.infer<typeof loopStateSchema>;

const stepApprovalSchema = z.object({
  approved: z.boolean(),
  approvalId: z.string().optional(),
  reason: z.string().optional(),
});

/**
 * Executes exactly one step of the chain.
 *
 * Approvals suspend *before* the work runs. That ordering matters: if the step
 * were allowed to start and then ask, a rejection would arrive after a side
 * effect had already happened.
 */
const runOneStep = createStep({
  id: 'run-automation-step',
  inputSchema: loopStateSchema,
  outputSchema: loopStateSchema,
  resumeSchema: stepApprovalSchema,
  execute: async ({ inputData, resumeData, suspend, abortSignal }) => {
    const workflow = await getWorkflow(inputData.workflowId);
    if (!workflow) throw new Error('自动化不存在或已删除');

    const step = workflow.steps[inputData.stepIndex];
    // Ran off the end: the loop condition below will stop us.
    if (!step) return inputData;

    if (step.requiresApproval && !resumeData) {
      const approvalId = newApprovalId();
      const details = [
        { label: '步骤', value: `${inputData.stepIndex + 1}/${inputData.totalSteps} · ${step.label}` },
        { label: '动作', value: step.agentOrTool },
        { label: '内容', value: (step.prompt ?? step.label).slice(0, 200) },
      ];
      await createApproval({
        id: approvalId,
        threadId: 'main',
        // The client only renders a known set; this is a workflow step, which
        // is the generic bucket rather than a specific external action.
        actionType: 'other',
        payload: {
          title: `自动化「${workflow.name}」需要确认`,
          serviceName: workflow.name,
          riskLevel: 'high',
          details,
          allowedScopes: ['once'],
          workflowId: workflow.id,
          stepId: step.stepId,
        },
      });

      pushToClients({
        type: 'approval_request',
        approvalId,
        threadId: 'main',
        payload: {
          approvalId,
          actionType: 'other',
          serviceName: workflow.name,
          title: `自动化「${workflow.name}」需要确认`,
          riskLevel: 'high',
          details,
          allowedScopes: ['once'],
          selectedScope: 'once',
          status: 'pending',
          workflowId: workflow.id,
          stepId: step.stepId,
        },
      });
      void notifyAll(
        `自动化「${workflow.name}」需要确认`,
        `第 ${inputData.stepIndex + 1}/${inputData.totalSteps} 步：${step.label}`,
        {
          approvalId,
          kind: 'approval',
          riskLevel: 'high',
          threadId: 'main',
          serviceName: workflow.name,
        },
      ).catch(() => undefined);

      return await suspend({
        approvalId,
        workflowId: workflow.id,
        stepId: step.stepId,
        label: step.label,
      });
    }

    if (resumeData && !resumeData.approved) {
      // A rejection stops the chain: the user said no to this step, so finishing
      // the rest would be acting on a plan they just declined.
      throw new Error(`用户拒绝执行步骤「${step.label}」`);
    }

    // Typed as `any` on purpose: `mastra/index.ts` imports this workflow, so a
    // precise type here would form an inference cycle between the two modules.
    const { mastra } = (await import('../index.js')) as unknown as {
      mastra: { getAgent: (id: string) => { generate: (input: string, options: unknown) => Promise<{ text?: string }> } };
    };
    const agent = mastra.getAgent('museAgent');
    const approvalNote = resumeData?.approved
      ? '\n用户已批准这一步，可以执行。'
      : '';

    const result = await agent.generate(
      [
        `你正在执行用户自定义自动化「${workflow.name}」的第 ${inputData.stepIndex + 1} 步：${step.label}。`,
        step.prompt ? `具体任务：${step.prompt}` : '',
        `可用能力域：${step.agentOrTool}。`,
        '请只完成这一步，用简洁中文输出结果摘要。',
      ]
        .filter(Boolean)
        .join('\n') + approvalNote,
      { memory: { thread: `workflow-${workflow.id}`, resource: 'owner' }, maxSteps: 16, abortSignal } as never,
    );

    const text = String(result.text ?? '').trim();
    return {
      ...inputData,
      stepIndex: inputData.stepIndex + 1,
      outputs: text ? [...inputData.outputs, text] : inputData.outputs,
    };
  },
});

export const userAutomationWorkflow = createWorkflow({
  id: 'user-automation-workflow',
  inputSchema: loopStateSchema,
  outputSchema: loopStateSchema,
})
  // `dowhile`, not `dountil`: the body must run at least once for a one-step
  // automation, and it stops as soon as the index reaches the end.
  .dowhile(runOneStep, async ({ inputData }) => {
    const state = inputData as AutomationLoopState;
    return state.stepIndex < state.totalSteps;
  })
  .commit();

/** Registry key the engine is registered under, used by the resume path. */
export const AUTOMATION_WORKFLOW_NAME = 'userAutomationWorkflow';

/** Step id the approval route resumes by name. */
export const AUTOMATION_STEP_ID = 'run-automation-step';
