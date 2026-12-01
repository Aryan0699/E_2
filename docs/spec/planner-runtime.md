# Planner-assisted runtime (`agents/openai-sdk/src/planned/`)

## 1. Purpose & scope

The planned runtime is the second selectable chat architecture. It wraps the same builder agent and fresh reviewer that the minimal runtime uses (see [agents.md](agents.md) and [reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md)) in three extra pieces:

1. a **tool-free planner agent** (one LLM call) that splits a firewall-sanitized request into ordered logical subtasks;
2. a **code coordinator** (`createPlannedRuntime`) that runs the builder once per subtask, waits for each published ticket to settle on-chain before starting the next subtask, and pauses/resumes on clarification questions;
3. a **persistent workflow store** (`DbWorkflowStore`) that keeps the whole workflow on `agent_runs.workflow_json` / `agent_steps.runtime_json`, so the workflow survives a process restart and later stages can run in the background after the original `chat.send` has returned.

It is selected with `npm run http:planned` in `core/` (script [start-planned-chat.ts](../../core/scripts/start-planned-chat.ts) sets `CHAT_AGENT_MODULE` to `planned/chat-runtime.ts` and imports the HTTP server). `npm run http:minimal` and the default `CHAT_AGENT_MODULE` (`../agents/openai-sdk/src/minimal/chat-runtime.ts`, [env.ts:133](../../core/src/config/env.ts)) select the minimal runtime.

History note: commit `13ab463` removed the original planner → executor → answerer loop. The current planner is a different design: it never executes tools, it produces guidance only, and the builder (the old "executor" role) stays authoritative about tool choice.

| File | Lines | Role |
|---|---|---|
| [planned/chat-runtime.ts](../../agents/openai-sdk/src/planned/chat-runtime.ts) | 26 | Entry point `createChatAgentRuntime`; requires core's `execution` service/events; passes planner, store, budgets to the coordinator |
| [planned/planner.ts](../../agents/openai-sdk/src/planned/planner.ts) | 61 | `PLANNER_PROMPT`, `WorkflowPlanSchema`, `validatePlan`, `createPlanner` (single `maxTurns: 1` call) |
| [planned/runtime.ts](../../agents/openai-sdk/src/planned/runtime.ts) | 261 | `createPlannedRuntime`: coordinator, clarification resume, ticket reconciliation, pending-plan revisions, cancel, workflow snapshots |
| [planned/store.ts](../../agents/openai-sdk/src/planned/store.ts) | 76 | `Stage`/`WorkflowState` types, `WorkflowStore` port, `DbWorkflowStore` (SQLite via core DB helpers) |
| [planned/README.md](../../agents/openai-sdk/src/planned/README.md) | 93 | Package readme (partly summarised here) |
| [shared/chat-runtime.ts](../../agents/openai-sdk/src/shared/chat-runtime.ts) | 75 | Common startup used by both runtimes (`createConfiguredRuntime`, `RuntimeDefinition`) |
| [scripts/planned.test.ts](../../agents/openai-sdk/scripts/planned.test.ts) | 229 | Offline coordinator lifecycle tests |
| [scripts/planned-db.test.ts](../../agents/openai-sdk/scripts/planned-db.test.ts) | 39 | `DbWorkflowStore` persistence round trip |

Related code outside the folder: [core/src/transactions/workflow-limits.ts](../../core/src/transactions/workflow-limits.ts) (parent-request budget check at publication), [core/src/chat/agent-runtime.ts](../../core/src/chat/agent-runtime.ts) (`ChatAgentRuntime`, `WorkflowUpdate`, `WorkflowReply`), migration 40 `planned_workflows` and 41 `unbounded_transaction_batches` in [core/src/db/migrations/index.ts](../../core/src/db/migrations/index.ts).

## 2. Architecture

```mermaid
flowchart TD
  CS[core ChatService: ownership, limits, firewall] --> H[createPlannedRuntime.handle]
  H -->|no unfinished workflow| P[planner: 1 LLM call, no tools]
  P --> V{validatePlan}
  V -->|invalid| F[run failed: planning_failed]
  V -->|ok| S[(agent_runs.workflow_json)]
  S --> A[advance loop under lease]
  A --> B[builder invocation for active stage]
  B -->|question| W[stage awaiting_user, workflow persisted]
  W -->|next chat.send / workflowReply| A
  B -->|ticket_ready| T[stage awaiting_execution]
  T -->|execution event or 1 s timer, ticket terminal| A
  B -->|done / failed / blocked| A
  A -->|all stages processed| D[finish: Request completed. / partial / could not]
```

