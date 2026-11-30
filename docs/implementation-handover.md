# Implementation handover

**Updated:** 1 December 2026  
**Branch inspected:** `single_agent_and_planner_agent`  
**Implementation baseline:** `aa4dce1`, plus the incoming `26a42e8`/`f7ce805` merge and local verification fixes documented below

**Scope:** current local wallet-agent implementation, its two runtime architectures, the reviewer/swap/Autopay integration, and remaining work.

This describes implemented code, not a production-readiness certification. The earlier
[single-agent branch changes](single-agent-branch-changes.md) document describes the
historical snapshot through `5a0155a`. Its ten-transaction limit and some deferred-work
statements have since been superseded. Use this handover for current behavior and that
file for integration history.

## 1. What is implemented

- Exact token-to-base-unit conversion via `to_base_units`, with verified decimals and saved provenance.
- Builder-written chat replies with receipt-backed status/fallbacks and concise workflow completion messages.
- Multiple prompt attachments and updated contact/address/transaction-hash firewall handling, integrated with planner clarification metadata.
- Two selectable chat runtimes: minimal builder/reviewer and planner-assisted builder/reviewer.
- Shared startup outside both architectures; each runtime owns its coordinator/extra agents.
- Host-owned transaction construction queue; the model receives confirmations/counts instead of unsigned transaction JSON.
- Policy checks, fork simulation, eligible-subset preparation, persistent simulation records, and a fresh intent reviewer.
- Publication of an approved stored simulation without another simulation at publication.
- Reviewed prepare-only previews without execution tickets or wallet signing.
- Individual wallet rejection, fast advancement after hash acknowledgement for independent transactions, durable claims and receipt verification.
- Explicit approval/reset/swap dependencies and continuation after prerequisite confirmation.
- Per-request Autopay opt-in, separate execution-wallet selection, and session-bound tickets.
- Registered ERC-20/native-input Uniswap V3 swaps, exact approvals, slippage bounds, and token-approval/revocation UI.
- Persistent planner workflow state, clarification resumption, background continuation and owner-scoped workflow updates.
- Removal of the fixed ten-transaction limit across queue, schemas, reports, routes and database constraints.

The application services run locally. Model providers, chain RPCs, Etherscan, fiat data
and web extraction can still access external services. Local deployment does not imply
offline execution or a locally hosted model.

## 2. Repository map and ownership

| Area | Responsibility / starting files |
| --- | --- |
| `core/src/chat/` | Firewall-first chat service, runtime interface, host context, reference gate and owner-visible rehydration. |
| `core/src/http/` | Authenticated REST server, WebSocket dispatcher, routes/controllers and runtime loading. |
| `core/src/mcp/` | Tool registry, trusted per-call identity and MCP runtime composition. |
| `core/src/orchestrator/` | Deterministic policy/simulation/preparation pipeline and original-to-executable step mapping. |
| `core/src/simulator/` | Anvil fork sessions, state reads, transaction simulation and reports. |
| `core/src/transactions/` | Review snapshots, origins, attempts, stored-result publication and parent workflow limits. |
| `core/src/execution/` | Claims, wallet authorization, hash reporting, receipt verification and events. |
| `core/src/autopay/` | Autopay wallet/session selection, encryption, arming, execution and audit. |
| `core/src/db/`, `core/src/repositories/` | Application migrations and persistent records; encrypted vault access. |
| `agents/openai-sdk/src/shared/chat-runtime.ts` | Common configuration, model provider, DB adapter, MCP connection and reviewed wallet builder setup. |
| `agents/openai-sdk/src/minimal/` | Reused builder/tool adapter/reviewer plus the minimal request lifecycle. |
| `agents/openai-sdk/src/planned/` | Tool-free planner, persistent workflow store, code coordinator and planned entry point. |
| `input_firewall/` | Python input checks and entity preparation; communicates with core over stdio. |
| `frontend/src/features/chat/` | Chat requests, workflow subscriptions and later clarification/result delivery. |
| `frontend/src/features/execution/` | Shared controller, wallet runner, previews, transaction display and approvals UI. |
| `contracts/` | Published JSON contracts; keep them aligned with runtime Zod schemas. |

There are separate npm packages for `core`, `agents/openai-sdk` and `frontend`. The root
package is not an npm-workspaces build that replaces those package commands.

## 3. Selecting an architecture

From `core/`, choose one backend entry point:

```bash
npm run http:minimal
# OR
npm run http:planned
```

`npm run http` uses `CHAT_AGENT_MODULE`; its code default selects minimal. The explicit
scripts select the relevant runtime without editing the environment file.

```text
core HTTP/WebSocket host
  └─ dynamically loads createChatAgentRuntime
       ├─ minimal/chat-runtime.ts → shared setup → createMinimalRuntime
       └─ planned/chat-runtime.ts → shared setup → planner + createPlannedRuntime
```

Shared setup accepts a `RuntimeDefinition` with a name and `createRuntime` factory.
There is no central `planned: boolean` architecture switch. To add another architecture,
create its own entry point/coordinator and pass its factory to shared setup. Add an explicit
launch script if needed. Continue using core's authenticated host/reference/execution ports.

The common wallet builder, tools and reviewer still live under `minimal/` and are reused
by planned. Only startup was extracted to `shared/`; this was not a full relocation of
all reusable agent components. A future architecture can compose extra agents in its own
entry point. A generic factory for an entirely different builder has not been added.

### Minimal behavior

