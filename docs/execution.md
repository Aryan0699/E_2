# Execution (user's wallet)

How a checked request gets from the orchestrator to the chain when the **user** holds the keys. The backend never
signs for the user and never sees their wallet: it hands over unsigned transactions, the user approves and signs in
their own wallet (browser or mobile), and the backend checks what actually landed on chain.

Code: [`core/src/domain/execution-ticket.ts`](../core/src/domain/execution-ticket.ts) (states and rules),
[`core/src/domain/transaction-request.ts`](../core/src/domain/transaction-request.ts) (unsigned transactions),
[`core/src/repositories/execution-tickets/`](../core/src/repositories/execution-tickets/) (storage),
[`core/src/execution/`](../core/src/execution/) (service and on-chain verifier) ·
Contract: [`contracts/transaction-request.schema.json`](../contracts/transaction-request.schema.json) ·
Tests: [`core/test/unit/execution/`](../core/test/unit/execution/),
[`core/test/unit/repositories/execution-tickets.repository.test.ts`](../core/test/unit/repositories/execution-tickets.repository.test.ts),
[`core/test/integration/execution/`](../core/test/integration/execution/) (real chain)

## Status

| Part | State |
|---|---|
| `Orchestrator.prepare()`: checks, then handoff ([orchestrator.md](orchestrator.md)) | Done |
| Execution tickets: storage, state machine, expiry | Done |
| Execution service: approve, submit step, reject | Done |
| On-chain verification of each sent transaction (EOA) | Done (viem, read-only), in the background (StepWatcher) |
| Smart-account (`simple`, `kernel`) verification | Not built yet: needs its own verifier |
| MCP tools for the agent: `propose_transaction`, `execution_status` | Done (registered; the host must configure them, see below) |
| HTTP + Server-Sent Events for the client | Done (`node:http`, no framework); the host plugs in its own session check |
| Client: review screen, approve, send each step from the user's wallet, live progress | Done: [`web/`](../web/README.md) (Vite + React + Wagmi) |
| Real sign-in for the HTTP endpoint | Not built yet: the host's `authenticate`; development uses the `x-dev-user` stand-in |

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
               every change is pushed to the client over SSE
```

The orchestrator's part ends at step 1. Steps 2–4 are started by the user, never by the model: the model has no
way to approve its own proposal.

## Ticket

One ticket per `awaiting_signature` run. Its id is the run's `runId`, which is also the `ticketId` the model
receives and the id of the run's `orchestrator_runs` row.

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

Tables `execution_tickets` (migration 8) and `execution_ticket_steps` (migration 9: one row per step with the
transaction hash, status, block and nonce; a hash is unique across all tickets) in the encrypted app database.

**A ticket keeps no JSON of its own.** The orchestrator stores exactly two JSON values per run in `orchestrator_runs`:
`raw_json` (the intent as received) and `final_json` (the whole run record, result included). The ticket row holds
only status and progress; on read it joins its run (`execution_tickets.id = orchestrator_runs.id`) and takes, with
`json_extract`, the three parts it needs from `final_json`:

| Ticket field | From `final_json` |
|---|---|
| `transactionRequests` | `$.handoff.transactionRequests`: the unsigned requests, in step order |
| `plan` | `$.handoff.plan`: `{ originalStepCount, keptSteps, droppedSteps }` ([orchestrator.md](orchestrator.md#removing-failed-steps-prepare-only)) |
| `simulation` | `$.simulation`: the per-step simulation summary from prepare, shown on the review screen |

So a ticket needs its stored run: `createExecutionTicket` refuses an unsaved run (`run_not_saved`); use
`recordPreparedRun`. The requests hold the user's real addresses and amounts: show them to that user, never to the
model. Migration 13 moved older tickets' copies into their run and dropped `requests_json`, `simulation_json` and
`plan_json`.

| Column | Holds |
|---|---|
| `id` | the run's `runId` (= `ticketId`, = `orchestrator_runs.id`) |
| `user_id`, `session_id`, `request_id` | owner and request |
| `status` | one of the states above |
| `intent_hash` | hash of the full resolved intent: the user approves exactly this |
| `chain_id`, `account_type`, `account_address` | where and from which account the wallet must send |
| `step_count`, `executed_steps` | steps to send, steps confirmed on chain |
| `reason_code` | why it ended (failed, rejected, expired); null otherwise |
| `simulated_block` | the block the simulation forked from (migration 9); a transaction mined at or before it is not for this ticket |
| `created_at`, `updated_at`, `expires_at` | unix milliseconds |

### Results

`execution_results` (migration 14) holds one row per **finished** execution. It is written in the same transaction
that moves the ticket into a final state (`succeeded`, `failed`, `rejected`, `expired`, including expiry on read),
so a finished ticket always has its result and a running one never does. Rows are never updated.

| Column | Holds |
|---|---|
| `ticket_id` | the execution id (= `ticketId` = `orchestrator_runs.id`) |
| `status` | the final status |
| `result_json` | the outcome: `ticketId`, `requestId`, `status`, `reasonCode`, `chainId`, `account`, `intentHash`, `stepCount`, `executedSteps`, `steps[]` (`stepIndex`, `txHash`, `status`, `blockNumber`, `nonce`, `reasonCode`), `createdAt`, `finishedAt` |
| `created_at` | unix milliseconds: when it finished |

```ts
import { getExecutionResult, listExecutionResults } from './repositories/execution-tickets/index.js';