Startup (`createConfiguredRuntime`, [shared/chat-runtime.ts](../../agents/openai-sdk/src/shared/chat-runtime.ts)) is shared with the minimal runtime and happens once per backend process: parse `agents/openai-sdk/.env`, force `STORE=core-db`, spawn the MCP child (`StdioToolProvider`), verify every allowlisted tool exists, build the builder (`createWalletAgent`), then hand `{store, agent, config, closeTools}` to the architecture's factory. Each architecture owns its coordinator; there is no central `planned` boolean.

### 2.1 Workflow state (`WorkflowState`, [store.ts:15-38](../../agents/openai-sdk/src/planned/store.ts))

| Field | Meaning |
|---|---|
| `id` | Root run id = `agent_runs.id` |
| `host` | The full `ChatHost` of the starting turn (user id, wallet address, chain, execution mode, Autopay session reference, firewall verdict/trace, allowed chains). Persisted as JSON |
| `originalRequest` | Sanitized request text (with attachment evidence section, if any). Authoritative for builder and reviewer |
| `plan` | The validated `WorkflowPlan` (organized request, constraints, mode, subtasks) |
| `stages[]` | One `Stage` per subtask: `status` (`pending`, `working`, `awaiting_user`, `awaiting_execution`, `completed`, `partial`, `blocked`, `failed`), `summary`, child `taskId = "<rootId>:<stageId>"`, optional `ticketId`/`simulationId`, host-verified `transactions[]` (`stepIndex`, `status`, `reasonCode`), and the active stage's masked SDK `conversation` while awaiting an answer |
| `index` | Active stage |
| `status` | `running`, `awaiting_user`, `awaiting_execution`, `completed`, `partial`, `cancelled`, `failed` |
| `clarifications` | Answered questions (`kind: "executor_question"`, stage id, question, answer) |
| `initialHistory` | Recent chat messages captured at workflow start (given only to stage 0 when it has no saved conversation) |
| `questionsAsked`, `waitingSince`, `question` | Clarification bookkeeping; `questionsAsked` doubles as the **question version** exposed to the UI |
| `revisions` | Pending-plan revisions used (max 3) |

`DbWorkflowStore.save` writes the JSON to `agent_runs.workflow_json`, marks removed pending steps `skipped`, and upserts every stage into `agent_steps` (`runtime_json` holds the full stage, including its conversation) in one transaction. `updatedAt` is forced strictly increasing. On `decode`, a run whose `agent_runs.status` is `cancelled`/`failed`/`expired` overrides a still-"unfinished" workflow status.

Leases: `claim(id)` sets `workflow_json.$.leased = 1` with a compare-and-swap UPDATE and records the id in an in-memory `held` set; `release` removes it; `resetLeases()` clears every lease at startup. The comment in [store.ts:39](../../agents/openai-sdk/src/planned/store.ts) states the design assumption: single-process SQLite host.

## 3. Planner agent ([planner.ts](../../agents/openai-sdk/src/planned/planner.ts))

### 3.1 Contract

Output schema (`WorkflowPlanSchema`, strict zod):

```json
{ "organizedRequest": "string", "constraints": ["string"],
  "mode": "send" | "prepare" | "information",
  "subtasks": [ { "id": "^[A-Za-z0-9_-]{1,64}$", "task": "string", "dependsOn": ["id"], "completionCriteria": "string" } ] }
```

The prompt (`PLANNER_PROMPT`) tells the model it has no tools, must preserve every objective/condition/placeholder exactly, must group "by meaning, not words or number of transactions", must treat resolution/approvals/arithmetic/simulation as internal builder work, and gives four illustrative examples (same amount to three contacts is one subtask; convert-then-pay is two with a dependency; unrelated read and payment are independent; failure of one objective does not stop unrelated work). `mode: send` means explicit execution authorization, `prepare` means preview only, `information` means read-only.

### 3.2 What code validates (`validatePlan`)

