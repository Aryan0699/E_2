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
| On-chain verification of each sent transaction (EOA) | Done (viem, read-only) |
| Smart-account (`simple`, `kernel`) verification | Not built yet: needs its own verifier |
| MCP tools for the agent: `propose_transaction`, `execution_status` | Done (registered; the host must configure them, see below) |
| HTTP for the client (review, approve, submit, reject) | Not built yet |
| Client (wallet connection, review screen, sending) | Not built yet |

## Flow

```
 1. PROPOSE    agent ──► prepare(intent) ──► checks + simulation ──► awaiting_signature {ticketId, digest}
               host stores the ticket (awaiting_approval)            the model sees codes only

 2. REVIEW     client ──► read ticket ──► user sees the real values and the simulation result
               user rejects ──► rejected                                   (nothing sent)
               user approves exactly intentHash ──► approved

 3. SEND       for each step, in order: wallet signs and sends transactionRequests[N] unchanged
               client reports the transaction hash ──► executing

 4. VERIFY     backend reads the chain: the mined transaction must match request N
               all steps confirmed ──► succeeded
               mismatch / revert ──► failed (executedSteps kept: mined steps cannot be undone)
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
import { createExecutionTicket, getExecutionTicket, transitionExecutionTicket } from './repositories/execution-tickets/index.js';

const run = await orchestrator.prepare(intent, context);
if (run.result.status === 'awaiting_signature') {
  createExecutionTicket({ run, context, ttlMs: config.execution.ticketTtlMs });
}

const ticket = getExecutionTicket(ticketId);                       // expired applied on read
transitionExecutionTicket(ticketId, { from: 'awaiting_approval', to: 'approved' });   // undefined if it moved
```

### Storage

Tables `execution_tickets` (migration 5) and `execution_ticket_steps` (migration 6: one row per step with the
transaction hash, status, block and nonce; a hash is unique across all tickets) in the encrypted app database. `requests_json` holds the unsigned
transaction requests, with the user's real addresses and amounts: show them to that user, never to the model.

| Column | Holds |
|---|---|
| `id` | the run's `runId` (= `ticketId`, = `orchestrator_runs.id`) |
| `user_id`, `session_id`, `request_id` | owner and request |
| `status` | one of the states above |
| `intent_hash` | hash of the full resolved intent: the user approves exactly this |
| `chain_id`, `account_type`, `account_address` | where and from which account the wallet must send |
| `step_count`, `executed_steps` | steps to send, steps confirmed on chain |
| `reason_code` | why it ended (failed, rejected, expired); null otherwise |
| `requests_json` | the unsigned transaction requests, in step order |
| `simulated_block` | the block the simulation forked from (migration 6); a transaction mined at or before it is not for this ticket |
| `created_at`, `updated_at`, `expires_at` | unix milliseconds |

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
never signs or sends. Every call takes the trusted `HostContext`; another user's ticket answers `ticket_not_found`.

| Call | From | Does |
|---|---|---|
| `getTicket(ticketId)` | client (review screen) | the owner's full view: real requests, status, steps. Never give it to the model |
| `approve(ticketId, {intentHash})` | client, user clicks Approve | `awaiting_approval → approved` if the hash is exactly the ticket's |
| `submitStep(ticketId, {stepIndex, txHash})` | client, after the wallet sent step N | records the hash, waits for the chain, checks it, moves the ticket |
| `reject(ticketId, {reasonCode?})` | client, user declined on the screen or in the wallet | `→ rejected`; refused while a sent transaction is still pending |
| `toExecutionStatus(ticket)` | agent / MCP tool | `{ticketId, status, stepCount, executedSteps, reasonCode}`: safe for the model |

Outcomes are returned, never thrown: `{ ok: true, ticket, steps }` or `{ ok: false, code, retryable, ticket? }`.

| `code` | Meaning | Retry? |
|---|---|---|
| `ticket_not_found` | no such ticket for this user | no |
| `ticket_expired` | not approved in time; propose again | no |
| `invalid_state` | not allowed in the ticket's state (e.g. sending after it ended) | no |
| `intent_hash_mismatch` | the approval names a different intent | no |
| `step_out_of_order` | only step `executedSteps + 1` can be submitted | no |
| `step_already_submitted` | the step already has another hash | no |
| `step_pending` | a sent transaction is still waiting; cannot reject under it | no |
| `tx_hash_reused` | the hash was already used for another step or ticket | no |
| `tx_not_for_ticket` | another sender, mined before the simulation, or older than the previous step; nothing changed, send the right hash | no |
| `tx_pending` | not mined yet: submit the same hash again | yes |
| `verifier_unavailable` | the chain could not be asked | yes |
| `conflict` | someone moved the ticket at the same time: read it again | yes |
| `invalid_input` | malformed hash or step | no |

A step's outcome on chain is in the ticket, not in `code`: a confirmed last step makes it `succeeded`; a reverted
step or a mismatch makes it `failed` with `tx_reverted` or `tx_mismatch_<field>` (`chain_id`, `to`, `value`, `data`,
`nonce`, `gas`, `max_fee_per_gas`, `max_priority_fee_per_gas`), keeping `executedSteps` (mined steps cannot be
undone).

### Verifying a step

[`createViemExecutionVerifier`](../core/src/execution/viem-verifier.ts) reads the chain the ticket is on:

```
wait for the receipt (EXECUTION_RECEIPT_TIMEOUT_MS; follows a replacement such as "speed up")
  → sent from the ticket's account?                                  no → tx_not_for_ticket
  → mined after the block the simulation forked from?                 no → tx_not_for_ticket
  → chainId, to, value, data equal; nonce/gas/fees equal when the request fixes them?   no → failed, tx_mismatch_<field>
  → nonce higher than the previous step's?                            no → tx_not_for_ticket
  → receipt status                                                    success → confirmed · reverted → failed
```

The "after the simulated block" check and the one-use hash stop an old transaction, or someone else's, being
presented as proof of a step. Each hash is recorded in `execution_ticket_steps`; a replaced transaction is recorded
under the hash that was mined.

The verifier is a port (`ExecutionVerifier`). This one is for EOAs; a smart account (`simple`, `kernel`) needs its
own, chosen by `ticket.account.type`, without changing the service.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `EXECUTION_TICKET_TTL_MS` | 900000 | how long a ticket waits for approval |
| `EXECUTION_CONFIRMATIONS` | 1 | blocks on top of a transaction before its step counts |
| `EXECUTION_RECEIPT_TIMEOUT_MS` | 60000 | one `submitStep` waits this long, then answers `tx_pending` |
| `EXECUTION_RPC_TIMEOUT_MS` | 10000 | per RPC request |
| `RPC_URL_<chainId>` | none | the RPC for each chain (the same names the read-chain tool uses). A chain without one answers `verifier_unavailable` |

```ts
import { createConfiguredExecutionVerifier, createExecutionService } from './execution/index.js';
import { executionTicketStore } from './repositories/execution-tickets/index.js';

const service = createExecutionService({
  store: executionTicketStore,
  verifier: createConfiguredExecutionVerifier(config.execution),
});
```

## Try it

```bash
npm run orchestrate -- --prepare --save test/fixtures/orchestrator/two-transfers.json
# → awaiting_signature; the run and its ticket are stored, and the ticket id is printed
```

See [orchestrator.md](orchestrator.md#try-it-end-to-end) for the chain and policy setup.

```bash
npm run test:execution-e2e
# starts a throwaway Anvil; prepare → ticket → approve → the wallet sends each step → verified → succeeded,
# plus a tampered transaction (failed, tx_mismatch_value) and a replayed old one (tx_not_for_ticket)
```
