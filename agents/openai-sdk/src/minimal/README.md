# Minimal wallet agent

The default chat runtime with **one tool-using agent**. The agent receives the original
sanitized request, recent conversation, and clarification answers, decides its logical steps,
calls the existing MCP tools, and answers. There is no separate Planner or Answerer model call.
The SDK still makes another model call after a tool result when needed; "one agent" does not
mean "one API request".

This follows the SDK's [agent loop](https://developers.openai.com/api/docs/guides/agents/running-agents).
It reuses the existing provider configuration, MCP process, authenticated host metadata,
reference gate, encrypted application database, policy/simulation path, and wallet UI.
The agent adapter changes the model-facing build/preparation contracts; the core MCP/CLI
interfaces remain compatible. No database migrations, dependencies, or frontend changes are needed.

## Start it

Stop the backend currently occupying the API port, then from `E_2`:

```bash
cd core
npm run http:minimal
```

Start the existing frontend in another terminal:

```bash
cd E_2/frontend
npm run dev
```

Use the normal sign-in and chat page. Start a new chat for the cleanest comparison.
Backend logs identify the runtime as `minimal-wallet`. Existing chats/history remain available.
A pending clarification from the old runtime is cancelled and must be restated; an in-flight
run is not migrated between implementations.

Plain console flow logs include a short turn ID, stage, tool name, status/error code, and elapsed
milliseconds. For example (illustrative timing):

```text
[14:07:56.753] [minimal-wallet turn=be417c83] turn.start
[14:07:56.755] [minimal-wallet turn=be417c83] model.start | model=openai/gpt-oss-120b history=2 clarifications=0 maxTurns=6
[14:07:57.100] [minimal-wallet turn=be417c83] tool.start | tool=build_txn
[14:07:57.110] [minimal-wallet turn=be417c83] tool.end | tool=build_txn ms=10
```

Core selects this runtime by default with `npm run http`. The `http:minimal`
command explicitly selects it for that process through `CHAT_AGENT_MODULE`.

Model credentials/configuration are read from **`agents/openai-sdk/.env`**, just like the current
runtime: `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_BASE_URL`, and `OPENAI_API`. Do not put these in
frontend variables. Existing firewall, RPC, policy, simulator/Anvil, database/keyring, and auth
requirements still apply. Changing the agent does not fix failures in those services.

`EXECUTOR_MAX_TURNS` limits the SDK loop (default 6); `HISTORY_LIMIT`, `CLARIFY_TTL_MS`, and
`CLARIFY_MAX_QUESTIONS` retain their existing meanings. `PLANNER_MAX_STEPS` is unused here.

## Existing tools only

All 15 currently registered tools are exposed by default, as listed in `tools.ts`:

```text
read_chain, lookup_token, get_abi, get_sol_code, fiat_fetch,
build_txn, build_smart_txn, reference_calculator, resolve, extract,
propose_transaction, simulate_transaction, simulation_result,
execution_status, execution_transactions
```

An explicit `MCP_ALLOWED_TOOLS` in `agents/openai-sdk/.env` overrides that list. The runtime
deduplicates it and fails startup if any configured name is missing from the actual registry.
If you copied the older narrow example allowlist, add the existing builders/lookup tools when
testing transfers. Tools omitted from your list remain unavailable.

Unlike the old offline check's blanket prohibition on builders, this runtime intentionally
allows the existing unsigned builders so the model does not have to invent calldata. A builder
result does not authorize execution: only `propose_transaction` creates a reviewable ticket,
through the existing policy and simulation pipeline. `resolve` is available for explicit resolution;
its input placeholder is preserved because the tool resolves it itself. Ordinary tool calls still
resolve placeholders automatically. `extract` is available for web pages and JSON APIs; its existing
external-content firewall checks remain in place.

## Private transaction queue

`build_txn` and `build_smart_txn` append one validated unsigned transaction to an invocation-local
queue. Their model-facing response is only `{status: "queued", queuedCount: N}`. Resolved addresses,
wei values, calldata and call annotations stay inside the adapter, before output masking and tool
observations. The standalone MCP builders still return their normal unsigned objects.

After all builds, the agent calls `propose_transaction({})` for a send request or
`simulate_transaction({})` for a dry run. Their agent-facing schemas accept no transaction payload,
wallet or chain arguments. The adapter supplies the queued steps and the core handlers use the
authenticated host's connected wallet and chain. The adapter normalizes hex wei to decimal using
`BigInt`, adds the step kind and empty native calldata, and preserves smart-call annotations/tags.
Native transfers, exact ERC-20 transfers and arbitrary contract calls use the existing execution schema.

