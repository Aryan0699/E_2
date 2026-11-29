<!-- Current minimal runtime behavior; legacy standalone tool details follow. -->
The minimal chat runtime now uses automatic host handoff after intent review. Prepare-only requests expose an
owner-only reviewed simulation preview; send requests create a ticket without resimulation. User gas conditions
are advisory warnings; configured backend policies remain mandatory.

Wallet execution uses a shared Chat/Activity controller and a durable claim before each prompt. REST adds
`POST /execution/tickets/:id/steps/:n/claim` (`requestId`, `intentHash`), `/skip` (`claimId`) and `/release`
(`claimId`, `reasonCode`: `chain_switch_failed` or `invalid_transaction_parameters`). Claim returns an opaque
`claimId`; hash submission includes it. Other views receive waiting state, never a second claim token. Wallet
rejection skips that item. Submission advances after hash acknowledgement, without waiting for mining.

Items may be `awaiting_wallet` or `skipped` without a hash. `executedSteps` counts confirmations, never a prefix.
Ticket status `partially_succeeded` means all items have outcomes, some confirmed, and others skipped or failed.
Cancellation skips only unsent items; every broadcast remains watched. Integrity mismatches stop future prompts.
Pre-hash reload recovery and contract dependency gating are deferred. An uncertain wallet request stays claimed.

# Execution (user's wallet)

How a checked request gets from the orchestrator to the chain when the **user** holds the keys. The backend never
signs for the user and never sees their private key: it hands over unsigned transactions, the user approves and signs
in their own wallet (browser or mobile), and the backend checks what actually landed on chain.

Code: [`core/src/domain/execution-ticket.ts`](../core/src/domain/execution-ticket.ts) (states and rules),
[`core/src/domain/transaction-request.ts`](../core/src/domain/transaction-request.ts) (unsigned transactions),
[`core/src/repositories/execution-tickets/`](../core/src/repositories/execution-tickets/) (storage),
[`core/src/execution/`](../core/src/execution/) (service and on-chain verifier) ·
Contract: [`contracts/transaction-request.schema.json`](../contracts/transaction-request.schema.json) ·
Tests: [`core/test/unit/execution/`](../core/test/unit/execution/),
[`core/test/unit/repositories/execution-tickets.repository.test.ts`](../core/test/unit/repositories/execution-tickets.repository.test.ts),
[`core/test/integration/execution/`](../core/test/integration/execution/) (real chain)

## Reviewed chat execution

The minimal chat runtime uses `build_txn` / `build_smart_txn` to fill a private queue, then
`simulate_transaction({})` to store a preparation and run a fresh intent review. The reviewer sees
the original request, clarification answers, relevant reference origins and per-item source inputs,
outcomes and gas facts; it receives no chat history or private transaction JSON. It checks intent
and explicit user conditions, while the backend enforces configured policies.

An approved send proceeds automatically through trusted host code. The host selects the current
approved attempt and creates a ticket from its stored executable subset without another simulation.
The LLM supplies no simulation ID or transaction JSON. Rebuilds start from an empty queue and are
limited to three corrections. Reviewer failures do not ask questions; builder clarification occurs before simulation.

Migration 31 adds `transaction_attempts` (grouped by `agent_runs.id`) and scoped `reference_origins`.
Attempts retain their input snapshot, simulation link, review evidence and lifecycle status.
Ownership, wallet/chain, current-attempt, freshness, policy fingerprint and snapshot-integrity checks
guard handoff. Superseded attempts cannot publish; repeated publication returns the same ticket.

After durable ticket creation the chat stream sends `chat.status` with
`event: {type: "ticket_ready", ticketId}`. The frontend loads the existing ticket stream, displays
simulation results and exclusions, and starts wallet confirmations once per ticket. A wallet that
requires a user gesture can use the displayed send button. Hash reporting and backend verification
continue through the existing HTTP/WebSocket execution flow. Standalone MCP/CLI tools retain their
existing explicit transaction-input contracts.

