import { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';

import {
  createThread,
  deleteThread,
  getMessage,
  listApprovals,
  getArtifact,
  getArtifactRow,
  listArtifacts,
  listFeed,
  listGoals,
  listIdeas,
  listMessageChunksAfter,
  listMessages,
  listThreads,
  markFeedRead,
  patchGoal,
  patchIdea,
  resolveApproval,
  resolveApprovalIfPending,
  revokeStandingApproval,
  updateThread,
  upsertArtifact,
  upsertFeed,
  upsertGoal,
  upsertIdea,
} from '../storage/spaces.js';
import { getApproval } from '../storage/spaces.js';
import { pendingApprovalCount, settleApproval } from '../services/approvalBroker.js';
import { recordAction } from '../services/rollbackEngine.js';
import { searchAll } from '../storage/search.js';
import { pushToClients } from '../services/serverPush.js';
import { isHighRiskRecord } from '../services/approvalRisk.js';
import { getInteraction, resolveInteractionIfPending } from '../storage/interactions.js';
import { getLiveSnapshot } from '../services/liveContext.js';
import { setPendingApprovalCount } from '../services/agentStatus.js';
import {
  readConnectors,
  readProactivity,
  writeConnector,
  writeProactivity,
} from '../services/proactiveSettings.js';

const spaces = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();

const userScope = (c: { req: { query: (key: string) => string | undefined } }): string =>
  c.req.query('resourceId') ?? 'owner';

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

spaces.get('/threads', async (c) => c.json({ threads: await listThreads() }));

spaces.post('/threads', async (c) => {
  const body = await c.req.json<{ id?: string; title?: string }>().catch(() => ({}) as Record<string, unknown>);
  return c.json(await createThread(body), 201);
});

spaces.patch('/threads/:id', async (c) => {
  const body = await c.req.json<{ title?: string; status?: 'idle' | 'running' | 'waiting' }>().catch(() => ({}) as Record<string, unknown>);
  const updated = await updateThread(c.req.param('id'), body);
  if (!updated) return c.json({ error: 'thread not found' }, 404);
  return c.json(updated);
});

spaces.delete('/threads/:id', async (c) => {
  await deleteThread(c.req.param('id'));
  return c.body(null, 204);
});

// ---------------------------------------------------------------------------
// Messages (+ resume protocol)
// ---------------------------------------------------------------------------

spaces.get('/messages', async (c) => {
  const threadId = c.req.query('threadId') ?? 'main';
  const messages = await listMessages({
    threadId,
    before: c.req.query('before'),
    limit: Number(c.req.query('limit') ?? 30),
  });
  return c.json({ messages });
});

spaces.get('/messages/:id/resume', async (c) => {
  const id = c.req.param('id');
  const afterSeq = Number(c.req.query('afterSeq') ?? 0);
  const message = await getMessage(id);
  if (!message) return c.json({ error: 'message not found' }, 404);
  const chunks = await listMessageChunksAfter(id, afterSeq);
  return c.json({
    message: {
      id: message.id,
      threadId: message.threadId,
      role: message.role,
      status: message.status,
      seq: message.seq,
      parts: message.parts,
    },
    chunks,
    done: message.status !== 'streaming',
  });
});

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

/**
 * Answers a zero-risk interaction (choice / input form / takeover prompt).
 *
 * Two destinations, decided by the row itself:
 *   - bound to a workflow run → `resume()` wakes the parked step with the value;
 *   - not bound → nothing is waiting server-side, and the client delivers the
 *     answer as an ordinary chat turn. Returning `{ forwarded: 'chat' }` says so
 *     explicitly instead of pretending the server did something.
 *
 * The conditional update runs first for the same reason as approvals: two taps
 * on one card must not answer twice.
 */
spaces.post('/interactions/:id/respond', async (c) => {
  const id = c.req.param('id');
  const body = await c.req
    .json<{ value?: unknown; displayLabel?: string }>()
    .catch(() => ({}) as { value?: unknown; displayLabel?: string });

  const interaction = await getInteraction(id);
  if (!interaction) return c.json({ error: 'interaction not found' }, 404);

  const displayLabel = String(body.displayLabel ?? '').slice(0, 200);
  const applied = await resolveInteractionIfPending({
    id,
    value: body.value,
    displayLabel,
  });
  if (!applied) {
    return c.json({ interaction, alreadyResolved: true, resumedVia: 'none' });
  }

  // A workflow-bound answer resumes through the recorded engine run; anything
  // else is answered by the conversation itself.
  if (interaction.mastraRunId && interaction.workflowName) {
    try {
      const { resumeWorkflowForInteraction } = await import('../services/workflowRunner.js');
      const run = await resumeWorkflowForInteraction({
        interactionId: id,
        value: body.value,
        displayLabel,
      });
      return c.json({
        interaction: await getInteraction(id),
        resumedVia: run ? 'workflow' : 'none',
        run,
      });
    } catch (error) {
      console.warn('[interaction] workflow resume failed', error);
      return c.json({ interaction: await getInteraction(id), resumedVia: 'none' });
    }
  }

  return c.json({ interaction: await getInteraction(id), resumedVia: 'chat', forwarded: 'chat' });
});

spaces.get('/approvals', async (c) => {
  const status = c.req.query('status') as 'pending' | 'approved' | 'rejected' | 'expired' | undefined;
  return c.json({ approvals: await listApprovals(status) });
});

/**
 * Standing grants: the active consequences of "always allow".
 *
 * The permissions panel shows these, because that is the only thing an approval
 * actually leaves behind. Listing the raw approval history would show decisions
 * that no longer grant anything.
 */
spaces.get('/permissions', async (c) => {
  const approved = await listApprovals('approved');
  const now = Date.now();
  const standing = approved
    .filter((approval) => approval.scope === 'always')
    .map((approval) => {
      const grantedAt = approval.resolvedAt ?? approval.createdAt;
      // serviceName/title live inside the payload, not on the row.
      const payload = (approval.payload ?? {}) as Record<string, unknown>;
      return {
        id: approval.id,
        service: String(payload.serviceName ?? 'Muse'),
        scope: approval.actionType,
        duration: `永久（${grantedAt.slice(0, 10)} 起）`,
        title: String(payload.title ?? approval.actionType),
        ageMs: now - new Date(grantedAt).getTime(),
      };
    });
  return c.json({ permissions: standing });
});

/**
 * Revoking a standing grant.
 *
 * There is no separate grant row: an "always" approval *is* the grant, so
 * revoking flips it to rejected, which makes `findStandingApproval` stop
 * matching it.
 */
spaces.delete('/permissions/:id', async (c) => {
  const id = c.req.param('id');
  const approval = await getApproval(id);
  if (!approval) return c.json({ error: 'permission not found' }, 404);
  const revoked = await revokeStandingApproval(id);
  return c.json({ ok: Boolean(revoked), id });
});

spaces.post('/approvals/:id/resolve', async (c) => {
  const id = c.req.param('id');
  const body = await c.req
    .json<{ status?: 'approved' | 'rejected'; scope?: 'once' | 'task' | 'always' }>()
    .catch(
      () =>
        ({}) as {
          status?: 'approved' | 'rejected';
          scope?: 'once' | 'task' | 'always';
        },
    );
  if (body.status !== 'approved' && body.status !== 'rejected') {
    return c.json({ error: 'status must be approved or rejected' }, 400);
  }

  const approval = await getApproval(id);
  if (!approval) return c.json({ error: 'approval not found' }, 404);

  /**
   * Scope is decided here, not by the client.
   *
   * A high-risk action (SMS, call, notification reply, calendar delete, payment)
   * must never become a standing grant: the next occurrence could be a different
   * person and would then execute with no card at all. The card already hides
   * "always", and this is the second guard — a crafted request or an older
   * client cannot talk the server into it.
   */
  const highRisk = isHighRiskRecord(approval);
  const requestedScope = body.scope ?? 'once';
  const scope = highRisk ? 'once' : requestedScope;
  if (highRisk && requestedScope !== 'once') {
    console.warn(
      `[approval] ${id} is high-risk; downgraded requested scope "${requestedScope}" to "once"`,
    );
  }

  /**
   * Idempotency first, against the database.
   *
   * A phone in the user's hand and a notification action can both be tapped for
   * the same card, and both POSTs can be in flight at once. The conditional
   * UPDATE is the only place that can decide which one wins: reading the row
   * first and then updating would let both observe `pending` and both resume a
   * workflow, running the step twice.
   */
  const applied = await resolveApprovalIfPending({ id, status: body.status, scope });
  if (!applied) {
    const current = await getApproval(id);
    return c.json({ approval: current, alreadyResolved: true });
  }

  // Fast path: a tool call inside the running chat turn is parked on an
  // in-process promise. That is the common case and it costs nothing.
  const resumedInMemory = settleApproval(id, body.status, scope);

  // Durable path: nothing was waiting in this process, so the approval must
  // belong to a workflow snapshot OR to a chat turn whose waiter was lost across
  // a restart. Try the workflow snapshot first; if none matches and the user
  // approved, fire a durable agent continuation so the approval never vanishes
  // into a dead card.
  let resumedVia: 'memory' | 'workflow' | 'agent_continuation' | 'none' = resumedInMemory
    ? 'memory'
    : 'none';
  if (!resumedInMemory) {
    try {
      const { resumeWorkflowRun } = await import('../services/workflowRunner.js');
      const run = await resumeWorkflowRun({
        approvalId: id,
        approved: body.status === 'approved',
      });
      if (run) resumedVia = 'workflow';
    } catch (error) {
      // A broken workflow must not fail the approval request: the row is already
      // resolved, and the run will be visible as failed in its own log.
      console.warn('[approval] workflow resume failed', error);
    }
  }

  if (body.status === 'rejected') {
    const rawPayload = (approval.payload ?? {}) as {
      proactiveOrigin?: boolean;
      dedupTopic?: string;
      title?: string;
    };
    if (rawPayload.proactiveOrigin === true) {
      void import('../services/proactiveState.js')
        .then(({ recordProactiveFeedback }) =>
          recordProactiveFeedback({
            action: 'rejected_draft_approval',
            eventType: approval.actionType,
            dedupTopic: rawPayload.dedupTopic,
            title: rawPayload.title,
          }),
        )
        .catch(() => undefined);
    }
  }

  if (resumedVia === 'none' && body.status === 'approved' && approval.threadId) {
    resumedVia = 'agent_continuation';
    const payload = (approval.payload ?? {}) as {
      title?: string;
      serviceName?: string;
      details?: Array<{ label?: string; value?: string }>;
      executionInstruction?: string;
    };
    const detailLines = (payload.details ?? [])
      .map((d) => `${d.label ?? ''}：${d.value ?? ''}`)
      .filter(Boolean)
      .join('；');
    void (async () => {
      try {
        const { mastra } = await import('../mastra/index.js');
        const agent = mastra.getAgent('museAgent');
        const prompt = [
          `用户刚刚批准了之前挂起的审批项（approvalId=${id}，范围=${scope}）。`,
          payload.title ? `操作标题：${payload.title}` : '',
          payload.serviceName ? `目标服务：${payload.serviceName}` : '',
          detailLines ? `明细：${detailLines}` : '',
          payload.executionInstruction ? `待执行具体指令：${payload.executionInstruction}` : '',
          '请直接使用该已批准的 approvalId 完成对应动作（不要重复发起审批），然后用简洁中文向用户汇报执行结果。',
        ]
          .filter(Boolean)
          .join('\n');
        const result = await agent.generate(prompt, {
          memory: { thread: approval.threadId!, resource: 'owner' },
        } as never);
        const text = String((result as { text?: string })?.text ?? '').trim();
        if (text) {
          const messageId = `approval-resume-${id}`;
          const createdAt = new Date().toISOString();
          pushToClients({
            type: 'thread_message',
            threadId: approval.threadId!,
            messageId,
            parts: [{ type: 'text', text }],
            createdAt,
          });
          pushToClients({
            type: 'chat_reply_ready',
            threadId: approval.threadId!,
            messageId,
            title: payload.title ? `已完成：${payload.title}` : 'Muse 已执行审批操作',
            previewText: text.slice(0, 140),
            finishedAt: createdAt,
          });
        }
      } catch (error) {
        console.warn('[approval] durable agent continuation failed', error);
      }
    })();
  }
  const resolved = await getApproval(id);

  pushToClients({ type: 'approval_resolved', approvalId: id, status: body.status });
  // Recomputed from the broker so concurrent approvals keep the header correct.
  setPendingApprovalCount(pendingApprovalCount());
  if (approval.threadId) {
    pushToClients({
      type: 'thread_message',
      threadId: approval.threadId,
      messageId: `${id}-resolved`,
      parts: [
        {
          type: 'data-approval-result',
          data: { approvalId: id, status: body.status, scope },
        },
      ],
      createdAt: new Date().toISOString(),
    });
  }

  return c.json({ approval: resolved, resumed: resumedInMemory, resumedVia });
});

// ---------------------------------------------------------------------------
// Ideas / Goals / Feed / Library
// ---------------------------------------------------------------------------

spaces.get('/ideas', async (c) => {
  const status = c.req.query('status') as 'active' | 'dismissed' | 'executed' | undefined;
  return c.json({ items: await listIdeas(status) });
});

spaces.post('/ideas', async (c) => {
  const body = await c.req.json<{
    id?: string;
    title?: string;
    description?: string;
    category?: 'daily' | 'productivity' | 'finance' | 'health' | 'shopping';
    isDaily?: boolean;
    contextHint?: string;
    promptToRun?: string;
  }>();
  if (!body.title) return c.json({ error: 'title is required' }, 400);
  const idea = await upsertIdea({
    id: body.id ?? `idea-${crypto.randomUUID()}`,
    title: body.title,
    description: body.description ?? '',
    category: body.category ?? 'productivity',
    isDaily: body.isDaily ?? false,
    contextHint: body.contextHint,
    promptToRun: body.promptToRun ?? body.title,
  });
  return c.json(idea, 201);
});

spaces.patch('/ideas/:id', async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const updated = await patchIdea(c.req.param('id'), body as never);
  if (!updated) return c.json({ error: 'idea not found or empty patch' }, 404);
  return c.json(updated);
});

