# Minimal wallet agent

The default chat runtime with **one tool-using agent**. The agent receives the original
sanitized request, recent conversation, and clarification answers, decides its logical steps,
calls the existing MCP tools, and answers. There is no separate Planner or Answerer model call.
The builder owns conversation and tool selection. Each simulated attempt also receives a fresh,
compact intent-review call using the same configured model. The reviewer has no builder chat history.

This follows the SDK's [agent loop](https://developers.openai.com/api/docs/guides/agents/running-agents).
It reuses the existing provider configuration, MCP process, authenticated host metadata,
reference gate, encrypted application database, policy/simulation path, and wallet UI.
The agent adapter changes the model-facing build/preparation contracts; the core MCP/CLI
interfaces remain compatible. Migration 38 adds attempt/provenance records; the existing frontend
wallet runner receives reviewed tickets over the chat event stream.

## Reviewed handoff and wallet progress

Builders return queue acknowledgements only. `simulate_transaction({})` runs simulation and a fresh intent review.
The builder has no `execute_txn` tool. Host code publishes matching send results from the stored simulation;
prepare-only results emit `simulation_ready` and are read through `GET /chat/simulations/:id` after approval.
Construction mistakes return `rebuild_required` (three corrections maximum). The reviewer cannot ask questions:
unverifiable construction produces `cannot_proceed`. User gas conditions produce advisory warnings, not rebuilds;
configured policies remain enforced. Other explicit conditions, including all-or-none, remain intent requirements.
Warnings are persisted in the review and shown before wallet handoff.

Migration 39 adds per-item waiting/skipped states, partial completion, and durable wallet claims. One frontend
controller owns each ticket across Chat and Activity. This branch retains `claim → preflight → authorize → send` with per-step attempt IDs. It claims each item before opening MetaMask, saves and
reports its hash, then opens the next prompt without waiting for confirmation. Rejection skips only that item.
Submitted items are verified independently, including after cancelling the unsent remainder. Claims serialize
wallet prompts across tabs and do not automatically expire. A pre-hash reload never resends automatically; the existing verified-hash recovery route handles an interrupted signing attempt. Contract dependency confirmation gates are also deferred.

Simulation exclusions use fresh-candidate replay: remove actual failed items or eligible item-policy denials,
then recheck the remaining transactions in their original order. Recipient-type heuristics never discard an otherwise
successful self-transfer, token transfer or contract call. Report integrity, configured policies and the final intent
review still guard handoff. Publication reuses the final stored simulation without another simulation call.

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

## Tools

The underlying MCP server still has its existing 15 tools. In the chat agent, the host hides
`propose_transaction` and `execute_txn`; handoff follows approved simulation in trusted code:

```text
read_chain, lookup_token, get_abi, get_sol_code, fiat_fetch,
build_txn, build_smart_txn, reference_calculator, resolve, extract,
simulate_transaction, simulation_result,
execution_status, execution_transactions
```

An explicit `MCP_ALLOWED_TOOLS` in `agents/openai-sdk/.env` overrides that list. The runtime
deduplicates it and validates MCP names at startup. execution is not exposed as a model tool. Include `simulate_transaction` in custom allowlists.
If you copied the older narrow example allowlist, add the existing builders/lookup tools when
testing transfers. Tools omitted from your list remain unavailable.

Unlike the old offline check's blanket prohibition on builders, this runtime intentionally
allows the existing unsigned builders so the model does not have to invent calldata. A builder
result does not authorize execution: trusted host code creates a ticket only from the current approved
send attempt. `resolve` is available for explicit resolution;
its input placeholder is preserved because the tool resolves it itself. Ordinary tool calls still
resolve placeholders automatically. `extract` is available for web pages and JSON APIs; its existing
external-content firewall checks remain in place.

## Private transaction queue

`build_txn` and `build_smart_txn` append one validated unsigned transaction to an invocation-local
queue. Their model-facing response is only `{status: "queued", queuedCount: N}`. Resolved addresses,
wei values, calldata and call annotations stay inside the adapter, before output masking and tool
observations. The standalone MCP builders still return their normal unsigned objects.

After all builds, the agent calls `simulate_transaction({})` for both sends and dry runs.
The agent-facing preparation and handoff schemas accept no transaction payload,
wallet or chain arguments. The adapter supplies the queued steps and the core handlers use the
authenticated host's connected wallet and chain. The adapter normalizes hex wei to decimal using
`BigInt`, adds the step kind and empty native calldata, and preserves smart-call annotations/tags.
Native transfers, exact ERC-20 transfers and arbitrary contract calls use the existing execution schema.