## Arbitrary contract calls

Use `kind: "contract_call"` with the existing `propose_transaction` or
`simulate_transaction` tool. Set `to` to the target address, `value` to a normalized
decimal wei string (including `"0"`), and `data` to `0x`-prefixed, whole-byte hex
calldata, at most 20,000 characters. Empty calldata is allowed for fallback/receive
calls. Contract deployment without a target address is not supported.

Enable **Arbitrary contract call** in Permissions first (`supportedOperations` must
explicitly include `contract_call`). Existing transfer policies are not silently
expanded. ERC-20 transfer validation stays strict; other functions must not be
labelled `erc20_transfer`.

Policy checks cover the direct target, attached ETH, configured chain and gas limits,
plus understood model-tagged inputs as described below. They do not prove every
contract's internal recipients, token spending or allowances.
Simulation includes `contract_effects_not_fully_checked` and does not claim fully
explained balances for these calls. A successful simulation is not a safety guarantee:
approvals, NFTs and state changes without recognized events may not appear in the
balance summary. Review the contract and calldata before signing. Human approval,
intent hashing and verification of the wallet's submitted transaction remain required.

### Parameter tags (best-effort policy mode)

`build_smart_txn` accepts `parameter_tags`, one string per entry in `parameters`.
For `transfer(address,uint256)`, use `["recipient_address", "amount_transferred"]`.
Supported roles are `recipient_address`, `amount_transferred`,
`maximum_amount_transferred`, and `asset_address`. `spender_address`,
`approval_amount`, `other`, and unknown well-formed tags are not policy-enforced.
Missing tags remain backward compatible and default to `other` in the builder.

The builder returns `{to, value, data, call}`. Copy `call` unchanged into the
existing proposal/simulation step. It carries the function name, input types and
tags, not a second copy of the arguments. The backend validates canonical calldata
decoding and reads the actual values from those bytes. Annotations are included in
the intent hash. Malformed ABI data, tag-count mismatches and incompatible known
tag types are rejected; unsupported semantic roles are not structural errors.

Tagged scalar recipients are checked against blocked addresses. A single tagged
outgoing amount (exact or maximum, in atomic units) plus one tagged token address
is checked against transaction, prompt and rolling wallet/across-wallet limits.
For a direct `transfer(address,uint256)` the target supplies the token when there
is no asset argument. Missing assets or multiple amounts/assets are not guessed.
Attached ETH is checked independently. Arrays/tuples are supported by the encoder
but semantic tags currently apply only to scalar address/uint inputs; use `other`
for unsupported structures. Quote large integers inside JSON arrays/tuples.

Skipped semantic checks are logged as `status=not_evaluated`, with step/parameter
indexes and fixed check/reason codes, without argument values. Logs alone do not
block a call. No per-check skipped-results UI is added. Known policy violations
still block. The existing broad simulation warning remains.

Maximum tagged amounts are used as ceilings before execution, never as measured
historical spending. On confirmation, the backend stores per-token net wallet
debits from ERC-20 `Transfer` receipt events in `trxn_status.token_spending_json`.
For example, a ceiling of 100 with an observed debit of 80 adds 80 to history.
Same-transaction refunds reduce that debit; incoming-only amounts cannot offset
spending in other transactions. Self-transfers count zero.

Missing receipt evidence (including older arbitrary calls) logs `not_evaluated`
with `reason=receipt_token_evidence_unavailable` and is skipped without blocking.
Old direct ERC-20 transfers without receipt evidence retain calldata-based history,
except when tagged as a maximum. No ceiling-based backfill is performed.
These totals rely on contract-emitted events, not independently verified balance
changes: nonstandard tokens, misleading events and unobserved effects can leave
history incomplete. This mode trusts LLM role assertions before execution; it is
not a guarantee of comprehensive token/recipient enforcement and does not add
atomic spending reservations or execution-time on-chain guards.