Builds and preparation are serialized in invocation order, including asynchronous reference resolution.
The queue holds at most ten items, and failed builds append nothing. Preparation freezes it: no later
build can change the batch. A successful dry run retains the frozen batch until the invocation ends,
so an explicitly requested proposal can use it; proposal still runs checks and simulation again.
Normal sends call proposal directly and do not need that extra dry run.

Proposal completion or preparation failure clears the queue. Invocation completion, clarification,
cancellation, timeout and transport errors discard it too; a late build cannot repopulate a cancelled
queue. Clarification resumes the same logical task with a fresh queue and rebuilds from the original
request plus saved answers. The queue is not persisted or shared across users, chats or invocations.

The orchestrator evaluates post-simulation gas policy once on the final successful candidate's complete
report. A simulated step failure still triggers the existing drop-and-replay behavior; the discarded
pass receives no post-policy check. Pre-batch amount policies and per-item policy denials are unchanged.

The signed-in account is represented to the model as `<ConnectedWallet>`. The host resolves that
alias and masks it on return. Existing firewall placeholders retain their normal behavior.

## Behavior and limits

- `prompt.ts` contains the complete system prompt, adapted from the current planner/executor/answerer.
- `agent.ts` owns the SDK loop and validates its final JSON. Plain malformed prose is never accepted
  as successful execution. Live-result replies require observed successful tool evidence.
- Proposal and simulation replies are rendered from actual tool receipts, including dropped steps,
  even if the model fails after the tool succeeds. This minimal formatter prioritizes the transaction
  receipt over an additional model-written explanation of a compound request.
- `tools.ts` adapts builder receipts and preparation schemas while calling the existing handlers. It enforces the allowlist,
  forwards authenticated identity, resolves/masks references, blocks repeated proposals in a turn,
  and stops further preparation after a denial/failure. The host does not retry the complete run.
- `runtime.ts` stores sanitized transcripts, runs, and pending questions in the existing database.
  `plan_json` holds only a version/context marker, with no fabricated plan steps. No `agent_steps`
  records are needed. Clarifications survive restart; safe reads may run again on resume.
- Pending tasks are cancelled if the connected wallet/chain or runtime changes. `/cancel`, question
  expiry, question limits, and concurrent-chat isolation are supported.
- A crashed tool call has an uncertain outcome. The runtime tells the user to check Activity and
  does not automatically replay it. This is not durable cross-turn proposal idempotency; the
  existing backend's idempotency limitations still apply.
- Dry-run versus proposal selection is an instruction followed by the model, not a deterministic
  proof of natural-language intent. Existing policy validation and human review/signing still matter.
- Exact token-unit arithmetic remains limited by the existing tools. `reference_calculator` uses
  floating point and is not an exact wei calculator. The prompt forbids using it for that purpose
  or guessing arithmetic on hidden values. Such requests may report a limitation. No new arithmetic
  or transfer tool has been introduced to hide this gap.
- A compact text transcript is replayed between turns; a complete SDK tool transcript is retained
  within the current SDK run only. Resume restarts reasoning with the original request and saved Q&A.
- SDK tracing is disabled. Tool receipts/evidence prevent specific unsupported action claims;
  they do not prove that every sentence of a model answer is factually correct.

## Verify

```bash
cd E_2/agents/openai-sdk
npm run typecheck
npm run test:minimal
```

Tests require no API key or RPC. They cover the actual SDK loop with a scripted model, existing
registry/builder/proposal handler composition, placeholder and host handling, denial/duplicate
guards, malformed replies, receipt recovery after model failure, SQLite restart/resume, cancellation,
wallet changes, and concurrent sessions. Policy execution is stubbed in the composition test;
these tests do not create real tickets, launch Anvil, or send transactions.

Manual checks in the UI:

1. `What is a wei?` — direct answer without tools.
2. `What is my ETH balance?` — a fresh `read_chain` result.
3. `Simulate sending 0.001 ETH to <your test recipient>. Do not propose it.` — simulation receipt,
   no signable ticket.
4. `Propose sending 0.001 ETH to <your test recipient>.` — build then propose, reviewable in Activity;
   nothing is sent without your wallet signature.
5. `Send ETH to <your test recipient>.` — amount question. Restart the backend, then answer it;
   the original request and answer should remain connected.
6. Try a transfer denied by your policy — a denial, never an automatic chain/recipient substitution.

Use your configured test network and policies for transaction checks. Real model quality and the
firewall/RPC/simulator/wallet path must be verified with your running services.