Builds and preparation are serialized in invocation order, including asynchronous reference resolution.
The queue has no fixed transaction-count cap, and failed builds append nothing. Preparation freezes it: no later
build can change the batch. Simulation stores a frozen attempt snapshot and its result. Intent review
returns `approve`, `rebuild_required` or `cannot_proceed`, plus send/dry-run intent, findings and warnings.
An approved send with an eligible subset proceeds through trusted host code, which publishes the stored
batch without resimulation. A reviewed dry run never creates a ticket.

Publication, review-requested rebuild or terminal preparation failure clears the queue. Invocation completion, clarification,
cancellation, timeout and transport errors discard it too; a late build cannot repopulate a cancelled
queue. Clarification resumes the same logical task with a fresh queue and rebuilds from the original
request plus saved answers. Mutable queues are not shared across users, chats or invocations; their
frozen attempt snapshots are persisted for audit. A construction mismatch permits at most three
whole-batch rebuilds. Genuine policy/simulation outcomes or an unmet gas condition do not trigger rebuilds.

The orchestrator evaluates post-simulation gas policy once on the final successful candidate's complete
report. A simulated step failure still triggers the existing drop-and-replay behavior; the discarded
pass receives no post-policy check. Explicit item denials (`recipient_blocked`, `transaction_limit_exceeded`,
`unsupported_operation`) can be excluded. Aggregate amount/spending limits check the surviving subset;
they never remove extra valid items to fit a budget. Access, chain/account, invalid-policy, infrastructure
and integrity failures block the batch. This currently assumes independence while preserving order;
explicit user conditions such as all-or-none are still checked by the reviewer.

## Review, storage and wallet handoff

`transaction_attempts` groups attempts by the existing `agent_runs.id`, which can span clarification
turns. It stores immutable queue/source snapshots, the simulation link, review decision/comparison
evidence, correction count and lifecycle status. `reference_origins` stores scoped resolve/calculator/
lookup provenance; each reviewer packet includes only relevant origin chains and per-item inputs.
The full simulation, policy decisions, resolved JSON, executable subset and exclusions remain in
`simulation_results`. Superseded and unfinished attempts cannot publish. Restart abandons unfinished
approvals; published tickets keep the existing recovery behavior.

The reviewer checks intent, not configured policy. Its only tool is a restricted `reference_calculator`
that evaluates comparisons with exact rational arithmetic and returns booleans without exposing hidden
values. Builder conversion/encoding is trusted. Only concrete construction mistakes return for correction.
Reviewer failures cannot trigger user clarification; builder clarification remains available before simulation.

The host selects the current attempt from host state, rechecks owner/chat/wallet/chain, review,
snapshot integrity, simulation age and policy fingerprint, and atomically creates one ticket. Repeated
handoffs return that ticket. A stale review requires simulation/review again on the retained batch.
The frontend receives `ticket_ready`, fetches the ticket, shows all outcomes and starts wallet prompts
once. HTTP claims/hash reporting, WebSocket progress and independent chain verification track every item.

The signed-in account is represented to the model as `<ConnectedWallet>`. The host resolves that
alias and masks it on return. Existing firewall placeholders retain their normal behavior.

## Behavior and limits

- `prompt.ts` contains the complete system prompt, adapted from the current planner/executor/answerer.
- `agent.ts` owns the SDK loop and validates its final JSON. Plain malformed prose is never accepted
  as successful execution. Live-result replies require observed successful tool evidence.
- Validated final replies show the builder's user-facing text. Backend receipts control preparation
  status and whether a proposal/simulation reply is supported; optional legacy `evidence` labels
  do not authorize tools or establish execution facts. Reviewer findings reach the builder to summarize.
  Receipt templates recover missing, malformed or incompatible replies without replaying transactions.
- `tools.ts` adapts builder receipts and preparation schemas while calling the existing handlers. It enforces the allowlist,
  forwards authenticated identity, resolves/masks references, blocks repeated proposals in a turn,
  and owns the bounded construction-correction loop. Transport failures are not blindly replayed.
- `runtime.ts` stores sanitized transcripts, runs, and pending questions in the existing database.
  `plan_json` holds only a version/context marker, with no fabricated plan steps. No `agent_steps`
  records are needed. Clarifications survive restart; safe reads may run again on resume.
