# Minimal wallet agent

The default chat runtime with **one tool-using agent**. The agent receives the original
sanitized request, recent conversation, and clarification answers, decides its logical steps,
calls the existing MCP tools, and answers. There is no separate Planner or Answerer model call.
The SDK still makes another model call after a tool result when needed; "one agent" does not
mean "one API request".

This follows the SDK's [agent loop](https://developers.openai.com/api/docs/guides/agents/running-agents).
It reuses the existing provider configuration, MCP process, authenticated host metadata,
reference gate, encrypted application database, policy/simulation path, and wallet UI.
No tool definitions, database migrations, dependencies, or frontend changes were added.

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

## Chat attachments

Use the paperclip to attach one PNG, JPEG, or PDF per message. Core accepts
files up to 10 MB and PDFs up to 20 pages. The message and extracted text must
fit the configured chat text limit. A file sent without a message is summarized.

PDF.js is installed with Core's npm dependencies and requires Node 22.13 or
later for PDF extraction. Install `tesseract` with English language data for
images and `pdftoppm` from Poppler for scanned PDF pages. On Debian or Ubuntu,
the packages are `tesseract-ocr`, `tesseract-ocr-eng`, and `poppler-utils`.
Both commands must be on the Core process's PATH.

Core stages the upload briefly and sends the extracted text through the input
firewall before the agent sees it. Digital PDFs follow the page's embedded
reading order, which can differ from the visual order on complex layouts.

## Existing tools only

All currently registered tools are exposed by default, as listed in `tools.ts`:

```text
read_chain, lookup_token, get_abi, get_sol_code, fiat_fetch,
build_txn, build_smart_txn, reference_calculator, resolve, extract,
propose_transaction, swap_tokens, continue_swap, simulate_transaction, simulation_result,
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

The only value adaptation is converting a hex `steps[].value` into the equivalent decimal wei
string before `propose_transaction` / `simulate_transaction`. This uses `BigInt` after reference
resolution and addresses the existing builders' hex-versus-proposal-decimal mismatch. It does
not convert an ETH amount to wei or change token decimals, recipients, calldata, or amounts.

The signed-in account is represented to the model as `<ConnectedWallet>`. The host resolves that
alias and masks it on return. Existing firewall placeholders retain their normal behavior.

## Behavior and limits

- `prompt.ts` contains the complete system prompt, adapted from the current planner/executor/answerer.
- `agent.ts` owns the SDK loop and validates its final JSON. Plain malformed prose is never accepted
  as successful execution. Live-result replies require observed successful tool evidence.
- Proposal and simulation replies are rendered from actual tool receipts, including dropped steps,
  even if the model fails after the tool succeeds. This minimal formatter prioritizes the transaction
  receipt over an additional model-written explanation of a compound request.
- `tools.ts` retains the registry schemas and calls the existing handlers. It enforces the allowlist,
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