Minimal still handles the whole request in one builder invocation, with its bounded recent
history and saved clarification answers. It receives no planner context and performs no
planner-driven subtask dispatch. Its lifecycle implementation and base builder prompt were
preserved during the shared-startup extraction. Clarification starts a fresh queue and
rebuilds the request using saved answers.

Minimal continues using core for the tools, simulation, policies, persistence, tickets and
verification. The globally requested batch-cap removal also affects minimal. The shared
reviewer includes conditional workflow instructions, but minimal supplies no workflow packet.

### Planned behavior

1. The planner sees the sanitized original request, attachment evidence, bounded recent
   conversation and a short capability description. It has no tools or detailed MCP schemas.
2. It returns `organizedRequest`, global `constraints`, a mode hint and logical subtasks
   with IDs, tasks, backward dependency hints and completion criteria.
3. Code validates IDs/dependency ordering and `PLANNER_MAX_STEPS`. It does not prove that
   the LLM preserved every semantic detail. Original instructions remain authoritative.
4. The coordinator invokes the same builder with the original **and** organized request,
   active scope, prior outcomes, remaining objectives, relevant origins and saved answers.
5. A send stage with a ticket waits for settlement before the next logical stage starts.
   Independent transactions *within* that ticket retain fast hash-acknowledgement advancement.
6. Failed/partial outcomes reach the next builder. It can report a dependent task blocked
   while continuing independently authorized work. Infrastructure/cancellation/budget errors
   can stop the workflow; continuation is not unconditional after every error.
7. Only the active stage's detailed conversation is carried through clarification. Later
   stages receive structured prior outcomes and builder reports, not all previous SDK history.
8. Chat displays compatible validated builder text instead of replacing it with a receipt
   template. Receipts still own preparation status, ticket publication and execution progress;
   optional legacy evidence labels are not authorization. Malformed/incompatible responses
   recover through receipt fallbacks. Reviewer warnings are available for the builder to
   summarize rather than appended to a valid answer. Verified per-stage summaries stay
   internal; settlement closes with `Request completed.` (or an explicit partial/unsuccessful
   message). No post-settlement LLM call is made. JSON validation does not verify every
   sentence of model prose; transaction state and details remain authoritative in Activity.

Grouping is semantic and model-selected. Conversion/payment examples are guidance, not
operation-name branching. A payment to several recipients can legitimately remain one
subtask containing multiple transactions. Five transactions do not necessarily mean five
planner subtasks. Subtasks are currently dispatched sequentially, even when their dependency
hints indicate independence; concurrent subtask execution is not implemented.

For `mode: prepare`, the logical tasks are combined into one preview stage. The builder
constructs the buildable sequence and calls simulation/review together. Missing exact inputs
still require clarification. Host code forces a dry run in this combined stage even if a
reviewer accidentally returns send authorization.

Pending-plan revisions are bounded to three. They retain the already-started prefix and
every pending objective's stable ID; duplicate IDs, forward references and deletion/replacement
of pending IDs are rejected. They are not unrestricted replanning.

## 4. End-to-end request and transaction flow

```mermaid
flowchart TD
  UI[Authenticated chat request] --> FW[Core ownership checks and input firewall]
  FW --> Choice{Selected runtime}
  Choice --> Minimal[Minimal: whole request]
  Choice --> Planner[Planner: organize request]
  Planner --> Coordinator[Code coordinator: active subtask]
  Minimal --> Builder[Builder with MCP tool descriptions]
  Coordinator --> Builder
  Builder --> Queue[Private host-owned build queue]
  Queue --> Simulation[Core policy checks and fork simulation]
  Simulation --> Saved[Persist simulation and attempt]
  Saved --> Reviewer[Fresh intent reviewer]
  Reviewer -->|Concrete construction mismatch| Rebuild[Empty active queue and rebuild; bounded corrections]
  Rebuild --> Builder
  Reviewer -->|Cannot proceed| Report[Report blocker]
  Reviewer -->|Approved prepare| Preview[Reviewed preview; no ticket]
  Reviewer -->|Approved send| Publish[Publish ticket from stored simulation]
  Publish --> Execution[Wallet runner or opted-in Autopay executor]
  Execution --> Verified[Hash acknowledgement and receipt verification]
  Verified -->|Planned runtime only| Coordinator
```

### Identity, prompt inputs and references

- REST receives the session bearer token. `/ws` authenticates first, and the dispatcher
  rechecks session authorization. User, SIWE wallet and chain come from that verified session.
- `chat.send` supplies chat ID, text, optional upload ID, execution mode and optional Autopay
  token. Optional `workflowReply` identifies the workflow/subtask/question version being answered.
- Core verifies ownership, applies run limits and firewall checks, then constructs `ChatHost`:
  user/chat/turn IDs, firewall verdict/trace, connected wallet/chain, allowed chains and the
  authorized execution-mode/session reference. The model does not choose that identity.
- PDF/OCR evidence is extracted and separately checked as external content. Web extraction
  results are untrusted evidence too. Source trust labels must survive organization.
- The builder receives placeholders and `<ConnectedWallet>` instead of private host identity.
  Authenticated MCP metadata carries host identity outside model-controlled arguments.
- The reference gate resolves known scoped references on tool input and masks known values
  on output. Contact/ENS references must pass through `resolve` before becoming addresses.
- Firewall, resolve and numeric-reference producers use the same configured encrypted vault;
  `reference_origins` in the application DB records derivation/provenance rather than a second
  copy of the placeholder-value store. There is no new document retrieval layer.