## Status

| Part | State |
|---|---|
| `Orchestrator.prepare()`: checks, then handoff ([orchestrator.md](orchestrator.md)) | Done |
| Execution tickets: storage, state machine, expiry | Done |
| Execution service: approve, submit step, reject | Done |
| On-chain verification of each sent transaction (EOA) | Done (viem, read-only), in the background (StepWatcher) |
| Smart-account (`simple`, `kernel`) verification | Not built yet: needs its own verifier |
| MCP tools for the agent: `propose_transaction`, `simulate_transaction`, `simulation_result`, `execution_status`, `execution_transactions` | Implemented; chat identity arrives per call in trusted metadata, with `MCP_HOST_*` only as a CLI fallback. Live policy composition is not final |
| HTTP routes for the client | Done: mounted in the API host (`npm run http`) under `/execution` |
| Live updates | Done: the API host's WebSocket (`ticket.subscribe`), shared with the rest of the app |
| Sign-in | Done for Chat: account/password followed by SIWE; the Bearer token authorizes REST and WebSocket. Direct ticket entry still needs the same account flow |
| Client: sign in, review screen, approve, send each step from the user's wallet, live progress | Done: [`frontend/`](../frontend/README.md) (`src/features/execution`, `auth`, `realtime`; React + Wagmi) |

## Flow

```
 1. PROPOSE    agent ──► prepare(intent) ──► checks + simulation ──► awaiting_signature {ticketId, digest}
               host stores the ticket (awaiting_approval)            the model sees codes only

 2. REVIEW     client ──► read ticket ──► user sees the real values and the simulation result
               user rejects ──► rejected                                   (nothing sent)
               user approves exactly intentHash ──► approved

 3. SEND       for each step, in order: wallet signs and sends transactionRequests[N] unchanged
               client POSTs the transaction hash ──► 202 at once, ticket executing

 4. VERIFY     in the background (StepWatcher): the mined transaction must match request N
               confirmed ──► next step · all confirmed ──► succeeded
               mismatch / revert ──► failed (executedSteps kept: mined steps cannot be undone)
               every change is pushed to the client over the WebSocket
```

The orchestrator's part ends at step 1. Steps 2–4 are started by the user, never by the model: the model has no
way to approve its own proposal.

## Ticket

One ticket per `awaiting_signature` run. Its id is the run's `runId`, which is also the `ticketId` the model
receives and the id of the run's `simulation_results` row.

```
awaiting_approval ──approve──► approved ──first tx submitted──► executing ──all confirmed──► succeeded
       │                          │                                 │
       ├──reject──► rejected ◄────┴──────────wallet reject──────────┤
       │                                                            └──mismatch / revert──► failed
       └──past expiresAt──► expired
```

| Rule | Why |
|---|---|
| Created only from an `awaiting_signature` run with a handoff | a ticket always describes a request that passed every check |
| Every move is compare-and-set (`from` must still be the current status) | two clients, or a double click, cannot both approve or both submit |
| Moves outside the diagram throw; terminal states are final | no path skips approval |
| `executedSteps` only goes up and never past `stepCount` | the count of mined steps cannot be rewritten |
| Expires `EXECUTION_TICKET_TTL_MS` after creation (default 15 min), only while `awaiting_approval` | the simulation describes the chain as it was; an old one is not approved |
| Never expires once approved | the wallet may already be sending: a transaction that landed must always be tracked, or re-proposing could pay twice |
| `reasonCode` is a stable code; anything else becomes `invalid_reason_code` | it may be shown to the model |

Expiry is applied on read: `getExecutionTicket` moves a ticket past its expiry to `expired` (`ticket_expired`)
before returning it, so callers always see the real state.

### API