- zod shape, `.strict()` (no extra keys), non-empty `subtasks`.
- `subtasks.length <= PLANNER_MAX_STEPS` (default 6, env range 1-20). It limits **logical objectives**, not transactions.
- IDs unique; `dependsOn` has no duplicates and may only reference **earlier** subtasks (so the dependency graph is acyclic and ordered).
- One call, `maxTurns: 1`; the call is aborted **after** it finishes if its total tokens exceed `min(MODEL_MAX_TOKENS_PER_TURN, remaining allowance)` ([planner.ts:50](../../agents/openai-sdk/src/planned/planner.ts); usage is only read on `agent_end`, so the call itself is not interrupted mid-flight).
- Any thrown error at planning (bad JSON, schema violation, limit) ends the run with text "Could not create a valid plan. Nothing was sent." and run error `planning_failed`.

### 3.3 What is trusted to the LLM (not verified by code)

- That `organizedRequest`, `constraints` and subtask texts preserve every original objective, amount reference, recipient and condition. Code never diffs them against the original request. The original request is re-sent to every builder and reviewer invocation and is declared authoritative, and the reviewer prompt requires checking that completed + active + pending scopes together cover every original objective ([reviewer.ts:32](../../agents/openai-sdk/src/minimal/reviewer.ts)) — but that check is again LLM-performed.
- The `mode` field. Code uses it only fail-safe: `prepareOnly = plan.mode !== 'send'` ([runtime.ts:116](../../agents/openai-sdk/src/planned/runtime.ts)); the host then forces any approved reviewer decision to `dry_run` ([tools.ts:236](../../agents/openai-sdk/src/minimal/tools.ts)). A planner that wrongly says `send` does not itself authorize anything: the reviewer independently decides `send` vs `dry_run` from the original request. A planner that wrongly says `prepare` downgrades a send to a preview.
- `dependsOn` hints. They are passed to the builder as guidance only; code does not block stage N+1 when stage N failed (see 4.3).
- Semantic grouping (one multi-recipient subtask vs several). Nothing checks it; the README lists "five independent transactions → one subtask" as a reported issue.

For `mode: prepare`, `stagesFor` ([runtime.ts:13](../../agents/openai-sdk/src/planned/runtime.ts)) collapses all subtasks into **one** stage with id `preview` whose task text concatenates `"<id>: <task>"` lines, so the whole buildable sequence is simulated and reviewed together; the reviewer is told `prepareOnly: true`.

## 4. Coordinator ([runtime.ts](../../agents/openai-sdk/src/planned/runtime.ts))

### 4.1 `handle(text, host, options)`

1. `/cancel` (case-insensitive, trimmed) cancels the latest unfinished workflow of this chat+user.
2. Per-chat in-process lock `sessions`: a second message while a workflow is processing returns "A workflow is already processing this chat." (core also holds a per-chat lock above this).
3. `workflows.latest(chatSessionId, userId)`: if it is unfinished:
   - host change (`sameHost`: user id, wallet address (case-insensitive), chain id, execution mode, Autopay session ref): cancel it and ask the user to resend the full request;
   - status is not `awaiting_user`: reply "still in progress" (no new workflow while one runs);
   - `host.workflowReply` present but `workflowId`, `subtaskId` or `questionVersion` does not match the stored question: reply that the answer targets an older question and keep waiting;
   - clarification older than `CLARIFY_TTL_MS` (default 180 000 ms): cancel, retain completed work, ask for a new request;
   - otherwise claim the waiting run (`store.claimWaitingRun`), append the answer to `clarifications`, set the stage back to `pending`, persist, and `dispatch`.
4. No unfinished workflow: load recent history, create an `agent_runs` row, append the user message, call the planner with `tokenAllowance = MODEL_MAX_TOKENS_PER_TURN`, build `WorkflowState`, save the plan (`savePlan` with `goal = organizedRequest`), and `dispatch`.

`workflowReply` is optional metadata set by the frontend. If it is absent, any message sent while the workflow is `awaiting_user` is treated as the answer ([runtime.ts:213](../../agents/openai-sdk/src/planned/runtime.ts)); there is no code check that the text actually answers the question.

### 4.2 `advance(id)` loop

