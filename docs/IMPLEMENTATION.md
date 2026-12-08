# Backend implementation notes

Implements both specs:

- `backend_mastra_implementation_plan.md` (persistence, streaming, device hub, proactive, cron)
- `multi_agent_planner_and_user_workflow_spec.md` (sub-agents, parallel plans, user workflows)

## Layout

```
src/storage/db.ts            shared LibSQL client (one connection per process)
src/storage/schema.ts        all tables, idempotent, run once at boot
src/storage/spaces.ts        threads / messages / approvals / ideas / goals / feed / artifacts
src/storage/workflows.ts     user_workflows + workflow_runs
src/types/spaces.ts          shared row + domain types
src/types/context.ts         live snapshot types

src/services/chatStream.ts   Mastra fullStream -> AI SDK UI chunks, persisted per-seq
src/services/approvalBroker.ts  in-process suspend/resume for HITL
src/services/serverPush.ts   push registry (WS hub wires itself in)
src/services/liveContext.ts  snapshot cache + LibSQL persistence
src/services/proactiveEngine.ts   pure Silence Gate (tiers, cooldown, context gate)
src/services/proactiveDelivery.ts gate -> Feed/Idea/WS/push
src/services/weather.ts      Open-Meteo geocoding + precipitation outlook
src/services/cronScheduler.ts 08:00 brief, 21:30 recap, 03:00 tidy, workflow cron
src/services/parallelPlan.ts parallel lanes + plan state streaming
src/services/workflowRunner.ts proposal -> run -> Feed/chat, run log
src/services/proactiveSettings.ts proactivity level + quiet hours

src/ws/deviceHub.ts          device sockets, promise bridge, screen mutex
src/ws/routes.ts             GET /v1/ws upgrade

src/routes/spaces.ts         /v1/threads|messages|approvals|ideas|goals|feed|library|proactivity
src/routes/workflows.ts      /v1/workflows|plans|device-tools
src/routes/testing.ts        /v1/test/* (only with MUSE_TEST_ENDPOINTS=1)

src/mastra/tools/uiTools.ts      approval, artifact, goal, idea, feed, plan, workflow proposal
src/mastra/tools/deviceTools.ts  call_android_device (+ approval gating)
src/mastra/agents/sub-agents.ts  research / builder / finance / android lanes
```

## Protocol decisions

- **Tool results become cards via an envelope.** A tool returns
  `{ __uiSurface: 'approval' | 'artifact' | 'a2ui' | 'workflow_proposal' | 'parallel_plan', payload }`.
  `translateChunk()` turns that into `data-*` parts, which never enter the model
  context but do reach `useChat()`. Storage is written in the tool itself, so a
  dropped stream never loses an artifact/idea/goal.
- **Messages persist by sequence.** Every forwarded chunk gets a `seq` and a row
  in `chat_message_events`; the assembled message is finalized at `text-end`.
  `GET /v1/messages/:id/resume?afterSeq=N` replays only the missed chunks.
- **Approvals are suspend/resume.** `request_user_approval` awaits a promise
  keyed by approval id. `POST /v1/approvals/:id/resolve` resolves it and returns
  `resumed: true`. A `scope: 'always'` grant is reused by
  `findStandingApproval()` for 24h, so "同类自动允许" is real.
- **Device calls are promise-bridged.** The hub parks `{resolve, reject, timer}`
  per `callId`, sends the request down the socket, and resolves on the phone's
  `tool_result` frame. Only the primary device receives calls;
  `device.android_phone_use` goes through a serial screen queue.
- **Double approvals are prevented.** The cloud sends `preApproved: true` after
  it has an approved row, so the phone runs the tool instead of re-carding.

## Env

See `.env.example`: `MASTRA_FAST_MODEL`, `MUSE_CRON_ENABLED`, `MUSE_TIMEZONE`,
`APPROVAL_TIMEOUT_MS`, `DEVICE_TOOL_TIMEOUT_MS`, `MASTRA_DUCKDB_PATH`,
`MUSE_TEST_ENDPOINTS`.

`MASTRA_DUCKDB_PATH` matters: DuckDB holds an exclusive file lock, so a second
process (tests, a second dev server) needs its own path.

## Smoke scripts

Start a server with `MUSE_TEST_ENDPOINTS=1` and run:

```
node scripts/ws-smoke.mjs        # device downlink, tool_result, screen mutex
node scripts/hitl-smoke.mjs      # approval suspend -> HTTP resolve -> resume
node scripts/proactive-smoke.mjs # context event -> gate -> WS muse_event
```

## Verified

- type-check + `tsc` build clean (backend and app)
- SSE stream carries `data-tool-progress` for real tool calls; text deltas stream
  in Chinese without corruption
- `/messages/:id/resume?afterSeq=8` returned chunks `[9,10,11]` with `done:true`
- approval round trip: `resumed:true`, parked tool returned
  `{status:'approved', scope:'always'}`
- device bridge: invoke over HTTP, phone answered, screen mutex serialized two
  concurrent `android_phone_use` calls (~259ms for 2x120ms)
- gates: meeting -> tier 1 (`context_meeting`), cooldown -> suppressed
  (`cooldown_30m`), 23:30 -> `context_quiet_hours`