```ts
import { recordPreparedRun } from './execution/index.js';
import { getExecutionTicket, transitionExecutionTicket } from './repositories/execution-tickets/index.js';

const run = await orchestrator.prepare(intent, context);
// Stores the run (raw_json + final_json) and, for awaiting_signature, its ticket, in one transaction.
const { runId, ticket } = recordPreparedRun({ run, raw: intent, context, ttlMs: config.execution.ticketTtlMs });

const ticket = getExecutionTicket(ticketId);                       // expired applied on read
transitionExecutionTicket(ticketId, { from: 'awaiting_approval', to: 'approved' });   // undefined if it moved
```

### Storage

Migration 24 renamed `orchestrator_runs` to `simulation_results` and replaced the former ticket/result tables with
`trxn_status` and `execution_trxn_reference`.

**A ticket keeps no separate JSON copy.** `simulation_results` stores `raw_json` (the intent as received) and
`final_json` (the whole preparation record and result). Ticket reads join `execution_trxn_reference.execution_id`
to `simulation_results.id` and extract these fields:

| Ticket field | From `final_json` |
|---|---|
| `transactionRequests` | `$.handoff.transactionRequests`: the unsigned requests, in step order |
| `plan` | `$.handoff.plan`: `{ originalStepCount, keptSteps, droppedSteps }` ([orchestrator.md](orchestrator.md#removing-failed-steps-prepare-only)) |
| `simulation` | `$.simulation`: the per-step simulation summary from prepare, shown on the review screen |

So a ticket needs its stored preparation run: `createExecutionTicket` refuses an unsaved run (`run_not_saved`);
use `recordPreparedRun`. The requests hold the user's real addresses and amounts: show them to that user, never to
the model.

| Table | Holds |
|---|---|
| `simulation_results` | immutable preparation/policy/simulation record and handoff JSON; despite the name, includes proposals and dry runs |
| `trxn_status` | one prepared/submitted/verified transaction step: request fields, hash, receipt status, gas and balance metadata |
| `execution_trxn_reference` | execution-to-step link plus repeated aggregate ownership, status, counts, reason, expiry and timestamps |

### Results

Final results are now derived from `execution_trxn_reference` and `trxn_status`; migration 24 drops the old
`execution_results` snapshot table.

```ts
import { getExecutionResult, listExecutionResults } from './repositories/execution-tickets/index.js';

getExecutionResult(ticketId);                          // undefined while still running
listExecutionResults({ status: 'failed', limit: 20 }); // newest first
```

The derived result holds the user's real address and transaction hashes: show it to the ticket's owner, never to the model.

> Migration warning: the v24 legacy-data conversion is incomplete. It omits pending tickets with no submitted
> step, omits unsubmitted steps from partial executions, uses the sender as migrated `to_address`, and writes
> migrated `value` as `0`. See [the architecture audit](repository-architecture-audit.md#h3-correct-migration-24-before-shipping-an-upgrade)
> before upgrading a non-disposable database.

## Agent tools (MCP)

The model can **propose**, **dry-run** and **read status**. No tool approves, signs, submits or rejects: those happen
in the user's app, so the model can never approve its own proposal (a test checks the registry for this).

| Tool | Model sends | Model gets |
|---|---|---|
| `propose_transaction` | `chainId`, `steps[]` (`kind`, `to`, `value`, optional `data`, `gas`, `nonce`, `fees`), optional `account`; values may be `<ResolvedN>` references | the orchestrator's result as is; on `awaiting_signature` the `ticketId` and the simulation digest (codes only) |
| `simulate_transaction` | the same arguments as `propose_transaction` | the same checks and simulation, stored in `simulation_results` with **no ticket**: `simulation_passed` + `simulationId`, `stepCount`, `droppedSteps`, digest; or the deny/failure as is, plus `simulationId` |
| `simulation_result` | `simulationId` (or a `ticketId`), or nothing to list the latest (`limit` ≤ 10) | the stored model-facing result, with `kind`: `proposal` (has a ticket) or `dry_run` (never signable) |
| `execution_status` | `ticketId` | `{ticketId, status, stepCount, executedSteps, reasonCode}` |
| `execution_transactions` | `ticketId` | `execution_status` plus `transactions[]`: `{stepIndex, status, reasonCode}` per step, `status` one of `not_sent`, `submitted`, `confirmed`, `reverted`, `mismatch` |

What the model never gets from these tools: addresses, amounts, balances, gas fees, calldata, intent hashes or
transaction hashes. The full rows (`trxn_status`: hash, gas fee, balance before/after) are for the owner's app.

The host, never the model, supplies the user context, the request id and, when it knows it, the connected
account (which wins over the model's). Extra arguments such as `requestId` or `userId` are rejected.
`propose_transaction` stores the run and its ticket in one database transaction (`recordPreparedRun`); if that
fails the model gets `RUN_NOT_SAVED` and no `ticketId`, so a `ticketId` always refers to a stored ticket. Another
user's ticket answers `TICKET_NOT_FOUND`, and another user's simulation `SIMULATION_NOT_FOUND`, like missing ones.

### Configuring the tools

The MCP server (`core/src/mcp/server.ts`) configures all five at startup through
[`host_runtime.ts`](../core/src/mcp/host_runtime.ts). **Who the caller is comes with each call**: the agent host
puts the signed-in chat user (`userId`, `chatSessionId`, `walletAddress`, `turnId`) in the MCP request's `_meta` under
`wallet-agent/host` ([`host_context.ts`](../core/src/mcp/host_context.ts); written by `withHostMeta` in
`agents/openai-sdk/src/adapters/resolving-mcp-server.ts`). The model controls only tool arguments, never `_meta`, so
it cannot pick whose identity a call runs under. The signed-in wallet is the account a proposal is made for. A call
with no host falls back to `MCP_HOST_*` (single-user hosts such as the CLI); with neither it fails closed
(`INTERNAL_ERROR`), and a malformed host is refused rather than ignored.

Environment fallback (CLI only):

| Variable | | |
|---|---|---|
| `MCP_HOST_USER_ID`, `MCP_HOST_SESSION_ID` | required | the authenticated user and chat session |
| `MCP_HOST_WALLET_ID` | optional | wallet whose policy applies (default: the user id) |
| `MCP_HOST_SOURCE` | optional | default `USER` |
| `MCP_HOST_ACCOUNT_ADDRESS`, `MCP_HOST_ACCOUNT_TYPE` | optional | the connected wallet (`eoa` default); wins over the model's `account` |
| `MCP_POLICY_FILE`, `MCP_PHONE_BOOK_FILE` | optional | policy files (default `config/user-configurables.json`, `config/phone-book.json`) |

The agent's CLI forwards these `MCP_HOST_*` variables to the server and fills `MCP_HOST_SESSION_ID` with its
session; the chat (`npm run http`) needs none of them. Add the tools to `MCP_ALLOWED_TOOLS` to offer them to the
model. The source-code default allowlist is currently broader than `.env.example` and fails `test:offline`; fix
that drift before production. The simulator forks start on the first propose/simulate call and need `SIMULATOR_ENABLED`,
`SIMULATOR_FORK_URL` and `SIMULATOR_CHAIN_ID`. As in `npm run orchestrate`, the resolver and access layer are
development stand-ins inside the transaction orchestrator. Live chat resolves placeholders at the agent tool gate,
but the orchestrator access layer still allows every step and the policy runtime still loads files rather than the
database-backed settings exposed by the UI.

Another host can configure the runtimes itself with the same functions (`configureProposeTransactionRuntime`,
`configureSimulateTransactionRuntime`, `configureSimulationResultRuntime`, `configureExecutionStatusRuntime`,
`configureExecutionTransactionsRuntime`).

## Execution service

[`ExecutionService`](../core/src/execution/execution.service.ts) moves a ticket forward on behalf of its owner. It
never signs or sends, and no user call waits for the chain. Every user call takes the trusted `HostContext`; another
user's ticket answers `ticket_not_found`.

| Call | From | Does |
|---|---|---|
| `getTicket(ticketId)` | client (review screen) | the owner's full view: real requests, status, steps. Never give it to the model |
| `approve(ticketId, {intentHash})` | client, user clicks Approve | `awaiting_approval → approved` if the hash is exactly the ticket's |
| `submitStep(ticketId, {stepIndex, txHash})` | client, after the wallet sent step N | records the hash, `→ executing`, returns at once; the watcher checks the chain |
| `reject(ticketId, {reasonCode?})` | client, user declined on the screen or in the wallet | `→ rejected`; refused while a sent transaction is still pending |
| `verifyStep({ticketId, stepIndex})` | the StepWatcher only (no user context) | checks one submitted step on chain and records the outcome |
| `toExecutionStatus(ticket)` | agent / MCP tool | `{ticketId, status, stepCount, executedSteps, reasonCode}`: safe for the model |

User calls return `{ ok: true, ticket, steps }` or `{ ok: false, code, retryable, ticket? }`, never throw.

| `code` | HTTP | Meaning |
|---|---|---|
| `ticket_not_found` | 404 | no such ticket for this user |
| `ticket_expired` | 410 | not approved in time; propose again |
| `invalid_input` | 400 | malformed hash, step or body |
| `invalid_state` | 409 | not allowed in the ticket's state (e.g. sending after it ended) |
| `intent_hash_mismatch` | 409 | the approval names a different intent |
| `step_out_of_order` | 409 | only the next undecided item can be submitted; earlier receipts may be pending |
| `step_already_submitted` | 409 | the step already has another hash |
| `step_pending` | 409 | legacy code retained; current cancellation skips unsent items while broadcasts remain tracked |
| `tx_hash_reused` | 409 | the hash was already used for another step or ticket |
| `conflict` | 409 | someone moved the ticket at the same time: read it again (retryable) |

What the chain says about a step arrives as a ticket update, not as a `code`: a confirmed last step makes the ticket
`succeeded`; a reverted step or a mismatch makes it `failed` with `tx_reverted` or `tx_mismatch_<field>`
(`chain_id`, `to`, `value`, `data`, `nonce`, `gas`, `max_fee_per_gas`, `max_priority_fee_per_gas`), keeping
`executedSteps`; a transaction that is not for the ticket frees the step and comes with
`notice: {stepIndex, code: "tx_not_for_ticket"}`.

### Verifying a step in the background

[`StepWatcher`](../core/src/execution/step-watcher.ts) runs one loop per submitted step (never two for the same
step): it calls `verifyStep`, and while the transaction is not mined or the chain cannot be asked it pauses (1s
doubling to 30s) and checks again. On `start()` it resumes every step still `submitted` in the database, so a restart
loses nothing; `stop()` ends the loops and leaves those steps for the next start. The viem verifier's receipt waits
share one block poller per chain client, so many waiting steps on a chain cost one block subscription plus one
receipt lookup per step per block.

[`createViemExecutionVerifier`](../core/src/execution/viem-verifier.ts) reads the chain the ticket is on:

```
wait for the receipt (EXECUTION_RECEIPT_TIMEOUT_MS per check; follows a replacement such as "speed up")
  → sent from the ticket's account?                                  no → tx_not_for_ticket
  → mined after the block the simulation forked from?                 no → tx_not_for_ticket
  → chainId, to, value, data equal; nonce/gas/fees equal when the request fixes them?   no → failed, tx_mismatch_<field>
  → nonce higher than the previous step's?                            no → tx_not_for_ticket
  → receipt status                                                    success → confirmed · reverted → failed
```

The "after the simulated block" check and the one-use hash stop an old transaction, or someone else's, being
presented as proof of a step. Each hash is recorded in `trxn_status`; a replaced transaction is recorded
under the hash that was mined. The verifier is a port (`ExecutionVerifier`); this one is for EOAs, and a smart
account (`simple`, `kernel`) needs its own, chosen by `ticket.account.type`, without changing the service.

## HTTP and WebSocket (API host)

Tickets are served by the API host (`core/src/http`, `npm run http`), with the same intended sign-in as the rest of
the app: optional `POST /auth/signup`, then `POST /auth/login` with username/password, `GET /auth/nonce`, and
`POST /auth/siwe` with the short-lived `loginToken` and wallet signature. The Bearer session contains a random
account `userId` plus the linked wallet address. Ticket ownership is checked by `userId`, while the proposal account
is the signed-in wallet. The direct ticket screen still calls the obsolete wallet-only client when no Chat session
exists; unify that entry point before release.

**Commands are HTTP** ([`createExecutionRequestHandler`](../core/src/execution/http/execution-http.ts), a plain
`(req, res)` handler the host mounts at `/execution`, before its JSON body parser):

| Route | Body | Answer |
|---|---|---|
| `GET /execution/tickets/:id` | | 200 `{ok, ticket, steps}` |
| `POST /execution/tickets/:id/approve` | `{"intentHash": "0x…"}` | 200 |
| `POST /execution/tickets/:id/steps/:n` | `{"txHash": "0x…"}` | **202** at once (the chain is checked in the background) |
| `POST /execution/tickets/:id/reject` | `{"reasonCode"?: "…"}` | 200 |

Every route needs `Authorization: Bearer <token>` (401 otherwise); another user's ticket answers 404 like a missing
one. POST bodies must be `application/json` (≤ 16 KiB). They stay HTTP on purpose: each gets its own answer, is
safe to repeat, and the client retries reporting a hash until the backend has it, so a sent step is never lost or
paid twice.

**Live updates are on the WebSocket** (`/ws`, the one the whole app shares;
[ticket handlers](../core/src/http/ws/handlers/ticket.handlers.ts)):

```
→ { id, type: "auth", payload: { token } }                       first message on every connection
→ { id, type: "ticket.subscribe",   payload: { ticketId } }
← { type: "ticket.update", replyTo: id, ticketId, update }       the current state, at once
← { type: "ticket.update", ticketId, update }                    every change after that
→ { id, type: "ticket.unsubscribe", payload: { ticketId } }
← { type: "ticket.unsubscribed", replyTo: id, ticketId }
← { type: "error", replyTo: id, code: "TICKET_NOT_FOUND" | "TOO_MANY_SUBSCRIPTIONS" | …, message }
```

- `update` is the **whole current state** (`{ticket, steps, notice?}`), not a diff. The ticket includes
  `simulation` (the per-step summary: balance changes, gas, notices) for the review screen. `notice` carries the
  `txHash` it is about, so a client can tell it apart from an earlier one. The first update is read in the same
  tick as the subscription, so nothing is missed between them, and a reconnect needs no event log: the client
  subscribes again and gets the current state (the database is the source of truth).
- Nothing follows a final state (`succeeded`, `failed`, `rejected`, `expired`); the server stops following it.
- At most 10 tickets per socket (`TOO_MANY_SUBSCRIPTIONS`). Closing the socket ends its subscriptions.
- Ownership is checked on subscribe (the session's `userId`), and the token is re-checked on every message.
- Updates fan out through `ExecutionEvents`. In-process is enough while the app database is one SQLite file (one
  instance); several instances would plug in a shared bus (Redis pub/sub, Postgres LISTEN/NOTIFY) behind the same
  interface.

### Client flow (Wagmi)

[`frontend/src/features`](../frontend/src/features) implements this: `auth` (sign-in), `realtime` (the shared
socket: auth, resubscribe after a reconnect, back-off), and `execution` (`runner.ts`, which also keeps a sent hash
until the backend has it, so a reload never sends a step twice). In outline:

```ts
const token = await signIn(/* wallet signs the SIWE message */);
client.subscribeTicket(ticketId, { onUpdate: render, onError });                // review screen + live progress

await post(`/execution/tickets/${ticketId}/approve`, { intentHash: ticket.intentHash });   // user clicked Approve
for (const request of ticket.transactionRequests) {
  await switchChainAsync({ chainId: request.chainId });
  const txHash = await sendTransactionAsync({                     // MetaMask pop-up; send the request unchanged
    to: request.to, value: BigInt(request.value), data: request.data,
    ...(request.gas && { gas: BigInt(request.gas) }), ...(request.nonce && { nonce: Number(request.nonce) }),
    ...(request.maxFeePerGas && { maxFeePerGas: BigInt(request.maxFeePerGas),
                                  maxPriorityFeePerGas: BigInt(request.maxPriorityFeePerGas!) }),
  });
  await post(`/execution/tickets/${ticketId}/steps/${request.stepIndex}`, { txHash });     // 202
  await nextUpdate((t) => t.ticket.executedSteps === request.stepIndex           // confirmed, pushed on the socket
                       || t.ticket.status === 'failed');
}
// The user rejects in MetaMask (UserRejectedRequestError) → post(`/execution/tickets/${ticketId}/reject`, { reasonCode: 'wallet_rejected' })
```

### Wiring it in the host

[`core/src/http/server.ts`](../core/src/http/server.ts) does this:

```ts
getDb();                                              // open (and migrate) the app database first
const execution = createExecutionRuntime({
  store: executionTicketStore,
  verifier: createConfiguredExecutionVerifier(config.execution),
});
const app = createApp({ ...deps, execution: { service: execution.service } });          // /execution routes
attachWebSocket(server, { ...deps, handlers: createTicketHandlers({ service: execution.service, events: execution.events }) });
execution.watcher.start();                            // resumes pending steps
// shutdown: await execution.watcher.stop(); closeDatabase();
```

The same `execution.service` serves the `execution_status` MCP tool.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `EXECUTION_TICKET_TTL_MS` | 900000 | how long a ticket waits for approval |
| `EXECUTION_CONFIRMATIONS` | 1 | blocks on top of a transaction before its step counts |
| `EXECUTION_RECEIPT_TIMEOUT_MS` | 60000 | one background check waits this long for the receipt before pausing |
| `EXECUTION_RPC_TIMEOUT_MS` | 10000 | per RPC request |
| `RPC_URL_<chainId>` | none | the RPC for each chain (the same names the read-chain tool uses); without one, steps on that chain keep waiting |

Where it listens, which browser origins may connect, and sign-in are the API host's settings: `HTTP_HOST`,
`HTTP_PORT`, `HTTP_ALLOWED_ORIGINS`, `AUTH_SIWE_DOMAIN`, `AUTH_CHAIN_IDS`, `AUTH_RPC_URL` (`core/.env.example`).

## Try it

```bash
# core/.env for a local chain: AUTH_SIWE_DOMAIN=localhost:5173, AUTH_CHAIN_IDS=31337, AUTH_RPC_URL=http://127.0.0.1:8545,
# HTTP_ALLOWED_ORIGINS=http://localhost:5173, RPC_URL_31337=http://127.0.0.1:8545
npm run orchestrate -- --prepare test/fixtures/orchestrator/two-transfers.json
# → awaiting_signature; the run and its ticket are stored for the intent's wallet, and the ticket id is printed
npm run http
# the API host on 127.0.0.1:8787: sign-in, /execution routes, WebSocket at /ws, watcher running

cd ../frontend && npm run dev
# http://localhost:5173/?ticket=<ticketId> → connect the wallet the ticket is for → sign in → review → approve
```

See [orchestrator.md](orchestrator.md#try-it-end-to-end) for the chain and policy setup.

```bash
npm run test:execution-e2e
# a throwaway Anvil: sign in → approve → the wallet sends each step → POST (202) → verified in the background →
# pushed over the WebSocket → succeeded; plus a tampered transaction (failed, tx_mismatch_value) and a replayed old
# one (notice)
```