`dispatch(id)` memoises one in-flight promise per workflow id and `advance` claims the DB lease; a second caller gets "already progressing". Inside, per stage:

- `awaiting_user`: return the stored question.
- `awaiting_execution`: load the ticket via `execution.service.getTicket` with an owner context built from the stored `host`. If it is not terminal, or any step is `submitted`/`claiming`/`signing`, subscribe to ticket events (`watch`) and return. If terminal, copy per-step `{stepIndex, status, reasonCode}` into the stage, set `completed` (all items executed), `partial` (some excluded or `partially_succeeded`), or `failed`, write a **host-generated** summary (`Verified execution: <status>; n/m confirmed...`), delete the stored conversation and move to the next stage.
- otherwise run the builder: check abort and remaining token budget, set `working`, build `WalletInput` (see section 6) and call `agent.execute(input)`.

After `agent.execute` returns:

| Outcome | Coordinator action |
|---|---|
| a `ticket_ready` event fired (or `published(taskId)` finds a published attempt) | stage `awaiting_execution`, summary = builder text, then loop again to reconcile the ticket (it may have settled already) |
| `result.status === 'waiting'` | if `questionsAsked >= CLARIFY_MAX_QUESTIONS` (default 2) throw (workflow fails); else stage `awaiting_user`, keep masked SDK conversation, `setWaiting`, return the question |
| `cancelled` / signal aborted | throw (workflow fails; nothing replayed) |
| otherwise | stage `blocked` if `workflowOutcome === 'blocked'`, `failed` if `status === 'failed'`, else `completed`; summary = `Builder report: <text>`; next stage |

At the end `finish` sets workflow status `completed` if every stage is `completed`, else `partial`, writes one of `Request completed.`, `Request partially completed. Check Activity for details.` or `Request could not be completed. Check Activity for details.`, and makes **no** further LLM call.

Errors in the loop (timeout, budget, thrown tool error) run the `catch`: a published ticket is never reconstructed (stage becomes `awaiting_execution` and reconciliation continues); otherwise the workflow is marked `failed` with run error `workflow_interrupted`.

### 4.3 Dependency and failure semantics

Code advances `s.index++` after `failed`/`blocked` stages ([runtime.ts:159](../../agents/openai-sdk/src/planned/runtime.ts)); stage N+1 still runs and receives stage N's outcome in `workflow.completed`. Whether a dependent stage is skipped is decided by the builder (WORKFLOW_INSTRUCTIONS: "If an essential prerequisite failed, report workflowOutcome: blocked") and the reviewer, not by code. There is no atomicity across tickets and none is promised.

### 4.4 Execution waiting

Two triggers re-enter `dispatch`:

- ticket events: `watch(s)` subscribes to `execution.events` for the active stage's ticket; every event calls `dispatch(s.id)`;
- a 1 s `setInterval` timer (`unref`ed) calling `dispatch` for every workflow whose status is `awaiting_execution` (covers ticket TTL expiry, which emits no chain event).

At startup (`createPlannedRuntime`) `resetLeases()` runs, then for every unfinished workflow: a stage left `working` is attached to its published ticket if `published(taskId)` finds one, else marked `failed` with run error `interrupted_before_publication` (the model call is **not** replayed). `awaiting_execution` workflows are re-watched and re-dispatched; `running` ones are re-dispatched.

### 4.5 Pending-plan revisions

The builder's final JSON may contain `pendingTasks: [{id, task, dependsOn, completionCriteria}]` ([agent.ts:36-39](../../agents/openai-sdk/src/minimal/agent.ts)). Code accepts it only when:

- `revisions < 3` and `plan.mode === 'send'` (otherwise the **workflow fails**, [runtime.ts:131](../../agents/openai-sdk/src/planned/runtime.ts));
- the supplied ids are exactly the set of ids of the not-yet-started stages (no additions, no deletions, no renaming; length must match);
- the combined list (already-started prefix unchanged + new pending items) passes `validatePlan` (unique ids, backward-only dependencies, `PLANNER_MAX_STEPS`).

Code does **not** check that the new `task`/`completionCriteria` text still means the same thing; a revision can rewrite pending task text arbitrarily within those id/dependency constraints. The reviewer is the only semantic check.

### 4.6 Clarification resumption