getExecutionResult(ticketId);                          // undefined while still running
listExecutionResults({ status: 'failed', limit: 20 }); // newest first
```

`result_json` holds the user's real address: show it to the ticket's owner, never to the model.

## Agent tools (MCP)

The model can **propose** and **read status**. No tool approves, signs, submits or rejects: those happen in the
user's app, so the model can never approve its own proposal (a test checks the registry for this).

| Tool | Model sends | Model gets |
|---|---|---|
| `propose_transaction` | `chainId`, `steps[]` (`kind`, `to`, `value`, optional `data`, `gas`, `nonce`, `fees`), optional `account`; values may be `<ResolvedN>` references | the orchestrator's result as is; on `awaiting_signature` the `ticketId` and the simulation digest (codes only) |
| `execution_status` | `ticketId` | `{ticketId, status, stepCount, executedSteps, reasonCode}` |

The host, never the model, supplies the user context, the request id and, when it knows it, the connected
account (which wins over the model's). Extra arguments such as `requestId` or `userId` are rejected.
`propose_transaction` stores the run and its ticket in one database transaction (`recordPreparedRun`); if that
fails the model gets `RUN_NOT_SAVED` and no `ticketId`, so a `ticketId` always refers to a stored ticket. Another
user's ticket answers `TICKET_NOT_FOUND`, like a missing one.

Both tools fail closed (`INTERNAL_ERROR`) until the composition layer configures them:

```ts
import { configureProposeTransactionRuntime, createProposeTransactionRuntime } from './mcp/mcp_tools/propose_transaction.js';
import { configureExecutionStatusRuntime } from './mcp/mcp_tools/execution_status.js';

configureProposeTransactionRuntime(createProposeTransactionRuntime({
  orchestrator,                                   // createOrchestrator({ resolver, accessLayer, policyEngine, simulator, ... })
  getContext: () => hostContextOfThisSession,     // authenticated, never from the model
  getAccount: () => connectedWalletOrUndefined,   // optional
  ticketTtlMs: config.execution.ticketTtlMs,
}));
configureExecutionStatusRuntime({ service: executionService, getContext: () => hostContextOfThisSession });
```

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
| `step_out_of_order` | 409 | only step `executedSteps + 1` can be submitted |
| `step_already_submitted` | 409 | the step already has another hash |
| `step_pending` | 409 | a sent transaction is still waiting; cannot reject under it |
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
presented as proof of a step. Each hash is recorded in `execution_ticket_steps`; a replaced transaction is recorded
under the hash that was mined. The verifier is a port (`ExecutionVerifier`); this one is for EOAs, and a smart
account (`simple`, `kernel`) needs its own, chosen by `ticket.account.type`, without changing the service.

## HTTP and Server-Sent Events

[`createExecutionRequestHandler`](../core/src/execution/http/execution-http.ts) is a plain `(req, res)` handler on
`node:http` (no framework): run it with `createExecutionHttpServer`, or mount it in Express/Fastify later.

| Route | Body | Answer |
|---|---|---|
| `GET {base}/tickets/:id` | | 200 `{ok, ticket, steps}` |
| `POST {base}/tickets/:id/approve` | `{"intentHash": "0x…"}` | 200 |
| `POST {base}/tickets/:id/steps/:n` | `{"txHash": "0x…"}` | **202** at once (the chain is checked in the background) |
| `POST {base}/tickets/:id/reject` | `{"reasonCode"?: "…"}` | 200 |
| `GET {base}/tickets/:id/events` | | SSE stream of `ticket` events |

**Server-Sent Events, not WebSocket**: updates only go server → browser; everything the user does is a POST that
is checked and safe to repeat on its own. SSE reconnects by itself (`retry: 3000`), passes through proxies as plain
HTTP, and needs no library.

- Each `ticket` event carries the **whole current state** (`{ticket, steps, notice?}`), not a diff. The ticket
  includes `simulation` (the per-step summary: balance changes, gas, notices) for the review screen.
  `notice` carries the `txHash` it is about, so a client can tell it apart from an earlier one. The first event
  is the state on connect, read in the same tick as the subscription, so nothing is missed between them, and a
  reconnect needs no event log: the database is the source of truth.
- The stream ends after a final state (`succeeded`, `failed`, `rejected`, `expired`).
- `: ping` comments every `EXECUTION_SSE_HEARTBEAT_MS` keep proxies from closing an idle stream.
- At most `EXECUTION_SSE_MAX_STREAMS_PER_USER` open streams per user (429 beyond).
- Updates fan out through `ExecutionEvents`. In-process is enough while the app database is one SQLite file (one
  instance); several instances would plug in a shared bus (Redis pub/sub, Postgres LISTEN/NOTIFY) behind the same
  interface.

**Who is calling** is decided only by the host's `authenticate(request)` (cookie session, bearer token…); anything
it does not accept gets 401. POST bodies must be `application/json` (≤ 16 KiB), which a plain HTML form cannot send
cross-site. Cross-origin browsers are allowed only from `EXECUTION_ALLOWED_ORIGINS` (with credentials). Note that a
browser `EventSource` cannot set an `Authorization` header: use a cookie session, or read the stream with `fetch`.

### Client flow (Wagmi)

The app in [`web/`](../web/README.md) implements this (`web/src/execution/runner.ts`), plus keeping a sent hash
until the backend has it so a reload never sends a step twice. In outline:

```ts
const events = new EventSource(`${api}/tickets/${ticketId}/events`, { withCredentials: true });
events.addEventListener('ticket', (e) => render(JSON.parse(e.data)));   // review screen + live progress