spaces.get('/goals', async (c) => c.json({ items: await listGoals() }));

spaces.post('/goals', async (c) => {
  const body = await c.req.json<{
    id?: string;
    title?: string;
    progress?: number;
    status?: 'active' | 'needs_input' | 'completed';
    scheduleLabel?: string;
    steps?: Array<{ id?: string; text: string; done?: boolean }>;
  }>();
  if (!body.title) return c.json({ error: 'title is required' }, 400);
  const goalId = body.id ?? `goal-${crypto.randomUUID()}`;
  const goal = await upsertGoal({
    id: goalId,
    title: body.title,
    progress: body.progress ?? 0,
    status: body.status ?? 'active',
    scheduleLabel: body.scheduleLabel,
    steps: (body.steps ?? []).map((step, index) => ({
      id: step.id ?? `${goalId}-s${index + 1}`,
      text: step.text,
      done: Boolean(step.done),
    })),
  });
  return c.json(goal, 201);
});

spaces.patch('/goals/:id', async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const updated = await patchGoal(c.req.param('id'), body as never);
  if (!updated) return c.json({ error: 'goal not found or empty patch' }, 404);
  return c.json(updated);
});

spaces.get('/feed', async (c) => c.json({ items: await listFeed(Number(c.req.query('limit') ?? 30)) }));