- Pending tasks are cancelled if the connected wallet/chain or runtime changes. `/cancel`, question
  expiry, question limits, and concurrent-chat isolation are supported.
- A crashed tool call has an uncertain outcome. The runtime tells the user to check Activity and
  does not automatically replay it. Handoff is idempotent within a task; a new user task is a new request.
- Dry-run versus proposal selection is an instruction followed by the model, not a deterministic
  proof of natural-language intent. Existing policy validation and human review/signing still matter.
- Exact builder token-unit arithmetic remains limited by the existing tools. The ordinary `reference_calculator` uses
  floating point and is not an exact wei calculator. The prompt forbids using it for that purpose
  or guessing arithmetic on hidden values. The review-only comparison adapter uses exact arithmetic.
- Reviewed runs allow up to four times `EXECUTOR_MAX_TURNS` to accommodate one initial construction
  plus three corrections; builder and reviewer token use share the existing per-turn token budget.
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

## Per-request Autopay

Enabling an Autopay session in Permissions makes it available; normal chat requests still use the connected wallet.
Select **Use Autopay for this request** in the chat composer to use the authorized Autopay wallet for that request.
The selection resets when the request finishes and remains selected while answering its clarification questions.
Prepare-only requests remain dry runs in either mode.

`chat.send` defaults to `executionMode: "wallet"`. Opted-in requests send `executionMode: "autopay"` and the session token
as a separate payload field. The backend validates ownership, network and session validity, then passes only the mode
and non-secret session reference to trusted tools. Simulation and its ticket retain that binding. The executor skips
ordinary tickets and never switches an Autopay ticket to a different session or wallet. The token stays out of model input.

## ERC-20 swaps and approvals

`swap_tokens` constructs Uniswap V3 exact-input, single-hop swaps with registered token and deployment addresses.
It checks the selected execution wallet's balance and allowance, discovers pools and quotes supported fee tiers at one
pinned block, and encodes a minimum output from `slippageBps` (default 50 = 0.5%, maximum 500 = 5%). Decimal amounts
are converted exactly; extra precision is rejected. Native ETH input is supported; native ETH output and multi-hop are not.

In chat this is a private builder. Its unsigned approval/reset/swap steps enter the existing turn queue and only a queue
receipt reaches the builder model. `simulate_transaction({})` simulates the sequence on one fork, then the fresh reviewer
checks the original amount reference, token pair, slippage and output conditions. Send requests publish the approved stored
result; prepare-only requests publish a read-only preview. No swap tool directly proposes or publishes a transaction.

Approvals are exact, with a zero reset for a nonzero insufficient USDT allowance. They obey per-transaction token limits,
but are not counted as additional token transfers against prompt/day/month totals. Confirmed spending still comes from receipts.
Dependencies are included in the intent hash and stored requests. A failed/excluded approval removes its dependent steps;
unrelated transfers can continue. The wallet runner waits for approval confirmation before offering the dependent swap.
While a prerequisite is pending, the shared runner reads its persisted status once per second. This wait is independent
of the transaction view's lifecycle; WebSocket updates continue to render live progress in the view.
Autopay uses its explicitly authorized wallet and the same dependency guards.

This integration uses one reviewed batch, replacing the source branch's separate approval/continuation tickets. It does not
silently re-quote or change calldata after review. The fixed minimum output is enforced by the router; if conditions change,
preflight or execution can fail. To obtain a new quote, prepare a new request. This also makes prepare-only swaps available.

Permissions lists recent approvals found in confirmed app transactions for the signed-in wallet and reads current allowance
on-chain. Revocation sends `approve(spender, 0)` after an explicit wallet confirmation, then verifies the receipt and a zero
allowance. Approvals made outside the app, older than the bounded history scan, or from a different wallet may be absent.

The optional [planner-assisted runtime](../planned/README.md) is selected with
`npm run http:planned` from `core/`. `http:minimal` keeps this runtime. Neither
runtime imposes a fixed transaction-count cap; existing payload/time/token and
configured policy limits continue to apply.

### Exact token amounts

Use `to_base_units` for decimal token amounts needed by smart-call atomic-unit parameters.
It verifies token decimals, saves an exact integer reference, and records provenance for
review. Native/swap builders continue taking decimal amounts. The ordinary calculator
remains floating point. See the [conversion contract](../../../../docs/exact-amount-conversion.md).