- proactive: `geofence.exit` -> `{delivered:'socket', tier:2}` + a
  `data-proactive-notice` frame on the phone socket
- weather: Open-Meteo live (Shanghai 12h = 59% -> `willRain: true`)
- workflow: manual run -> `success` with 6 log entries, output written to Feed

---

# Round 2: data layer, memory, circuit breakers, self-evolution

## Data layer switched to Drizzle

- `src/db/schema.ts` — 23 tables, JSON columns typed via `text(..., { mode: 'json' })`.
- `src/db/index.ts` — single libsql client + `PRAGMA journal_mode=WAL`,
  `synchronous=NORMAL`, `busy_timeout=5000`, `foreign_keys=ON` for `file:` URLs.
- `src/storage/*` now uses Drizzle queries; **function signatures are unchanged**
  so no route had to move.
- `src/storage/schema.ts` still bootstraps with idempotent
  `CREATE TABLE IF NOT EXISTS` plus `ALTER TABLE ... ADD COLUMN` for the three
  columns added later. This is deliberate: `drizzle-kit push` would rewrite
  tables that already hold the user's data. `pnpm db:generate` produces a diff
  (`drizzle/0000_init.sql`) for fresh deployments.
- `drizzle.config.ts` is excluded from `tsconfig.json` (it lives outside `src`).

## L0–L3 memory

| Layer | Where | Behaviour |
|---|---|---|
| L0 | `services/liveContext.ts` | snapshot cache, persisted to `live_snapshots` |
| L1 | `storage/memory.ts` `memory_episodes` | 7-day decay, trivial items auto-expire |
| L2 | `storage/memory.ts` `memory_facts` | one `active` row per `fact_key` |
| L3 | existing `personalKnowledge` | unchanged, never auto-injected |

- `services/memoryRetriever.ts` assembles `<user_memory>`: core profile
  (`confidence > 0.84`) + keyword-scored recall (2-gram terms for Chinese) +
  recency-decayed episodes. Wired through `museAgent`'s async `instructions`.
- `services/memoryExtractor.ts` runs **after** the reply is sent, using
  `fastModel` + `generateObject`. Never blocks or surfaces errors.
- `services/memorySafety.ts` filters passwords/OTP/card/ID/API keys by regex
  **before** writing, on every write path including the console.
- `services/memoryFiles.ts` renders `USER.md` / `MEMORY.md` / `SOUL.md`; the
  nightly job rebuilds them and `/v1/memory/files` exposes raw edit.

## Circuit breakers

| Guard | File | Behaviour |
|---|---|---|
| Run registry + abort | `services/runRegistry.ts` | per-run `AbortController`, tier step/timeout/token caps, `POST /v1/runs/:id/abort` |
| Loop guard | `services/loopGuard.ts` | sha1(root-sorted args) fingerprint, 1 repeat blocked, 3 tool errors trips, 3 identical Android screens aborts |
| Step budget | `chatStream.ts` | `maxSteps` per tier + `onIterationComplete` stops one step early with a "summarize now" nudge |
| Daily budget | `services/tokenBudget.ts` | per-step `usage` accounting, CNY estimate, `background_paused` once over budget |
| Workflow self-stop | `workflowRunner.ts` + `bumpWorkflowOutcome` | 3 consecutive failures auto-disable + notify |

Chat responses now carry `X-Muse-Run-Id`; the app's stop button posts to
`/v1/runs/:runId/abort` so a stopped turn also stops the server loop.

## Self-evolution & undo

- `services/skillCrystallizer.ts` records `execution_traces` per multi-tool turn,
  clusters identical tool chains, and after 3 occurrences creates a
  `candidate` skill + a 🧬 Ideas card. Promotion is explicit
  (`POST /v1/skills/:id/promote`); corrections append a versioned note.
- `services/rollbackEngine.ts` records `before_snapshot` for artifact edits,
  goal steps and calendar writes, and undoes them within a 7-day window.
  Irreversible actions (`external_send`, `payment`) are logged and labelled
  non-undoable rather than pretending otherwise.

## App changes

- `settings/memory.tsx` is now real: grouped cards + raw Markdown editing,
  edit/delete/reset with confirmations.
- `settings` has a `UsageBudgetCard` (today's spend, percent, paused state).
- `ActivitySheet` lists `/v1/audit/logs` with an undo pill per reversible row.
- Composer's `/` panel merges the user's active skills from `/v1/skills/active`.

## Verified (round 2, live server)

```
fact supersede      2 writes to home_city -> exactly 1 active row (住在北京)
secret filter       POST 密码: hunter2 -> HTTP 400, row absent
mirror rebuild      MEMORY.md / USER.md / SOUL.md regenerated
usage ledger        13261 in / 137 out -> ¥0.0552 of ¥15 (0%)
run breaker         maxTokens=100, 60 then 90 -> aborted TOKEN_BUDGET_EXCEEDED, deregistered
loop guard          identical args blocked (key-order independent); 3 errors trip; 3 same screens abort
artifact rollback   v2 -> undo -> v1 restored; second undo rejected "已撤销或已过期"
skill crystallization 3 identical traces -> /出差前准备与报销建表, promoted, revised to v2
migration safety    2 pre-existing ideas rows survived the Drizzle switch
prior suites        ws / hitl / proactive smoke: PASS (re-run after migration)
```