Only the active stage's masked conversation (`stage.conversation`, the SDK `history`) is kept while a question is open; earlier completed stages are carried as `{id, task, status, summary, transactions}`. On resume the stage restarts with a **fresh construction queue** and rebuilds from the original request + all saved answers; the construction attempt keeps the same `taskId` so reviewer correction counts persist ([reviewed-execution.ts:50-55](../../core/src/transactions/reviewed-execution.ts)). Minimal runtime clarification is similar but keeps no conversation and rebuilds the whole request ([minimal/runtime.ts](../../agents/openai-sdk/src/minimal/runtime.ts)). Host change, TTL expiry, question cap and stale `workflowReply` rules are in 4.1.

### 4.7 Cancellation

`cancel(s)` aborts the workflow's controller, sets status `cancelled`, persists (which revokes future authorization), calls `execution.service.reject(ticketId, {reasonCode:'workflow_cancelled'})` for every stage ticket with an owner context, unsubscribes and finishes the run as `cancelled`. `reject` only closes **unsent** items; submitted transactions stay under receipt verification and an already open wallet prompt may still be signed (stated in the user-facing message).

### 4.8 Workflow snapshots

`snapshot()` builds a `WorkflowUpdate` (`workflowId`, `activeSubtaskId`, `questionVersion`, `status`, `updatedAt`, `executionMode`, subtasks `{id, task, status}`, `ticketIds`, `simulationIds`). `notify` saves state and calls listeners registered by `subscribeWorkflow(scope, cb)`; each listener re-checks that the latest workflow for that chat+user has the same id, so a listener cannot receive another user's update. Core's WebSocket dispatcher also re-checks session authorization. Snapshots contain task text (sanitized, may contain placeholders) but no host or transaction data.

## 5. Parent-request limits at publication ([workflow-limits.ts](../../core/src/transactions/workflow-limits.ts))

`createReviewedExecution(host, taskId, {rootRunId})` calls `enforceWorkflowLimits` inside `execute()`'s transaction **only for planned runtimes** (`rootRunId` set). It requires the root workflow to be `running`/`awaiting_execution`, same chat/user, a chain that is the host chain or in `allowedChains`, the same execution mode and Autopay session reference, and (wallet mode) the same wallet. When the user's policy has `maximumPromptAmounts` or a gas limit for the chain it then sums: candidate spending (native + tagged token spending from `toPolicyTask`), confirmed earlier stages' native `value` and recorded `token_spending_json`, and gas maxima. It refuses with `WORKFLOW_PENDING_EXECUTION` if any earlier step is still prepared/claiming/signing/submitted/mismatch, `WORKFLOW_USAGE_UNAVAILABLE` if evidence is missing, `WORKFLOW_GAS_LIMIT_EXCEEDED` / `WORKFLOW_PROMPT_LIMIT_EXCEEDED` on breach. Gas for earlier mined stages uses the **reviewed maximum** (`maxGasCost` from the stored simulation), not actual receipt fees.

## 6. Data the LLM provider receives

All three agents use the same provider/model (`OPENAI_MODEL`, default `gpt-5-mini`; `OPENAI_BASE_URL` can redirect to any OpenAI-compatible server). SDK tracing is disabled in code ([shared/chat-runtime.ts:48](../../agents/openai-sdk/src/shared/chat-runtime.ts), [model-provider.ts](../../agents/openai-sdk/src/adapters/model-provider.ts)), so no trace upload occurs.

**Planner prompt** (system `PLANNER_PROMPT` + one user message, [planner.ts:44-48](../../agents/openai-sdk/src/planned/planner.ts)):

| Field | Content |
|---|---|
| `originalRequest` | The firewall-sanitized chat text for this turn: user message with `<Placeholder_*>` / `<PlaceholderContactNameN>` / `<PlaceholderNameN>` substituted for ENS names, contact names, person names, addresses, phone numbers, emails, transaction hashes and numbers (per [firewall.md](firewall.md)); plus, when attachments exist, the heading `Untrusted attachment evidence (JSON):` followed by the firewall-sanitized extracted PDF/image text. Anything the firewall did not recognise (token symbols such as USDC/ETH, chain names, free text, document prose) is sent verbatim |
| `recentConversation` | Up to `HISTORY_LIMIT` (default 10) stored chat messages `{role, content, createdAt, turnId}`. Content is the stored sanitized text: earlier user turns and earlier assistant answers (builder prose, which may contain real numbers copied from unmasked tool output such as gas amounts) |
| `capabilities` | Fixed capability sentence |
| `logicalSubtaskLimit` | `PLANNER_MAX_STEPS` |