- Masking is a defined code boundary, not evidence of a completed privacy/security audit of
  every possible tool output. Rehydration gives real values back to the authenticated owner.

### Construction, simulation and review

Builders append validated unsigned steps to invocation-local memory. The adapter retains
source inputs, transaction order, item IDs, annotations, dependencies and swap quote evidence.
The model receives queue receipts, not transaction JSON to copy back into a simulator.
There is no draft-ID handoff in the current reviewed chat path.

The model calls `simulate_transaction({})`. Host code supplies steps, selected account and
chain, records the construction attempt, runs core preparation and associates the stored
simulation with that attempt. Account selection is resolved consistently for wallet/Autopay.

The fresh reviewer receives the original request, answers, source inputs/origins, all original
items including exclusions, outcomes and gas; planned adds its scope and prior-outcome context.
It does not receive the builder's complete conversation. Its only tool is an exact numeric
comparison helper, also named `reference_calculator` in its private tool namespace. The builder's
ordinary MCP calculator remains a separate floating-point implementation.

| Review outcome | Host behavior |
| --- | --- |
| `rebuild_required` | Persist mismatch; clear the active queue; return specific corrections to builder; at most three construction corrections. |
| `cannot_proceed` | Persist/report the blocker; no reviewer clarification or unchanged rebuild. Legacy decisions normalize conservatively. |
| Approve + dry run | Announce reviewed `simulation_ready`; no execution ticket. |
| Approve + send + executable items | Recheck ownership, snapshot, age and policy fingerprint; publish the stored result; announce `ticket_ready`. |
| Approve + no executable items | Report exclusions/no eligible transactions; no signable ticket. |

Builder conversion/encoding correctness is trusted; review compares intent references,
recipients, assets, functions, parameters, count/order and applicable conditions. It does
not independently enforce configured policy or prove general contract safety.

User-requested gas ceilings are advisory: warn and allow matching construction to proceed
so the user can decline the affected wallet request. Configured backend policies remain
mandatory. Non-gas intent conditions can prevent publication. A construction mismatch is
different from a correctly constructed transaction failing simulation or policy.

The reviewed chat model cannot call `execute_txn` or `propose_transaction` for handoff.
`execute_txn` can appear in observations as a host action. Core publishes without accepting
a model-selected simulation ID. `propose_transaction` remains a lower-level compatibility
API; calling it after a separate dry run prepares/simulates again. Do not introduce that
second preparation into the reviewed path.

### Exclusions, batch rules and fork state

Per-item policy denials and supported simulation failures can exclude affected steps;
prerequisite descendants are excluded/remapped as well. Unrelated valid items can survive.
Access, integrity, invalid-context/policy and infrastructure failures remain blocking.
Aggregate spending/amount rules evaluate the final executable candidate; they do not remove
extra valid items merely to make a denied batch fit a limit.

The active cumulative gas post-policy check runs on the final successfully simulated
candidate. There is no separate currently active per-item simulated-effects post-policy.
The policy interface could support future rules; that does not mean such rules exist today.

Exclusion preparation still uses fresh-fork drop/replay where needed. Do not claim a failed
step automatically restores all fork state, or that every step runs just once. Public
simulation and publication happen once per approved attempt, while replay/corrections can
produce more internal simulation work. Per-step snapshot rollback is deferred.

### Execution and progress

A ticket contains the approved executable subset and its original-position mapping. The
frontend fetches its full owner-visible transactions and simulation details. Reviewed sends
start wallet handoff automatically; they do not require an additional ordinary platform
approval before each wallet confirmation.

The shared Chat/Activity controller reuses jobs and serializes wallet prompts. The backend
adds durable wallet claims across tickets/tabs. The transition is:

```text
prepared → claiming → signing → submitted → confirmed / reverted / mismatch
                         rejection → skipped
```

Claim precedes preflight and wallet authorization. The wallet returns a hash; the frontend
reports it with the claim attempt ID. After backend acknowledgement, the next **independent**
transaction can prompt without waiting for mining. Explicit `dependsOn` prerequisites must
confirm first. Rejecting one wallet item skips that item and affected descendants, while
unrelated prepared items may continue. Cancelling the remainder does not undo submitted work.

Receipt verification checks the submitted transaction against the ticket and expected account,
chain and fork-block boundary. It persists outcomes and token-spending evidence, then emits
execution updates. A ticket/LLM success message alone is not proof of broadcast or confirmation.

Three different background responsibilities exist:

| Component | What it watches |
| --- | --- |
| Core `StepWatcher` | Submitted transactions awaiting chain verification; resumes persisted pending submissions on startup. |
| Frontend runner prerequisite wait | Persisted status while an explicit dependency is unconfirmed; not a React-view-owned callback. |
| Planned coordinator | Ticket settlement for active workflows, via execution events plus a one-second reconciliation timer for awaiting-execution workflows/expiry. |

These are not permanent monitors of every historical ticket. An ambiguous pre-hash outcome
keeps its claim; do not release it on a timer or automatically resend. Verified-hash recovery
exists. Backend leases assume the current single-host SQLite deployment, not multiple active
coordinator processes.

## 5. Tool contracts at a glance

