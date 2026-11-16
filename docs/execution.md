# Execution (user's wallet)

How a checked request gets from the orchestrator to the chain when the **user** holds the keys. The backend never
signs for the user and never sees their wallet: it hands over unsigned transactions, the user approves and signs in
their own wallet (browser or mobile), and the backend checks what actually landed on chain.

Code: [`core/src/domain/execution-ticket.ts`](../core/src/domain/execution-ticket.ts) (states and rules),
[`core/src/domain/transaction-request.ts`](../core/src/domain/transaction-request.ts) (unsigned transactions),
[`core/src/repositories/execution-tickets/`](../core/src/repositories/execution-tickets/) (storage) ·
Contract: [`contracts/transaction-request.schema.json`](../contracts/transaction-request.schema.json) ·
Tests: [`core/test/unit/repositories/execution-tickets.repository.test.ts`](../core/test/unit/repositories/execution-tickets.repository.test.ts)

## Status

| Part | State |
|---|---|
| `Orchestrator.prepare()`: checks, then handoff ([orchestrator.md](orchestrator.md)) | Done |
| Execution tickets: storage, state machine, expiry | Done |
| Execution service: approve, submit step, reject | Not built yet |
| On-chain verification of each sent transaction | Not built yet |
| Transport (HTTP for the client, MCP status tool for the agent) | Not built yet |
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
       ├──reject──► rejected ◄────┤◄──────────wallet reject─────────┤
       │                          │                                 └──mismatch / revert──► failed
       └──────past expiresAt──────┴──► expired
```

| Rule | Why |
|---|---|
| Created only from an `awaiting_signature` run with a handoff | a ticket always describes a request that passed every check |
| Every move is compare-and-set (`from` must still be the current status) | two clients, or a double click, cannot both approve or both submit |
| Moves outside the diagram throw; terminal states are final | no path skips approval |
| `executedSteps` only goes up and never past `stepCount` | the count of mined steps cannot be rewritten |
| Expires `EXECUTION_TICKET_TTL_MS` after creation (default 15 min) while `awaiting_approval` or `approved` | the simulation describes the chain as it was; an old one is not approved |
| Never expires once `executing` | a sent transaction must still be verified |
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

Table `execution_tickets` (migration 5) in the encrypted app database. `requests_json` holds the unsigned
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
| `created_at`, `updated_at`, `expires_at` | unix milliseconds |

## Try it

```bash
npm run orchestrate -- --prepare --save test/fixtures/orchestrator/two-transfers.json
# → awaiting_signature; the run and its ticket are stored, and the ticket id is printed
```

See [orchestrator.md](orchestrator.md#try-it-end-to-end) for the chain and policy setup.