Not sent to the planner: wallet address or placeholder, chain id, allowed chains, execution mode, user id, Autopay data, tool schemas, tool results, vault values. Real addresses, ENS names, contact names and amounts do **not** reach the planner unless the firewall failed to detect them.

**Builder prompt** (details in [agents.md](agents.md) section 6): `SYSTEM_PROMPT` (+ `WORKFLOW_INSTRUCTIONS` when a workflow packet exists), tool definitions, prior SDK conversation of the active stage, recent history, then one user message with `HOST CONTEXT` (`connectedWallet` as the literal `<ConnectedWallet>` or null, real `connectedChainId`, `executionMode`, `allowedChains` as `{chainId, name}` list), `ORIGINAL REQUEST`, `CLARIFICATION ANSWERS` (question + answer text) and, in planned mode, `WORKFLOW CONTEXT` JSON: `organizedRequest`, `constraints`, `activeSubtask`, `completed` (id, task, status, summary, per-step verified statuses), `remaining` (id, task), `referenceOrigins` (tool name, input args as placeholders, input refs, and for `to_base_units` the public asset descriptor), `prepareOnly`. Tool results are masked by the reference gate before the model sees them.

**Reviewer prompt** (details in [reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md) section 6): a JSON packet of the sanitized request, workflow context, answers, reference origins, per-item builder inputs (placeholders) and outcomes, gas figures and, for swaps, quote quantities and slippage.

## 7. Configuration, budgets and timeouts

| Knob | Where | Default | Effect on this area |
|---|---|---|---|
| `PLANNER_MAX_STEPS` | agents `.env` ([config.ts:63](../../agents/openai-sdk/src/config.ts)) | 6 (1-20) | Max logical subtasks (also bounds revisions) |
| `MODEL_MAX_TOKENS_PER_TURN` | agents `.env` | 100 000 (min 1000) | Token budget for planner + all builder + reviewer calls inside **one** `advance` segment ([runtime.ts:73](../../agents/openai-sdk/src/planned/runtime.ts) default arg). Checked after each tool boundary / final answer, not during a model call |
| `EXECUTOR_MAX_TURNS` | agents `.env` | 6 (1-50) | Builder SDK turns; multiplied by 4 when a reviewed workflow is configured, which is always in production ([agent.ts:201](../../agents/openai-sdk/src/minimal/agent.ts)), so effective default 24 |
| `HISTORY_LIMIT` | agents `.env` | 10 (0-100) | Chat messages in planner `recentConversation` and stage-0 builder history |
| `CLARIFY_TTL_MS` | agents `.env` | 180 000 (min 10 000) | Question expiry (checked on the next message) |
| `CLARIFY_MAX_QUESTIONS` | agents `.env` | 2 (1-5) | Questions per workflow before it fails |
| runtime timeout | `runTimeoutMs` from core `CHAT_RUN_TIMEOUT_MS` | core default 300 000; fallback 180 000 if absent ([planned/chat-runtime.ts:20](../../agents/openai-sdk/src/planned/chat-runtime.ts)) | `AbortSignal.timeout` per `advance` segment |
| Pending-plan revisions | constant | 3 ([runtime.ts:131](../../agents/openai-sdk/src/planned/runtime.ts)) | |
| Reconciliation timer | constant | 1 000 ms | |
| `EXECUTION_TICKET_TTL_MS` | core | 900 000 | Ticket/simulation validity |
| `CHAT_MAX_TEXT_CHARS` | core | 8 000 (max 60 000) | Request size entering the planner |

There is no cap on the number of transactions per stage; the 1 000 000-character stored simulation JSON bound and model/time budgets still apply.

## 8. Known issues / limitations / pending work

Verified against code at the line numbers given (handover section 10 items marked "(handover)").