Actual schemas live in [core's registry](../core/src/mcp/registry.ts) and its tool files.
The [chat adapter](../agents/openai-sdk/src/minimal/tools.ts) deliberately changes visible
builder/preparation contracts; raw MCP outputs are not identical to builder-visible outputs.

| Tool / consumer | Input and work | Model output / persistence |
| --- | --- | --- |
| `build_txn` / builder | Recipient address/reference and decimal ETH amount/reference; exact native conversion. | Queue confirmation/count. Unsigned step stays private; source/step snapshot is persisted when an attempt begins. No standalone persisted draft is required. |
| `build_smart_txn` / builder | Contract, verified function/types, parameters, aligned tags and optional native ETH value. Encodes and validates annotations/calldata. Token amounts in parameters must be exact atomic units; use `to_base_units` for decimal source amounts. | Queue receipt; calldata and resolved values stay private. Snapshot/annotations persist with the attempt/simulation. |
| `swap_tokens` / builder | Registered input/output symbols, decimal amount/reference, chain and slippage. Checks RPC chain and selected wallet balance; pins reads/quotes to one block; finds a quote; builds exact approval/reset/swap dependencies. | Queue count, added count and slippage receipt; full quote/steps stay host-side and relevant quote facts reach reviewer. Failed construction can stop before any simulation exists. |
| `resolve` / builder | Contact/ENS/reference and optional chain; authenticated resolution. | Public-address placeholder for later tools; mapping in vault and relevant provenance in `reference_origins`. |
| `to_base_units` / builder | Decimal amount/reference, token symbol/contract or ETH, and optional chain. Uses registry/on-chain decimals and bounded rational arithmetic; re-evaluates recorded calculator provenance. | Saves an exact uint256 integer string in the vault; returns a reference and unit/asset evidence. Origin persists in the app DB and follows the reference to review. |
| `reference_calculator` / builder | Expression using numeric references/constants; ordinary floating-point arithmetic/comparisons. | Saved numeric placeholder and expression; numeric mapping in vault, origin retained for review. Not suitable for exact base-unit conversion. |
| `lookup_token` / builder | Symbol/deployment key and chain. | Public registry address/decimals or deployment metadata. No live token discovery; no dedicated business-state write. |
| `read_chain` / builder | Supported account/token/transaction/contract read. | Structured read result with private numeric values saved as references where supported; read/provenance handling is operation-specific. |
| `get_abi`, `get_sol_code` / builder | Contract/chain and optional function/filter; verified explorer lookups. | ABI/source data; external data is not authority to execute. No transaction is queued. |
| `fiat_fetch`, `extract` / builder | Rate pair or URLs/extraction limits. | Read result/evidence; extraction has its own firewall and resource bounds. |
| `simulate_transaction` / builder | `{}` in reviewed chat; host injects queue/account/chain. | Review findings, simulation outcomes and exclusions; simulation and attempt/review records persist. Host may publish approved sends. |
| `execute_txn` / host only | Current approved attempt held by code. | One ticket from stored eligible simulation; never an LLM-selected ID. |
| `execution_status`, `execution_transactions`, `simulation_result` / builder | Owner-scoped existing ticket/simulation ID, or supported listing options. | Statuses/codes/step views rather than full private transaction payloads. |
| Reviewer `reference_calculator` | One exact rational comparison, resolving hidden-number provenance. | Boolean comparison result; expression/result or error-code evidence accompanies review. |

Read tools can still produce observations, optional advanced traces, or abort records; the
absence of a dedicated business-state write is not a promise of zero logging.

Swaps support native ETH **input**, registered ERC-20 input/output, exact-input single-hop
routes, and configured fee tiers. Native ETH output, multi-hop and automatic re-quoting after
approval are not implemented. Default slippage is 50 bps; maximum allowed is 500 bps.

## 6. State, IDs and database ownership

| Identifier | Meaning |
| --- | --- |
| `chatSessionId` | Owner-scoped conversation. |
| `turnId` | One chat submission/firewall/trace correlation; not the whole multi-turn task. |
| `agent_runs.id` / workflow root ID | Parent task across questions; planned keeps all stages under this root. There is no separate required `cycleId` field. |
| Child `taskId` | Planned stage-specific construction scope, derived from root ID and stable stage ID; prevents published stages being reconstructed as the next stage. |
| Construction attempt ID | `transaction_attempts.id`; snapshot, simulation, review and correction lifecycle. |
| `simulationId` | Stored preparation result. Reviewed publication uses that result's ID as the ticket ID. A dry-run simulation can exist without a ticket. |
| Wallet `attemptId` / claim ID | Ownership of one wallet prompt/report attempt. Different from the construction-review attempt ID. |
| Transaction hash | Broadcast evidence subsequently verified against its exact ticket step. |

| Storage | Current responsibility |
| --- | --- |
| Application DB, configured by `APP_DB_PATH` | Agent sessions/messages/runs/steps, auth, policy, attempts/origins, simulations, execution records/claims, Autopay records and optional traces. Default path is `core/data/app.db`; environments can use another file. |
| Vault DB, configured by `VAULT_DB_PATH` | Scoped placeholder-value mappings and numeric-reference allocation. Default is `core/data/firewall_vault.db`. Python uses core's vault bridge; it does not open this DB directly. |
| In-memory invocation queue | Unsigned construction buffer only; cleared/frozen according to the invocation lifecycle. It is not a durable pending-wallet queue. |

Both application and vault databases use the encrypted SQLite connector. Production keys
are random 32-byte values held in the OS credential store, with configured service and
DB-path-derived account binding. Plain `sqlite3` cannot inspect them. `.env` supplies paths
and provider configuration, not those database encryption keys. Backups require the
corresponding credential material/path binding as well as the database files.

Autopay has an additional encryption hierarchy: master KEK in the configured OS keyring or
restricted secret file, per-wallet DEK, passphrase-derived wrapping and session-token-derived
wrapping. The raw `aps_…` token is a secret; its hash/session reference is not the signing
secret. Do not copy credentials, raw tokens or decrypted keys into handover documents/logs.

### Relevant application migrations

| Version | Change |
| --- | --- |
| 37 — `confirmed_token_spending` | Receipt-derived token-spending evidence on transaction status records. |
| 38 — `transaction_intent_review` | Construction/review attempts and reference origins. |
| 39 — `transaction_wallet_progress` | Skipped/partial states and durable wallet claims. |
| 40 — `planned_workflows` | `agent_runs.workflow_json`, `agent_steps.runtime_json`, and `transaction_attempts.root_run_id`. |
| 41 — `unbounded_transaction_batches` | Removes the old step-position DB cap while preserving references/claims. |

`simulation_results` retains raw intent plus resolved host records, reports, policy outcomes,
exclusions, executable handoff and safe result. `transaction_attempts` keeps immutable source
snapshots, attempt/correction numbers, status, simulation/review links and policy fingerprint.
Planned state stores original/organized input, stage position/status, answers, active history,
ticket links and ownership/lease information. Host-verified transaction statuses are distinct
from builder-reported reasoning.

Startup applies pending migrations. Do not rename shipped migrations, manually relabel
history, or wipe DBs as a routine fix. The earlier migration-26 mismatch was resolved in the
development environment; a database reset is not part of ordinary startup/deployment.

### Queue, clarification and recovery boundaries

- The queue is per invocation and freezes at preparation. Failed builds append no partial output.
- A concrete correction empties it; rebuild the active scope. Publication, terminal failure,
  cancellation, clarification and disposal discard mutable construction data.
- Minimal clarification rebuilds the whole request from original input plus saved answers.
- Planned clarification rebuilds only the active stage and retains completed/published stages.
- Stale supplied workflow/question metadata is rejected. That metadata is optional; strict
  rejection of every uncorrelated answer is not guaranteed by the current protocol.
- Published planned stages reconcile stored tickets after restart. An interrupted model call
  without a published ticket stops explicitly rather than automatically replaying tools.
- `/cancel` stops future stages/new wallet authorization. An already-open wallet prompt may
  still be signed; submitted transactions continue verification and cannot be undone.

Parent workflow publication checks prevent splitting a request from resetting configured
prompt budgets. Earlier confirmed native/token spending is combined with the new candidate;
token usage uses recorded receipt evidence. Configured cumulative gas uses conservative
reviewed maxima for earlier mined transactions because verification does not currently persist
actual gas fees for this purpose. Separate historical daily/monthly checks still exist in core.

## 7. HTTP, WebSocket and frontend contract

Paths below are backend paths; the development frontend commonly reaches them through `/api`.

| Surface | Purpose |
| --- | --- |
| `/auth/signup`, `/auth/login`, `/auth/nonce`, `/auth/siwe`, `/auth/me`, `/auth/logout` | Account and wallet authentication/session lifecycle. |
| `/health/live`, `/health/ready` | Process/readiness checks; firewall warm-up can delay readiness. |
| `POST /chat/uploads` | Owner-scoped PDF/image upload referenced later by `uploadId`. |
| `GET /chat/simulations/:id` | Owner-visible reviewed simulation details; not a route to authorize unreviewed results. |
| `GET /execution/tickets/:id` | Owner-visible ticket, unsigned requests, simulation and progress. |
| `POST /execution/tickets/:id/steps/:n/claim` | Claim a wallet step; optional replacement claim reference. |
| `POST /execution/tickets/:id/steps/:n/authorize` | Authorize wallet invocation using its `attemptId`. |
| `POST /execution/tickets/:id/steps/:n` | Report `txHash` and `attemptId`; acknowledgement precedes mining confirmation. |
| `POST /execution/tickets/:id/steps/:n/release` | Release an unauthorized/definitively rejected wallet attempt. |
| `POST /execution/tickets/:id/steps/:n/recover` | Recover an interrupted signing attempt with a known hash. |
| `POST /execution/tickets/:id/reject` | Cancel eligible unsent remainder, subject to current claim state. |
| `/chat/runs/*`, `DELETE /chat/sessions/:id` | Active prompt status/stop and chat deletion; avoid assuming chat deletion erases submitted chain activity. |
| `/chat/transactions`, `/chat/transactions/stats/month`, `/chat/transactions/:ticketId/flow` | Owner transaction history, statistics and flow visualization. |
| `GET /chat/transactions/approvals` | Current allowance reads for approval candidates found in this app's confirmed history. |
| `/policy`, `/policy/across-wallets`, `/policy/unlock`, `/phonebook/*` | Policy editing/unlock, contacts and blocked-address management. |
| `/autopay`, `/autopay/enable`, `/autopay/disable`, `/autopay/results*`, reveal/withdraw routes | Autopay session/wallet/result operations. Disabled feature routes still report availability explicitly. |

Execution remains a `node:http` handler mounted inside Express **before** its JSON parser.
It owns its body limit/parsing and error envelope. This has not been consolidated into the
other Express controllers. HTTP step routes now accept safe positive positions above 99.

WebSocket `/ws` message families:

- `auth` establishes the session; `replyTo` correlates requests/responses.
- `chat.create`, `list`, `rename`, `history`, `send`, `cancel`, and seed-review/settings/trace operations.
- A chat turn emits `chat.accepted`, status/warning messages, then answer/question/blocked/error.
  Agent status includes `simulation_ready`, `ticket_ready`, review and progress events.
- `chat.workflow.subscribe`/`unsubscribe` provides owner-scoped `chat.workflow.update` snapshots.
  These deliver later stage state after the original `chat.send` has finished; chat refreshes
  persisted history for later questions/results and forwards ticket/preview announcements.
- `ticket.subscribe`/`unsubscribe` delivers `ticket.update` snapshots. `ticket.verify_step` and
  `ticket.watch_submitted` support verification/progress; receipt watchers also operate backend-side.

The frontend shares its execution controller between Chat and Activity. Reconnect snapshots
and job/claim deduplication matter: a repeated announcement is not fresh authorization to send.
MCP agent-to-tool calls use a separate stdio child process; that is not another frontend WebSocket.

Autopay is selected **per prompt**, not by merely having an enabled wallet session. Its raw token
travels outside prompt text. Trusted selection validates owner, live session, wallet and chain;
stored simulation/ticket bind that mode/session. Autopay tickets stay out of MetaMask's runner.
Expiry or a changed session must not silently switch execution to another wallet. The Autopay
executor has its own sequential verification/error behavior; wallet pipelining should not be
assumed to apply identically there.

## 8. Local operation and configuration

Prerequisites: Node compatible with package engines (at least 22.9), npm, the Python firewall
venv/models, Foundry Anvil for fork simulation, a working OS keyring and the required RPC/provider
configuration. Follow [firewall setup](../input_firewall/README.md) and each package's environment
example. Preserve existing `.env` files; do not overwrite them when copying examples.

Install dependencies independently when setting up a fresh checkout:

```bash
npm ci --prefix core
npm ci --prefix agents/openai-sdk
npm ci --prefix frontend
```

Run the backend from `core/` using the selected command in section 3. In another terminal:

```bash
cd frontend
npm run dev
```

Key configuration groups:

| Location | Relevant settings |
| --- | --- |
| `core/.env` | HTTP host/port/origins, SIWE domain/allowed chains/RPC, application/vault paths and keyring services, firewall Python paths/timeouts, simulator fork/session settings, execution RPCs/confirmation/TTL settings, Autopay settings and chat budgets. |
| `agents/openai-sdk/.env` | Model/provider/API key, MCP command/cwd/allowlist, history, builder turns/tokens, planner logical-step limit and clarification bounds. Shared startup explicitly reads this file. |
| `input_firewall/.env` | Python firewall/model configuration; distinct from agent and core configuration. |
| `frontend/.env` | API/WS locations, allowed chains and frontend RPCs. `VITE_*` values are browser-visible; never put private server credentials there. |

The default logical planner bound is six (`PLANNER_MAX_STEPS`, configurable up to twenty).
It limits objectives, not transaction count. Default model token budget is 100,000, history
limit ten messages and clarification question cap two; actual deployment files may override
these defaults. Check source configuration rather than assuming current secret env values.

There is **no fixed transaction-count cap**. Payload limits, model/turn/time budgets, positive
safe indexes, policy limits and builder structural validation remain. Stored simulation JSON
has a 1,000,000-character per-column bound. Cumulative per-step reports can grow quadratically;
large requests may hit that resource bound. The large-position HTTP test uses a compacted
fixture; it is not proof of unrestricted live 120-transaction simulation.

Read-only inspection through the encrypted DB tooling, from `core/`:

```bash
npm run db:query -- --session '<chat-session-id>' --table placeholders
npm run db:query -- --app --sql 'SELECT version,name FROM schema_migrations ORDER BY version'
npm run db:query -- --app --sql 'SELECT id,status,started_at FROM agent_runs ORDER BY started_at DESC LIMIT 20'
```

A missing keyring credential can surface as `VAULT_KEY_MISSING` in a restricted/headless process.
Use the correct OS credential context/path configuration; do not regenerate a key against an
existing encrypted file. Keep RPC credentials and raw tool/host records out of shared diagnostics.

### Resolved insufficient-USDC incident

The reported swap failure was traced to the previously configured Sepolia USDC entry
`0xDa317C1d3E835dD5F1BE459006471aCAA1289068`. The current registry uses
`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`, with six decimals. Read-only diagnosis
confirmed the request amount was `0.0001`, Autopay was off, and the selected wallet had a
balance in the latter contract while the former returned zero. No personal wallet address
is needed in this handover. Registry regression coverage pins the corrected address.

Restart the backend/MCP child after changing registry code: it loads modules at startup.
Check exact token contract, network, selected wallet, placeholder value and pinned block
before interpreting `INSUFFICIENT_FUNDS`. ETH for gas and ERC-20 token balance are separate.

### Firewall/attachment merge verification (1 December 2026)

The incoming commits `26a42e8` and `f7ce805` add up to four attachments per prompt
(10 MB combined), a ten-attachment chat-session quota, capacity/discard endpoints and
group-upload cleanup. Typed text is checked as USER input and combined attachment
evidence as EXTERNAL input. `workflowReply`, request Autopay mode and ticket/preview
callbacks remain wired through the combined frontend/WebSocket/service path.

The Python stages are now numbered: canonicalization, secret/contact detection, entity
preparation, then injection classification. Vault mappings are committed only after
classification accepts the input. Vault schema 10 adds person/unclassified categories;
new contact/person references are `<PlaceholderContactNameN>`/`<PlaceholderNameN>`.
Existing reference formats remain supported. Saved phonebook names are distinguished
from unsaved people; invalid-checksum address-like values require user input. The
PERSON detector preserves listed Ethereum terms and standard numbers. This allowlist
is a heuristic, not a full semantic guarantee; bare 40-digit hex strings can be ambiguous
with amounts. New phonebook entries normalize to lowercase and prohibit whitespace.

Verification corrected missing new-prefix provenance traversal, uppercase `0X` hash
masking, Python casefold versus phonebook lowercase mismatch, and ambiguous legacy
contact lookup/update/delete. Existing per-user pending-upload and 200 MB aggregate
memory guards were restored alongside the incoming quotas. Failed inserts consume no
quota; consuming/discarding/expiring pending files releases memory. Legacy contacts
that normalize to the same identity must be disambiguated rather than selecting a
recipient arbitrarily; exact-name deletion lets users remove one such entry.

The existing firewall virtual environment was missing the newly declared `eth-keys`
dependency; it was installed there. Other checkouts must install their updated firewall
requirements. Restart backend/MCP/Python workers after merging; no database reset is
required. Vault migrations apply on writable open. Runtime architecture, reviewed
publication, wallet controller and exact conversion behavior remain unchanged.

## 9. Validation status and commands

Previously completed implementation/refactor checks:

- Agent package typecheck and 49 tests: 24 minimal, 15 reviewer, nine planned lifecycle,
  one planned DB persistence test.
- Frontend typecheck and 92 tests.
- Selected core policy, preparation/replay, tool, schema, publication, migration, HTTP and
  WebSocket suites, including wallet rejection/progress, root-budget checks, step 100 and
  owner-scoped workflow updates.
- Token-registry checksum/address tests after the USDC correction.

The exact-conversion implementation additionally passed core and agent typechecks,
10 converter tests, the 22-test MCP cancellation suite, 24 minimal tests, 17 reviewer
tests, nine planned lifecycle tests and one planned persistence test. Selected core
execution-tool, calculator, reviewed-execution and token-registry suites also passed.
Conversion coverage includes encrypted persistence, exact calldata, decimal precision,
uint256 bounds and rejection of floating-point reuse of converted references.

The reply-rendering change passed agent typecheck, 27 minimal tests, 17 reviewer tests,
11 planned lifecycle tests and one planned persistence test. These cover builder text
preservation, receipt fallback, unsupported outcome kinds, read-only answers, gas warnings,
preview visibility, partial/failed settlement and completion without another model call.

Merge verification passed all three package typechecks, 56 agent tests, 95 frontend
tests and 47 Python firewall tests (including real local detector/model-configuration
checks). Selected core suites covered chat, WebSocket handling, uploads, phonebook,
vault migration, reference gates, calculators, exact conversion, review publication
and Autopay; affected suites were rerun after the fixes. New regression cases were
first reproduced failing. One image/scanned-PDF OCR test was skipped because Tesseract
and Poppler were unavailable; digital PDF extraction and multi-file forwarding passed.

The complete repository suite and fresh live model/wallet execution were not run for
this change. Offline fakes cannot establish live model interpretation, liquidity, RPC
consistency or extension behavior.

Repeatable checks, each from the indicated package:

```bash
# agents/openai-sdk/
npm run typecheck
npm run test:minimal
npm run test:planned
node --import tsx scripts/minimal-review.test.ts

# core/
npm run typecheck
npm test

# frontend/
npm run typecheck
npm test
npm run build
```

Core integration/E2E commands can require Anvil, configured RPCs and explicit test flags;
inspect their scripts/fixtures before running against a real environment. Do not equate a
simulator fork transaction with authorization to send from a funded real account.

## 10. Pending work and acceptance criteria

Priorities below are a proposed handover order. “Confirmed” means supported by current code;
“reported” needs reproduction. Deferred/optional items are not commitments to expand scope.

| Priority | Item / current status | Next action and done condition |
| --- | --- | --- |
| Done | **Exact amount-conversion tool — implemented.** `to_base_units` resolves numeric references, verifies decimals, preserves exact integer strings and saves unit/source provenance; both runtimes expose it and reviewer follows its origins. | See [conversion contract and tests](exact-amount-conversion.md). Keep custom-token live RPC checks in the regression matrix. General exact arithmetic and reconstruction of legacy rounded values without provenance remain outside this conversion API. |
| Done | **Conversational reply rendering — implemented.** Validated builder text is displayed; receipt status and fallback recovery stay authoritative. Optional evidence labels no longer reject reasonable prose. Technical stage messages are omitted; completion is concise, with partial/failure distinguished. | Live-check wording and exclusions/warnings in both runtimes. Model prose is not a transaction-state authority. Structured `workflowOutcome`/`pendingTasks` are still required when changing future workflow scope; text embedded in a sentence is not a control field. |
| P1 | **Live regression matrix — incomplete.** Latest commit reports convert-and-send progress, but broad end-to-end coverage is not established. | Validate both runtimes with real configured models and a test wallet: native/token sends, exclusions, one-item rejection, approve→swap continuation, fixed-amount swap→pay, prepare-only, Autopay, reconnect and restart. Record model/network/contract and actual observed results. |
| P1 | **Firewall/privacy critical audit — still outstanding.** Earlier user request was not completed by the planner work. The full builder SDK result dump was removed; the reviewer `console.log` dump remains. | Audit source trust, reference scoping/collisions, mask/rehydration boundaries, external extraction, host metadata and logs. Replace unbounded result dumps with structured redacted diagnostics. Add meaningful cross-user/chat and adversarial fixtures; document findings separately. |
| P2 | **Planner grouping and wording consistency — reported.** “Convert” vs “swap”/token recognition and five-independent-operation grouping need evaluation. Several recipients in one payment task is intentionally valid. | Add semantic fixtures distinguishing one multi-recipient objective from unrelated objectives; preserve all original constraints/references. Inspect actual plans and builder/reviewer outputs before changing examples. Do not hardcode a split for each transaction or keyword. |
| P2 | **Preview/detail and partial-result presentation — reported UI gap.** Reviewed previews exist; parity/readability across Chat and Activity still needs a live review. | Show original/excluded/executable positions consistently, separate simulation eligibility from execution success, and make warnings/gas/approvals/dependency waits understandable. Confirm prepare-only never offers unintended signing. |
| P2 | **Large-batch storage/performance — confirmed limit.** Count caps are gone, but cumulative reports can exceed the 1 MB storage bound. | Reduce report duplication or version the storage model while preserving every original outcome, review evidence and executable item. Benchmark growing requests; retain explicit resource errors and avoid silent truncation or a replacement arbitrary count cap. |
| P2 | **Resume/recovery edge cases — partly implemented.** Published-stage reconciliation and active-stage clarification work; unknown pre-publication model calls stop. Wallet pre-hash ambiguity requires recovery. | Exercise restart during building/review/publication/signing, delayed or duplicated events, disconnects, expired tickets and policy/session changes. Preserve claims and verified work; never replay a published stage or ambiguously broadcast transaction. |
| P2 | **Submission idempotency across chat retries — incomplete.** Invocation locks and wallet claims exist; they do not deduplicate every repeated `chat.send` after unknown delivery. | Add owner-scoped request correlation/idempotency with recoverable status, and test retries/reconnects without creating a fresh duplicate execution cycle. |
| P2 | **Actual execution fee evidence — confirmed gap.** Root cumulative gas uses conservative reviewed maxima rather than stored actual receipt fees. | Persist validated receipt gas-used/effective-price evidence and define parent accounting for confirmed/reverted transactions. Test that skipped unsent items do not count and estimates are not labelled actual fees. |
| Later, explicitly deferred | **Per-step simulation snapshot rollback.** Preparation uses drop/replay; there is no snapshot-based per-item state recovery. | Design before replacing replay. Cover pre-policy denial, mined revert, any future per-item post-rule rejection, dependent steps and gas/nonce semantics. Preserve final executable-batch policy checks. |
| Later / optional | **Actual swap-proceeds adapter.** Not part of the agreed first planner implementation. Simulation quotes are estimates; builder asks for actual amount when required. | If requested later, derive received amounts from verified receipts and explicit provenance. Never silently spend a quote or relabel a user-supplied amount as verified chain evidence. |
| Later / optional | **Broader contract/dependency/swap support.** Generic result dependencies, native ETH output, multi-hop routes, fresh quoting and richer policy semantics remain limited. | Define capabilities and explicit failure behavior first. Retain current exact approval dependencies; do not claim arbitrary dependencies can be inferred or staged sends are atomic. |
| Later | **Further module cleanup/new architecture.** Shared startup is extracted, but reusable builder/reviewer/tools remain under `minimal/`. | Add the next architecture through its factory. If moving reusable components later, do a separate behavior-preserving refactor with entry-point/import and lifecycle tests; avoid combining it with policy changes. |
| Documentation | **Older README statements need reconciliation.** Historical branch notes intentionally retain old behavior; some package README prose still describes earlier approval/dependency behavior. | Link readers to this handover, then reconcile current READMEs against code. Keep pinned historical notes clearly marked as historical. |

### Minimum live acceptance checklist

1. Minimal still handles a whole request without invoking planner; planned supplies scoped context.
2. Multiple recipients retain exact references/amounts; one rejected/denied item does not silently erase unrelated authorized work.
3. A dependent swap waits for approval confirmation and then continues without replaying approval.
4. The next independent wallet item prompts after hash acknowledgement; pending receipts remain visible.
5. Prepare-only creates no ticket, including when a model incorrectly suggests sending.
6. A later clarification retains completed stages and cannot silently switch wallet, chain or Autopay session.
7. Cross-stage prompt spending limits cannot be reset by decomposition; configured denials remain mandatory.
8. Cancellation/reconnect/restart do not create duplicate prompts or resends of ambiguous transactions.
9. Excluded steps, gas advisories and actual completion are displayed as distinct facts.
10. Larger requests preserve every step or produce an explicit resource failure; they are not truncated.

## 11. Maintainer guardrails

- Keep the original sanitized request authoritative; planner output is guidance, not independent authorization.
- Keep model-controlled arguments separate from trusted user/wallet/session metadata.
- Keep the build queue, simulation selection and ticket publication under host control.
- Do not expose raw unsigned transaction output just to let the LLM assemble the final batch.
- Do not introduce a second simulation when publishing an already reviewed stored result.
- Preserve original step numbering, prerequisite mappings and exclusion reasons.
- Keep user gas advisories distinct from mandatory configured policies and construction corrections.
- Do not reset parent limits or Autopay authorization at subtask boundaries.
- Do not automatically release an ambiguous wallet claim or resend an unknown pre-hash transaction.
- Add migrations; preserve shipped migration identities and existing data.
- Treat existing successful tests as bounded evidence, and record live reproduction details for unresolved issues.

For implementation detail, start with the [planned runtime guide](../agents/openai-sdk/src/planned/README.md),
[minimal runtime guide](../agents/openai-sdk/src/minimal/README.md),
[core policy implementation](../core/src/policy/README.md), and the source files listed above.