spaces.post('/feed', async (c) => {
  const body = await c.req.json<{
    id?: string;
    title?: string;
    editionLabel?: string;
    summaryBullets?: string[];
  }>();
  if (!body.title) return c.json({ error: 'title is required' }, 400);
  const edition = await upsertFeed({
    id: body.id ?? `feed-${crypto.randomUUID()}`,
    title: body.title,
    editionLabel: body.editionLabel ?? new Date().toISOString().slice(0, 10),
    summaryBullets: body.summaryBullets ?? [],
  });
  return c.json(edition, 201);
});

spaces.patch('/feed/:id', async (c) => {
  const body = await c.req.json<{ isRead?: boolean }>().catch(() => ({}) as { isRead?: boolean });
  await markFeedRead(c.req.param('id'), body.isRead ?? true);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Cross-space search (drawer search box)
// ---------------------------------------------------------------------------

spaces.get('/search', async (c) => {
  const q = c.req.query('q') ?? '';
  if (!q.trim()) return c.json({ query: '', items: [] });
  const limit = Number(c.req.query('limit') ?? 8);
  return c.json({ query: q, items: await searchAll({ query: q, limit }) });
});

spaces.get('/library', async (c) => {
  return c.json({ items: await listArtifacts(c.req.query('goalId')) });
});

spaces.get('/artifacts/:id', async (c) => {
  const artifact = await getArtifact(c.req.param('id'));
  if (!artifact) return c.json({ error: 'artifact not found' }, 404);
  return c.json(artifact);
});

/** Writes a new body for an existing artifact and records an undo snapshot. */
spaces.patch('/artifacts/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req
    .json<{ title?: string; summary?: string; htmlContent?: string }>()
    .catch(() => ({}) as { title?: string; summary?: string; htmlContent?: string });

  const prior = await getArtifactRow(id);
  if (!prior) return c.json({ error: 'artifact not found' }, 404);

  // Snapshot first: an edit without a before-image cannot be undone later.
  await recordAction({
    actionType: 'artifact_edit',
    summary: `修改 Artifact「${prior.title}」`,
    before: {
      id: prior.id,
      title: prior.title,
      type: prior.type,
      summary: prior.summary,
      htmlContent: prior.htmlContent,
      fileUrl: prior.fileUrl,
      goalId: prior.goalId,
    },
  });

  const updated = await upsertArtifact({
    id,
    title: body.title ?? prior.title,
    type: prior.type as never,
    summary: body.summary ?? prior.summary,
    htmlContent: body.htmlContent ?? prior.htmlContent ?? undefined,
    fileUrl: prior.fileUrl ?? undefined,
    goalId: prior.goalId ?? undefined,
  });
  return c.json(updated);
});

/**
 * Rewrites an artifact's body from a natural-language instruction.
 *
 * This is what the artifact viewer's bottom bar calls. The previous client-side
 * implementation appended a "备注" div, which looked like an edit but never
 * changed the document. Here the agent gets the current HTML plus the
 * instruction and returns a full replacement body; the PATCH path above records
 * the undo snapshot.
 */
spaces.post('/artifacts/:id/rewrite', async (c) => {
  const id = c.req.param('id');
  const body = await c.req
    .json<{ instruction?: string }>()
    .catch(() => ({}) as { instruction?: string });
  const instruction = (body.instruction ?? '').trim();
  if (!instruction) return c.json({ error: 'instruction is required' }, 400);

  const prior = await getArtifactRow(id);
  if (!prior) return c.json({ error: 'artifact not found' }, 404);

  const { mastra } = await import('../mastra/index.js');
  const agent = mastra.getAgent('museAgent');
  const result = await agent.generate(
    [
      `你在修改一个 HTML artifact。当前内容如下：`,
      '```html',
      String(prior.htmlContent ?? '').slice(0, 12_000),
      '```',
      `用户要求：${instruction}`,
      '只输出完整的、可直接渲染的新 HTML，不要解释，不要加 markdown 代码围栏。',
      '保留原有的结构与样式类名，只做用户要求的变化。',
    ].join('\n'),
    { memory: { thread: `artifact-${id}`, resource: 'owner' } } as never,
  );

  // Strip a fence if the model added one despite the instruction.
  const rewritten = String(result.text ?? '')
    .trim()
    .replace(/^```(?:html)?\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  if (!rewritten) return c.json({ error: '模型没有返回内容' }, 502);

  await recordAction({
    actionType: 'artifact_edit',
    summary: `按指令修改 Artifact「${prior.title}」`,
    before: {
      id: prior.id,
      title: prior.title,
      type: prior.type,
      summary: prior.summary,
      htmlContent: prior.htmlContent,
      fileUrl: prior.fileUrl,
      goalId: prior.goalId,
    },
    after: { htmlContent: rewritten.slice(0, 2000) },
  });

  const updated = await upsertArtifact({
    id,
    title: prior.title,
    type: prior.type as never,
    summary: prior.summary,
    htmlContent: rewritten,
    fileUrl: prior.fileUrl ?? undefined,
    goalId: prior.goalId ?? undefined,
  });
  return c.json(updated);
});

spaces.post('/artifacts', async (c) => {
  const body = await c.req.json<{
    id?: string;
    title?: string;
    type?: 'interactive_web' | 'spreadsheet' | 'document' | 'pdf' | 'media';
    summary?: string;
    htmlContent?: string;
    fileUrl?: string;
    goalId?: string;
  }>();
  if (!body.title) return c.json({ error: 'title is required' }, 400);
  const artifact = await upsertArtifact({
    id: body.id ?? `artifact-${crypto.randomUUID()}`,
    title: body.title,
    type: body.type ?? 'document',
    summary: body.summary ?? '',
    htmlContent: body.htmlContent,
    fileUrl: body.fileUrl,
    goalId: body.goalId,
  });
  return c.json(artifact, 201);
});

// ---------------------------------------------------------------------------
// Context / proactivity / status passthroughs
// ---------------------------------------------------------------------------

spaces.get('/context/snapshot', (c) => c.json(getLiveSnapshot() ?? {}));

spaces.get('/proactivity', async (c) => c.json(await readProactivity(userScope(c))));

/**
 * Connector read/write switches.
 *
 * These are a real gate: `read` is what the agent may fetch, `write` is what it
 * may send. The settings screen used to keep them in component state, so every
 * toggle was lost on navigation.
 */
spaces.get('/connectors', async (c) => c.json({ connectors: await readConnectors(userScope(c)) }));

spaces.post('/connectors/:id', async (c) => {
  const body = await c.req
    .json<{ read?: boolean; write?: boolean }>()
    .catch(() => ({}) as { read?: boolean; write?: boolean });
  if (body.read === undefined && body.write === undefined) {
    return c.json({ error: 'read or write is required' }, 400);
  }
  const connectors = await writeConnector(userScope(c), c.req.param('id'), body);
  return c.json({ connectors });
});

spaces.post('/proactivity', async (c) => {
  const body = await c.req
    .json<{
      level?: 'off' | 'urgent_only' | 'balanced' | 'proactive';
      quietHours?: { enabled?: boolean; start?: string; end?: string };
      shadowMode?: boolean;
    }>()
    .catch(
      () =>
        ({}) as {
          level?: 'off' | 'urgent_only' | 'balanced' | 'proactive';
          quietHours?: { enabled?: boolean; start?: string; end?: string };
          shadowMode?: boolean;
        },
    );
  const current = await readProactivity(userScope(c));
  const level = body.level ?? current.level;
  return c.json(await writeProactivity(userScope(c), level, body.quietHours, body.shadowMode));
});

spaces.post('/proactive/feedback', async (c) => {
  const body = await c.req
    .json<{
      action?: 'snooze_30m' | 'mute_type' | 'helpful';
      eventType?: string;
      dedupTopic?: string;
      title?: string;
      body?: string;
    }>()
    .catch(
      () =>
        ({}) as {
          action?: 'snooze_30m' | 'mute_type' | 'helpful';
          eventType?: string;
          dedupTopic?: string;
          title?: string;
          body?: string;
        },
    );
  if (body.action !== 'snooze_30m' && body.action !== 'mute_type' && body.action !== 'helpful') {
    return c.json({ error: 'action must be snooze_30m, mute_type, or helpful' }, 400);
  }
  const { recordProactiveFeedback } = await import('../services/proactiveState.js');
  return c.json(
    await recordProactiveFeedback({
      action: body.action,
      eventType: body.eventType,
      dedupTopic: body.dedupTopic,
      title: body.title,
      body: body.body,
    }),
  );
});

/** Observability trace feed + proactive compute/interruption budget snapshot. */
spaces.get('/proactive/brain-runs', async (c) => {
  const limit = Number(c.req.query('limit') ?? 30);
  const [{ listBrainRuns, readDailyBudget }, { readUsage }, settings] = await Promise.all([
    import('../services/proactiveState.js'),
    import('../services/tokenBudget.js'),
    readProactivity(userScope(c)),
  ]);
  const [runs, budget, usage] = await Promise.all([
    listBrainRuns(limit),
    readDailyBudget(),
    readUsage(),
  ]);
  return c.json({
    runs,
    budget,
    usage: {
      proactiveCostCny: Number(usage.proactiveCostCny.toFixed(4)),
      proactiveBudgetCny: usage.proactiveBudgetCny,
      proactivePercentUsed: usage.proactivePercentUsed,
      proactivePaused: usage.proactivePaused,
    },
    settings,
  });
});

/** On-demand live probe to wake the Proactive Brain and inspect its reasoning. */
spaces.post('/proactive/brain-probe', async (c) => {
  const body = await c.req
    .json<{ note?: string; execute?: boolean }>()
    .catch(() => ({}) as { note?: string; execute?: boolean });
  const { runProactiveBrain } = await import('../services/proactiveBrainRunner.js');
  const settings = await readProactivity(userScope(c));
  const dryRun = body.execute !== true;
  const result = await runProactiveBrain(
    { kind: 'manual_probe', note: body.note?.trim() || undefined },
    { dryRun },
  );
  return c.json({
    ok: true,
    dryRun,
    shadowMode: settings.shadowMode,
    ...result,
  });
});

export default spaces;