await post(`/tickets/${ticketId}/approve`, { intentHash: ticket.intentHash });   // user clicked Approve
for (const request of ticket.transactionRequests) {
  await switchChainAsync({ chainId: request.chainId });
  const txHash = await sendTransactionAsync({                     // MetaMask pop-up; send the request unchanged
    to: request.to, value: BigInt(request.value), data: request.data,
    ...(request.gas && { gas: BigInt(request.gas) }), ...(request.nonce && { nonce: Number(request.nonce) }),
    ...(request.maxFeePerGas && { maxFeePerGas: BigInt(request.maxFeePerGas),
                                  maxPriorityFeePerGas: BigInt(request.maxPriorityFeePerGas!) }),
  });
  await post(`/tickets/${ticketId}/steps/${request.stepIndex}`, { txHash });     // 202
  await nextTicketEvent((t) => t.ticket.executedSteps === request.stepIndex      // confirmed, pushed over SSE
                            || t.ticket.status === 'failed');
}
// The user rejects in MetaMask (UserRejectedRequestError) → post(`/tickets/${ticketId}/reject`, { reasonCode: 'wallet_rejected' })
```

### Wiring it in a host

```ts
import {
  createConfiguredExecutionVerifier, createExecutionHttpServer, createExecutionRuntime,
} from './execution/index.js';
import { executionTicketStore } from './repositories/execution-tickets/index.js';

const runtime = createExecutionRuntime({
  store: executionTicketStore,
  verifier: createConfiguredExecutionVerifier(config.execution),
});
runtime.watcher.start();                              // after the database is open; resumes pending steps
const http = createExecutionHttpServer({
  service: runtime.service,
  events: runtime.events,
  authenticate: (request) => sessionOf(request),      // the host's real session check
  ...config.execution.http,
});
http.server.listen(config.execution.http.port, config.execution.http.host);
// shutdown: await http.close(); await runtime.watcher.stop();
```

The same `runtime.service` serves the `execution_status` MCP tool.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `EXECUTION_TICKET_TTL_MS` | 900000 | how long a ticket waits for approval |
| `EXECUTION_CONFIRMATIONS` | 1 | blocks on top of a transaction before its step counts |
| `EXECUTION_RECEIPT_TIMEOUT_MS` | 60000 | one background check waits this long for the receipt before pausing |
| `EXECUTION_RPC_TIMEOUT_MS` | 10000 | per RPC request |
| `RPC_URL_<chainId>` | none | the RPC for each chain (the same names the read-chain tool uses); without one, steps on that chain keep waiting |
| `EXECUTION_HTTP_HOST`, `EXECUTION_HTTP_PORT` | 127.0.0.1, 8788 | where the HTTP/SSE endpoint listens |
| `EXECUTION_HTTP_BASE_PATH` | (none) | path prefix, e.g. `/api/execution` |
| `EXECUTION_ALLOWED_ORIGINS` | (none) | comma-separated browser origins allowed cross-origin |
| `EXECUTION_SSE_HEARTBEAT_MS` | 15000 | keep-alive comment interval |
| `EXECUTION_SSE_MAX_STREAMS_PER_USER` | 10 | open streams per user |

## Try it

```bash
npm run orchestrate -- --prepare test/fixtures/orchestrator/two-transfers.json
# → awaiting_signature; the run and its ticket are stored, and the ticket id is printed
npm run execution:serve
# HTTP + SSE on 127.0.0.1:8788 over the same database, watcher running. DEVELOPMENT authentication: the caller is
# the user named by the x-dev-user header ("dev-user" for tickets from the command above). Refuses production and
# listens on loopback only.
curl -H 'x-dev-user: dev-user' http://127.0.0.1:8788/tickets/<ticketId>
curl -N -H 'x-dev-user: dev-user' http://127.0.0.1:8788/tickets/<ticketId>/events
```

See [orchestrator.md](orchestrator.md#try-it-end-to-end) for the chain and policy setup; set
`RPC_URL_31337=http://127.0.0.1:8545` for the local chain.

```bash
npm run test:execution-e2e
# a throwaway Anvil: approve → the wallet sends each step → POST (202) → verified in the background → pushed over
# SSE → succeeded; plus a tampered transaction (failed, tx_mismatch_value) and a replayed old one (notice)
```