1. **Token budget resets on every background resume.** `advance(id, opts, budget = {remaining: tokenBudget})` ([runtime.ts:73](../../agents/openai-sdk/src/planned/runtime.ts)); event/timer/startup re-dispatches call `dispatch(s.id)` with no budget ([runtime.ts:47, 194-198](../../agents/openai-sdk/src/planned/runtime.ts)). Only the first segment shares the planner's budget; there is no whole-workflow token cap. Similarly the run timeout is per segment.
2. **Planner output is semantically unvalidated.** Only shape/ids/limit are checked ([planner.ts:31-42](../../agents/openai-sdk/src/planned/planner.ts)); coverage of all original objectives relies on the LLM planner and the LLM reviewer (handover "planner grouping", reported).
3. **Pending-plan revisions can rewrite pending task text** under the id/dependency rules only ([runtime.ts:130-137](../../agents/openai-sdk/src/planned/runtime.ts)); builder-supplied text then becomes planner guidance for later builders and the reviewer. An invalid or disallowed revision throws and fails the whole workflow rather than being ignored; in `information`/`prepare` mode any `pendingTasks` also fails it ([runtime.ts:131](../../agents/openai-sdk/src/planned/runtime.ts)).
4. **Builder prose is persisted and fed forward.** `stage.summary = "Builder report: " + result.text` ([runtime.ts:156](../../agents/openai-sdk/src/planned/runtime.ts)) goes into `workflow.completed[].summary` for later builders and the reviewer. Text influenced by attachments/web content therefore propagates between stages (prompt-injection carry-over). Verified transaction statuses are stored separately, but both are in the same JSON.
5. **No code gate between dependent stages** (`s.index++` after failed/blocked, [runtime.ts:159](../../agents/openai-sdk/src/planned/runtime.ts)); dependency enforcement is by the builder/reviewer LLMs only. Subtasks are dispatched sequentially even when independent; no concurrency.
6. **Real identity persisted in workflow JSON.** `WorkflowState.host` ([store.ts:20](../../agents/openai-sdk/src/planned/store.ts)) stores wallet address, user id, Autopay session reference and firewall trace id in `agent_runs.workflow_json` (encrypted app DB). `initialHistory` and per-stage SDK conversations (masked) are also stored. Not a leak to the provider, but widens what a DB reader sees.
7. **Clarification answer correlation is optional.** `workflowReply` is optional; without it any message while `awaiting_user` is taken as the answer ([runtime.ts:211-213](../../agents/openai-sdk/src/planned/runtime.ts)) (handover: strict rejection not guaranteed).
8. **Single-host assumption.** Leases use an in-memory `held` set plus a DB flag ([store.ts:73-75](../../agents/openai-sdk/src/planned/store.ts)); multiple processes or a crash between `claim` and `release` rely on `resetLeases()` at startup. Chat-level idempotency for repeated `chat.send` after unknown delivery is not implemented (handover P2).
9. **Interrupted model call is never resumed.** Startup marks a `working` stage with no published ticket as `failed` (`interrupted_before_publication`) ([runtime.ts:186-193](../../agents/openai-sdk/src/planned/runtime.ts)); user must resend. Intentional, but means builder/reviewer work is lost.
10. **Actual gas fees are not persisted.** Parent gas accounting uses reviewed maxima ([workflow-limits.ts:33-47](../../core/src/transactions/workflow-limits.ts)); limits are only checked when a policy limit exists (line 23) and **only for planned runs** (`rootRunId`); the minimal runtime has no parent-request budget (handover P2).
11. **Model-controlled `mode` and revisions interact with prepare-only.** Safe direction only: `prepareOnly` can only downgrade to dry run. But a planner `information` plan runs the builder with `prepareOnly: true` and tools that can build transactions; the dry run is forced, yet simulations/attempt rows are still created.
12. **Planner and builder share the model/provider and the sanitized request**, including raw attachment prose that the firewall did not replace (section 6); there is no per-agent data minimisation beyond the planner not seeing host fields.
13. **Preview/partial-result presentation, large-batch storage (1 MB column) and swap re-quote** are handover items belonging to adjacent areas, still open.
14. **Test coverage is offline only** ([planned.test.ts](../../agents/openai-sdk/scripts/planned.test.ts), [planned-db.test.ts](../../agents/openai-sdk/scripts/planned-db.test.ts)); no live model/wallet regression matrix (handover P1).
