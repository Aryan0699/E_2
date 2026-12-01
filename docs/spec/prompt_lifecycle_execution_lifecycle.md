# Transaction Pipeline and Execution Lifecycle

> **Last verified against code:** 2026-12-01 (`05869e8`). Phases 1-5 below are the original design narrative and are kept for history. **Section 1a is the current implementation** and takes precedence wherever they differ (the `propose_transaction` handoff, the 10-transaction cap and "approve before send" are superseded). Companion specs: [http-chat.md](http-chat.md) (edge and chat turn), [execution.md](execution.md), [orchestrator.md](orchestrator.md), [policy.md](policy.md), [simulator.md](simulator.md), [autopay.md](autopay.md), [phonebook-and-references.md](phonebook-and-references.md).

## 1. Purpose & Scope

The application allows users to perform blockchain transactions through natural language instead of manually constructing transactions in their wallets.

A single user request may involve sending ETH, transferring tokens, interacting with smart contracts, or performing multiple transactions in a particular order.

The system is responsible for:

- Understanding the user's request and constructing the required transactions.
- Checking whether the transactions comply with configured policies.
- Simulating transactions before spending real funds.
- Identifying which transactions can proceed to wallet confirmation.
- Preventing accidental duplicate execution.
- Verifying submitted transactions on the blockchain.
- Allowing users to navigate between application pages without interrupting active operations.

The implementation is divided into five phases. Phases 1–4 cover transaction construction, simulation, wallet execution and blockchain verification. Phase 5 addresses chat navigation, shared WebSocket communication and exact-turn cancellation.

This document also identifies existing limitations and future optimization opportunities.

## 1a. Current implementation snapshot (2026-12-01)

### Request to ticket (reviewed path, both runtimes)

```text
chat.send (WS)  ── session identity, SIWE wallet + chain, executionMode [+ aps_ token], uploadIds, workflowReply
   │  ChatService: ownership → limits → per-chat lock → attachments (≤4) → input firewall (USER, then EXTERNAL evidence)
   ▼
Agent runtime (minimal | planned)         builder LLM, MCP tools run in a child process, placeholders only
   │  build_txn / build_smart_txn / swap_tokens / to_base_units / resolve ...   → host-owned, in-memory queue
   │  simulate_transaction({})   (host injects queue, account, chain; the model supplies no transaction JSON)
   ▼
Core orchestrator  (policy pre-checks → Anvil fork simulation in order → exclusions/replay → post-policy)
   │  persists simulation_results + transaction_attempts(snapshot, policy fingerprint)
   ▼
Fresh intent reviewer (LLM, separate context)  → rebuild_required (≤3) | cannot_proceed | approve(dry_run | send)
   │  approve + send:  createReviewedExecution.execute()
   │      recheck owner/wallet/chain, age ≤ EXECUTION_TICKET_TTL_MS, policy fingerprint, intent hash, workflow budget
   │      publish the STORED simulation as a ticket (no second simulation); attempt → published
   ▼
Execution ticket  (awaiting_approval ... ticket id = simulation id)
   ├─ wallet mode:  frontend runner → claim → authorize → wallet sign → report txHash → backend verifies on chain
   └─ autopay mode: AutopayExecutor in-process (see autopay.md): same claim/authorize/submit/verify service calls
   ▼
Receipt verification (StepWatcher / ticket.verify_step) → confirmed | reverted | mismatch → ticket succeeded | partially_succeeded | failed
```

### Step and ticket state machines

```text
Step:   prepared ──claim──► claiming ──authorize──► signing ──report hash──► submitted ──verify──► confirmed
                               │                       │                         │                  reverted
                               └─release────────────────┴─ wallet rejection ─► skipped (+ descendants)   mismatch
Ticket: awaiting_approval ─first authorization─► executing ──► succeeded | partially_succeeded | failed
        awaiting_approval ─TTL─► expired        any non-terminal ─reject─► rejected
```

Source of truth: [execution-ticket.ts](../../core/src/domain/execution-ticket.ts) (`TRANSITIONS`, `ExecutionStepStatus`), [execution.service.ts](../../core/src/execution/execution.service.ts), [execution-tickets.repository.ts](../../core/src/repositories/execution-tickets/execution-tickets.repository.ts). The `approve` step of the old design no longer exists on the HTTP surface: the first successful `authorizeWallet` moves `awaiting_approval → executing` directly.

### What is implemented now (new since 2026-11-30)

- **Wallet claims with attempt IDs.** `claimStep` creates a server-generated `attemptId` and writes one row in `execution_wallet_claims` keyed `(chain_id, wallet_address)`: a wallet can have at most one claimed or signing step across all tickets and tabs (`wallet_request_pending` otherwise). `authorizeWallet` and `submitStep` must present the same attempt ID; `releaseClaim` (with `walletRejected`) frees it; `recoverStep` accepts a known hash for an interrupted signing attempt. Ambiguous pre-hash outcomes keep their claim.
- **Partial and skipped states.** A rejected wallet prompt skips that step and its `dependsOn` descendants; unrelated prepared steps may continue; ticket ends `partially_succeeded` when some confirmed and some skipped.
- **Unbounded batches.** Migration 41 removed `step_index BETWEEN 1 AND 10`; HTTP step routes accept any safe positive index. There is no transaction count cap; payload, time/token budgets, policy limits and the 1,000,000-character JSON column bound remain.
- **Fast advancement.** After the backend acknowledges a hash, the next independent step may be claimed without waiting for mining. Steps with `dependsOn` (approvals, resets) must be confirmed first (`step_pending`). With a pre-fixed `nonce` and a skipped step, further claims are refused.
- **Workflow limits.** At publication, `enforceWorkflowLimits` combines the candidate with earlier confirmed native/token spending and reviewed gas maxima of the same parent run, so splitting a request into subtasks cannot reset `maximumPromptAmounts` / `maximumGasCosts`; earlier unfinished steps block publication (`WORKFLOW_PENDING_EXECUTION`).
- **Token-spending evidence.** The verifier decodes ERC-20 `Transfer` logs from the receipt (net debits of the sending wallet, per token) and persists them in `trxn_status.token_spending_json` (migration 37). Approvals do not count as spending.
- **`mayRequestWallet`.** A cancelled or finished planned workflow can no longer request wallet prompts: `claim`/`authorize` skip remaining prepared steps with `workflow_cancelled`. It never blocks reporting or verifying an already broadcast transaction.
- **Background verification.** `StepWatcher` resumes every submitted step on startup and polls with 1 s doubling to 30 s; `ticket.verify_step` lets the UI force a check. Verification compares chain, `to`, `value`, `data` and any fixed nonce/gas/fees, the sender, and that the block is after the simulated block.
- **Reviewed dry runs.** `mode: prepare` produces `simulation_ready` and a preview (`GET /chat/simulations/:id`) without a ticket.
- **History/graph routes** (`/chat/transactions`, `/stats/month`, `/:ticketId/flow`, `/approvals`) and the `stats.month.*` WS subscription read the same tables.
- **Chat hygiene:** rename (`chat.rename`), delete (`DELETE /chat/sessions/:id`, optional `?transactions=true`; refused while a run is active), seed-word review, advanced-mode trace, workflow subscription, multi-attachment prompts.

## 2. Architecture (original design, Phases 1-5)

> The diagram below predates the host-owned queue, reviewer and stored-simulation publication; see section 1a for the current flow.

```text
User Request
    │
    ▼
Chat Agent
    │
    ▼
Transaction Builder Tools
    │
    ▼
Turn-local Transaction Array
    │
    ▼
propose_transaction
    │
    ├── Policy Checks
    └── Sequential Simulation
            │
            ├── Complete Simulation Results
            │
            └── Eligible Transactions
                    │
                    ▼
                Execution Ticket
                    │
                    ▼
                Wallet Review
                    │
                    ├── Claim transaction
                    ├── Perform preflight checks
                    ├── Authorize wallet invocation
                    └── Report transaction hash
                            │
                            ▼
                    App-session WebSocket
                            │
                            ▼
                    Backend Verification
                            │
                            ▼
                        Activity
```

The system separates transaction preparation from actual execution.

The agent understands the user's request and constructs transactions using the available tools. The backend validates those transactions and determines which ones can proceed.

The wallet is responsible for obtaining the user's confirmation, signing and broadcasting transactions.

After a transaction is broadcast, the frontend requests verification through the existing WebSocket connection. The backend checks the blockchain and records the transaction's outcome.

## 3. Implemented Phases

### 3a. Phase 1 — Build and Propose Transactions

#### Purpose

A user may request multiple transactions in a single message.

For example, the user might ask the assistant to send ETH to one address, transfer USDC to another address and interact with a smart contract.

Previously, the agent was responsible for collecting transaction payloads from different tool calls and passing them back to the proposal tool.

This introduced unnecessary context usage and created opportunities for transaction payloads to be incorrectly reconstructed.

#### Implementation

The agent now maintains an internal transaction array for the current conversation turn.

A turn represents one user request and its corresponding agent processing.

Two existing tools construct transactions:

- `build_txn` constructs native currency transfers.
- `build_smart_txn` constructs smart contract interactions.

Every successful builder call appends its transaction to the same array.

```text
build_txn()       → T1
build_smart_txn() → T2
build_txn()       → T3

Transaction array: [T1, T2, T3]
```

The agent receives a minimal confirmation that a transaction was constructed successfully. It does not need to retain the complete transaction payload in its context.

Transaction amounts are represented as decimal wei strings to avoid floating-point precision errors.

The wallet and chain context are established for the batch. Contract references are resolved using the corresponding chain because the same contract may have different addresses on different networks.

After constructing all required transactions, the agent calls `propose_transaction` once.

The tool supports two modes:

| Mode | Behaviour |
|---|---|
| `simulate` | Simulate the requested transactions and display their results without creating an execution ticket. |
| `propose` | Simulate the requested transactions and prepare eligible transactions for wallet confirmation. This is the default mode. |

The backend consumes the internal transaction array directly. The agent does not reconstruct the transactions or determine which simulation results should proceed to execution.

| Source | Role |
|---|---|
| [Agent tools](../../agents/openai-sdk/src/minimal/tools.ts) | Maintain the transaction array and pass its contents to the proposal tool. |
| [Plain builder](../../core/src/mcp/mcp_tools/build_txn.ts), [Contract builder](../../core/src/mcp/mcp_tools/build_smart_txn.ts) | Construct native transfers and smart contract transaction requests. |
| [Proposal tool](../../core/src/mcp/mcp_tools/propose_transaction.ts) | Provide a common entry point for simulation and execution preparation. |

Commit: `35eb848`.

### 3b. Phase 2 — Continue with Eligible Simulated Steps

#### Purpose

When a user requests several independent transactions, the failure of one transaction should not automatically prevent the others from proceeding.

However, some transactions may depend on the successful completion of earlier transactions.

The system must distinguish between transactions that can proceed independently and transactions whose execution depends on an excluded operation.

#### Implementation

Transactions are simulated sequentially on a private copy of the blockchain state, known as a fork.

Where supported, the simulator takes a snapshot before each transaction. A snapshot allows the previous blockchain state to be restored if that transaction fails.

When a transaction succeeds, its state changes are preserved.

When a transaction fails, its simulated effects are rolled back, including gas consumption and nonce changes. A nonce is the transaction counter associated with an account.

Consider five requested transactions:

| Original transaction | Simulation outcome | Execution eligibility |
|---|---|---|
| T1 | Success | Eligible |
| T2 | Failure | Excluded |
| T3 | Success | Eligible |
| T4 | Failure | Excluded |
| T5 | Success | Eligible |

All five results remain visible to the user.

Assuming T1, T3 and T5 do not depend on the failed transactions and satisfy the applicable policies, only those three are prepared for wallet confirmation.

```text
Original batch:
[T1, T2, T3, T4, T5]

Simulation:
[Pass, Fail, Pass, Fail, Pass]

Candidate subset:
[T1, T3, T5]

Policy validation and replay:
[T1, T3, T5]

Wallet requests:
[T1, T3, T5]
```

The original transaction numbers are preserved so the user can associate simulation results with execution results.

| Original transaction | Wallet execution position |
|---|---|
| T1 | Step 1 |
| T3 | Step 2 |
| T5 | Step 3 |

A successful transaction is not automatically eligible simply because it did not revert. The orchestrator also considers whether an excluded transaction could have affected its execution.

For example, a token swap may require a previous token approval. If the approval fails, the swap cannot automatically be treated as an independent transaction.

#### Transaction Integrity

The system uses three mechanisms to maintain consistency between transaction preparation and simulation.

| Mechanism | Purpose |
|---|---|
| Immutable intent | Prevents validated transaction data from being modified during processing. |
| Canonical hashing | Produces a consistent identifier for the transaction intent, including the wallet, chain and ordered transaction data. |
| Session and step binding | Associates simulation results with the correct simulation session and transaction position. |

The orchestrator and simulator use these mechanisms to verify that they are processing the intended transaction sequence.

If no transactions remain eligible, no execution ticket is created.

#### Handling Delegated Transfers

Some recipient accounts may execute additional code when receiving a transaction. Such transfers require additional consideration because their effects may differ from ordinary ETH transfers.

A previously reported issue occurred when transactions successfully completed simulation but were subsequently excluded during eligibility checks.

This included delegated transfers for which the simulator could not sufficiently explain certain effects.

The follow-up implementation allows eligible transfers to continue while preserving the original results and relevant warnings.

The exact account classification and policy requirements remain important because successful code execution does not necessarily establish that every financial effect is acceptable.

#### Future Optimization — Conditional Replay

The current approach re-simulates the retained transactions to verify that the reduced batch works without the excluded transactions.

For N original transactions and K retained transactions, a simulation followed by one full subset replay requires N + K transaction simulations.

For example:

```text
Original simulation: 5 transactions
Subset replay:       3 transactions
Total:               8 simulations
```

This can introduce unnecessary computational and RPC overhead.

If the initial simulation has already rolled back every excluded transaction correctly, and the retained state transitions exactly match the executable subset, repeating those simulations may be redundant.

A future optimization should investigate reusing the original simulation evidence and replaying transactions only when the retained sequence differs from the sequence actually simulated.

Exact-subset policy validation, dependency checks and simulation integrity must remain enforced.

This optimization is not part of the current implementation.

Sources: [Orchestrator](../../core/src/orchestrator/orchestrator.ts), [Simulator spec](./simulator.md).

Commits: `5c523e1` and `10e762e`.

### 3c. Phase 3 — Authorize Wallet Attempts and Recover Transaction Hashes

#### Purpose

After simulation, eligible transactions are prepared for wallet execution.

The system must prevent duplicate execution when multiple browser tabs attempt to execute the same transaction or when communication with the wallet is interrupted.

For example, the wallet may successfully broadcast a transaction, but the browser may close before reporting its transaction hash.

Automatically retrying such a transaction could result in a duplicate payment.

#### Implementation

Each transaction has an execution record that stores its current status.

The normal execution lifecycle is:

```text
prepared
    ↓
claiming
    ↓
signing
    ↓
submitted
    ↓
confirmed
```

| Status | Meaning |
|---|---|
| `prepared` | The transaction is ready for execution. |
| `claiming` | An execution attempt owns the transaction, but wallet invocation has not yet been authorized. |
| `signing` | Wallet invocation has been authorized. A broadcast may now be possible. |
| `submitted` | The transaction hash is available and the backend can verify the transaction. |
| `confirmed` | Successful on-chain execution has been verified. |

An `attempt_id` is stored in the existing execution step record.

This identifies the current execution attempt and prevents stale frontend requests from continuing after their original claim is no longer valid.

For example:

```text
Tab A claims a transaction using Attempt A.

Attempt A is released.

Tab B claims the same transaction using Attempt B.

Tab A sends a delayed authorization request.

The backend rejects Attempt A.
```

The backend performs atomic status and attempt-ID checks when changing execution state.

An atomic operation either completes the required state change or leaves the previous state unchanged. This prevents conflicting execution attempts from both acquiring authorization.

Before wallet invocation, the transaction undergoes preflight checks to validate its current execution conditions.

If preflight fails before authorization, the claim can be safely released because that attempt has not been authorized to invoke the wallet.

#### Recovering Interrupted Transactions

Consider the following situation:

```text
User confirms the transaction in MetaMask.
                    ↓
MetaMask broadcasts the transaction.
                    ↓
Browser closes before reporting the hash.
```

The backend cannot determine from the missing response alone whether the transaction was broadcast.

The transaction therefore remains blocked from automatic resubmission.

The user can recover the original transaction hash from the wallet and report it to the application.

The backend verifies that the supplied hash corresponds to the originally prepared transaction before settling its execution record.

An unrelated hash does not resolve the original transaction and leaves it in the `signing` state.

Older claiming records are handled conservatively because their previous status cannot establish whether wallet invocation had already been authorized.

Sources: [Execution service](../../core/src/execution/execution.service.ts), [Execution ticket repository](../../core/src/repositories/execution-tickets/execution-tickets.repository.ts), [Wallet runner](../../frontend/src/features/execution/runner.ts).

Commit: `174849b`.

### 3d. Phase 4 — Verify Transactions While the App Is Connected

#### Purpose

A transaction may remain pending on the blockchain after the user confirms it in their wallet.

The user should not need to remain on the wallet review page until the transaction is confirmed.

They should be able to navigate to Chat, Activity or another application page while submitted transactions continue being verified.

#### Implementation

Transaction verification now belongs to the authenticated application session rather than the wallet review page.

The application uses its existing WebSocket connection to request verification from the backend.

```text
Wallet broadcasts transaction.
                ↓
Transaction hash is stored.
                ↓
Frontend requests verification.
                ↓
Backend checks the blockchain.
                │
                ├── Pending → Check again later
                │
                └── Settled → Persist result and update Activity
```

When the frontend connects or reconnects, it discovers submitted transactions belonging to the signed-in user and resumes verification.

The backend deduplicates overlapping verification requests for the same transaction.

| Situation | Behaviour |
|---|---|
| User leaves wallet review | Submitted transactions continue being verified. |
| Transaction remains pending | The frontend requests verification again. |
| Connection is interrupted | Verification requests pause until reconnection. |
| Transaction settles | The backend records the result and Activity is updated. |
| Wallet prompt is already open during navigation | Its transaction hash can still be reported. |
| Another transaction is waiting for wallet confirmation | Leaving review prevents the application from automatically opening another prompt. |

Previously, the backend used a background component called the step watcher to monitor submitted transactions.

The current implementation replaces that watcher with frontend-driven verification.

The frontend determines when another check is needed. The backend remains responsible for verifying blockchain data and recording the result.

No additional backend server, permanent database table or background watcher is required.

The older watcher diagram in the [Execution spec](./execution.md) describes the previous architecture.

Sources: [Ticket hook](../../frontend/src/features/execution/useTicket.ts), [Realtime client](../../frontend/src/features/realtime/socket.ts), [Ticket handlers](../../core/src/http/ws/handlers/ticket.handlers.ts).

Commit: `0521441`.

## 4. Phase 5 — Chat Navigation and Shared WebSocket Communication

#### Purpose

Phase 4 allows transaction verification to continue when users navigate between application pages.

However, the chat system previously depended on the lifetime of the Chat page.

Consider the following situation:

1. The user sends a prompt.
2. The agent starts processing the request.
3. The user switches to Activity.
4. The agent finishes processing.
5. The user returns to Chat.

The expected behaviour is that the original conversation displays the agent's progress or completed response.

Navigating away from Chat should not be treated as a request to cancel the agent.

#### Previous Architecture

Before Phase 5, the application maintained two separate WebSocket clients.

```text
Authenticated Application
│
├── Chat Page
│   ├── Conversation state
│   ├── Active agent turn
│   └── ChatSocket
│
└── RealtimeClient
    └── Transaction verification
```

The chat connection was owned by a component inside the Chat page.

When the user changed pages, React removed that component. This is known as unmounting.

The component's cleanup logic closed the dedicated `ChatSocket` and rejected pending frontend requests.

As a result, the frontend could lose the active response even if the backend continued processing it.

| Component | Behaviour before Phase 5 |
|---|---|
| `AppShell` | Removed the Chat page when the route changed. |
| `ChatView` | Maintained conversation history and active-turn state locally. |
| `LiveChat` | Owned and closed the dedicated chat connection. |
| `ChatSocket` | Managed chat requests and pending responses. |
| Backend chat handler | Sent progress and final replies to the connection that initiated the request. |

The inspected implementation explains why the frontend could lose an agent's response during navigation.

Whether the backend completed or cancelled the agent run in the original reproduction still requires runtime confirmation.

### 4a. Phase 5 Architecture and Implementation

The application now maintains chat state and the shared WebSocket connection at the authenticated session level.

```text
Authenticated Application Session
│
├── Chat Session State
│   ├── Conversation list
│   ├── Loaded message histories
│   ├── Selected conversation
│   └── Pending agent request
│
├── RealtimeClient
│   └── Shared WebSocket /ws
│       │
│       ├── chat.*
│       │   └── ChatService
│       │       └── RunRegistry
│       │           └── Agent runtime
│       │
│       └── ticket.*
│           └── ExecutionService
│               └── Blockchain verification
│
└── Application Router
    ├── Chat
    ├── Activity
    ├── Permissions
    ├── Phonebook
    └── Wallet Review
```

The router determines which page is visible. It no longer determines whether an active chat request continues.

Chat and execution remain separate responsibilities while sharing the same authenticated connection.

#### Preserve Chat Across Navigation

The new `useChatSession` hook maintains conversation information and pending agent requests above the page router.

The state that must survive navigation includes:

- The conversation list and selected conversation.
- Previously loaded message histories.
- The currently pending agent request.
- Agent progress and its final response.

The Chat page retains only presentation-related state, such as the composer, focus, modal visibility and scroll position.

Unsent drafts can remain local to the page.

This allows the Chat UI to unmount normally while its underlying conversation state remains available.

```text
User sends a prompt.
        ↓
Pending request is stored in useChatSession.
        ↓
User opens Activity.
        ↓
Chat UI unmounts.
        ↓
Shared connection remains active.
        ↓
Agent response updates the original conversation.
        ↓
User returns to Chat and sees the result.
```

The active request retains the identity of its original conversation. Changing the selected conversation must not cause the response to appear in another conversation.

Returning to an already loaded conversation does not require another history request while its cached data and connection remain valid.

A completed agent response must not automatically change the current page or open wallet review.

#### Consolidate WebSocket Communication

The application previously used `ChatSocket` for chat and `RealtimeClient` for transaction verification.

Phase 5 moves the required request-handling logic from `ChatSocket` into the existing `RealtimeClient`.

The dedicated `ChatSocket` implementation is removed.

```text
Before:

ChatSocket      → Chat communication
RealtimeClient  → Transaction verification

After:

RealtimeClient  → Chat communication
                → Transaction verification
```

Each outgoing request has an identifier. Incoming replies use `replyTo` to identify the original request.

The client uses a map of pending requests to route responses directly to their corresponding handlers.

Progress messages can update an active request without completing it. A terminal response completes the corresponding request and releases its pending handler.

Chat processing and transaction verification can continue concurrently over the shared connection.

A long-running agent request must not block a transaction verification request simply because both use the same WebSocket.

The existing transaction subscriptions, user ownership checks and backend verification deduplication remain in place.

#### Authentication and Connection Interruptions

The application currently has no automatic authentication token renewal.

Signing in again, including as the same user, creates a new authenticated session and connection.

When the previous session ends, its pending request handlers and session-owned chat state are disposed.

This prevents late responses from the previous session from updating the new session.

If the WebSocket disconnects after a prompt has been sent, the application may not know whether the backend completed the request.

The frontend therefore reports the delivery interruption rather than automatically resending the prompt.

Persisted conversation history can be refreshed after reconnection.

Automatic recovery of an active agent turn after a browser refresh, network disconnection or backend restart is outside the scope of Phase 5.

#### Explicit Cancellation — Separate Responsibility

Although navigation persistence and prompt cancellation share the same chat infrastructure, they address different problems.

Navigation should preserve an active turn. Pressing Stop should explicitly request cancellation of a particular turn.

Previously, chat cancellation identified the conversation but did not necessarily identify the exact agent turn that the user wanted to stop.

This could create the following race condition:

```text
Turn A is running.

User presses Stop for Turn A.

Turn A finishes.

Turn B starts in the same conversation.

The delayed Stop request reaches the backend.
```

A cancellation request intended for Turn A must not cancel Turn B.

Phase 5 reuses the existing `turnId` returned by `chat.accepted`. The same identifier is already used by `RunRegistry` to identify the backend run.

The cancellation request includes both identifiers:

```typescript
chat.cancel {
  chatSessionId,
  turnId
}
```

The conversation ID identifies the conversation. The turn ID identifies the exact operation to cancel.

The backend checks ownership, conversation identity and the active run before requesting cancellation.

If the user presses Stop before the backend accepts the request, the frontend records the cancellation intention against the pending request. Once acceptance returns the turn ID, the Stop request can target the correct run.

During attachment upload, local cancellation can abort the upload where supported.

The cancellation flow is:

```text
Stop button
    ↓
RealtimeClient
    ↓
chat.cancel
    ↓
ChatService.cancel
    ↓
RunRegistry
    ↓
Agent cancellation signal
```

The frontend must apply the terminal response only to the matching pending turn.

If the agent finishes before cancellation succeeds, its completed response should be retained. A delayed Stop must not affect a newer turn or dismiss an unrelated clarification question.

Stopping an agent request does not reverse a blockchain transaction that has already been broadcast.

Such transactions remain subject to the existing execution and verification lifecycle.

The exact-turn cancellation changes have focused automated test coverage. A complete audit of cancellation propagation through model inference, MCP tools, simulation and resource cleanup remains a separate verification task.

### 4b. Computational Complexity and Future RunRegistry Optimization

#### Current Communication Complexity

The shared WebSocket implementation preserves direct map-based request routing.

| Operation | Complexity |
|---|---|
| Route an incoming reply to its pending request | O(1) average |
| Locate a run using its turn ID | O(1) average |
| Notify subscribers of a ticket update | O(S) |
| Clean up pending requests during disconnect | O(P) |
| Store loaded conversation histories | O(H) |
| Store retained RunRegistry entries | O(R) |
| Check existing runs during run admission | O(R) |

Where:

- P is the number of pending requests.
- S is the number of subscribers to a particular ticket.
- H is the total number of loaded messages.
- R is the total number of retained runs.

The browser now maintains one authenticated WebSocket connection instead of two while both features are active.

Conversation histories are stored in one session-owned state. Progress updates modify the pending-send record without copying the stored message histories.

Navigation to an already loaded conversation does not introduce another agent execution, chat request or WebSocket connection.

React rendering overhead remains a separate consideration. Constant-size state updates do not necessarily guarantee constant rendering cost.

#### Existing RunRegistry Limitation

The backend's `RunRegistry` stores information about agent executions.

Currently, completed runs remain in the registry until the backend process restarts.

As more runs complete, registry memory continues growing.

The existing run admission logic also scans retained entries to determine whether another run is already active in the same conversation.

This results in O(R) work for admission and O(R) retained registry memory.

If repeated full scans continue as the registry grows, their cumulative cost can become quadratic over the lifetime of the process.

Exact-turn cancellation can use the existing run-ID map directly instead of scanning and sorting active runs.

A future optimization could maintain a direct index of active runs for each conversation, reducing repeated registry scans.

However, immediately deleting completed runs would change existing REST API behaviour.

Completed entries currently support status lookups and allow late REST cancellation requests to return:

```text
409 RUN_ALREADY_FINISHED
```

Removing those entries immediately could cause the same requests to return `404` instead.

Phase 5 therefore preserves the existing registry retention and REST contracts.

Registry optimization should be handled separately after defining how completed-run information needs to remain accessible.

### 4c. Per-file Reference

| File | Responsibility |
|---|---|
| [App.tsx](../../frontend/src/app/App.tsx) | Establish authenticated session ownership and make the shared connection and chat state available above page routing. |
| [useChatSession.ts](../../frontend/src/features/chat/useChatSession.ts) | Maintain conversation history, selected conversation, pending requests and their outcomes independently of the Chat page. |
| [LiveChat.tsx](../../frontend/src/features/chat/LiveChat.tsx), [ChatPage.tsx](../../frontend/src/pages/ChatPage.tsx) | Render conversation state and handle user interaction without owning the underlying connection lifecycle. |
| [ExecutionView.tsx](../../frontend/src/features/execution/ExecutionView.tsx) | Participate in the shared authenticated connection while preserving the existing execution behaviour. |
| [socket.ts](../../frontend/src/features/realtime/socket.ts) | Manage shared WebSocket communication, pending requests, response routing, transaction subscriptions and disconnect handling. |
| [backend.ts](../../frontend/src/features/chat/backend.ts) | Connect chat operations to the shared realtime client. |
| [chat.handlers.ts](../../core/src/http/ws/handlers/chat.handlers.ts) | Process WebSocket chat requests and exact-turn cancellation. |
| [chat.service.ts](../../core/src/chat/chat.service.ts) | Coordinate agent execution and validate cancellation against the intended conversation and turn. |
| [cancel_prompt.registry.ts](../../core/src/http/services/cancel_prompt.registry.ts) | Track agent runs and their cancellation signals while preserving existing registry contracts. |

#### Production Changes

| Metric | Reported result |
|---|---:|
| Production files changed | 10 |
| Lines added | 427 |
| Lines removed | 448 |
| Net change | −21 lines |

The reported changes include:

- Addition of `useChatSession.ts`.
- Removal of `chatSocket.ts` and its dedicated `ChatSocket` implementation.
- Removal of chat's separate authentication and connection setup.
- Removal of the unnecessary `ChatPage()` wrapper and unused request key.
- Use of in-app navigation for ordinary Activity review links.

The transaction construction, simulation and execution contracts from Phases 1–3 remain outside the reported Phase 5 implementation changes.

Phase 4 verification continues through the shared connection.

## 5. Verification

### Implemented Phase Verification

| Phase | Regression cases |
|---|---|
| Phase 1 — Transaction construction | Verify that transactions are constructed in order, preserve the intended wallet and chain, and reach the proposal tool without being reconstructed by the agent. |
| Phase 2 — Selective simulation | Verify the five-transaction mixed-result scenario using Anvil. Check failed prerequisites, all-failed batches, policy denial, transaction numbering and simulation-only mode. |
| Phase 3 — Wallet execution | Verify concurrent claims, stale attempts, preflight failure, atomic settlement, interrupted wallet responses and transaction hash recovery. |
| Phase 4 — Transaction verification | Verify submitted transactions outside wallet review, reconnection, owner isolation, concurrent verification requests and prevention of additional wallet prompts after navigation. |
| Phase 5 — Chat navigation | Verify that agent processing and its response survive page navigation without duplicate requests or additional WebSocket connections. |

### Phase 5 Navigation Verification

| Scenario | Expected result |
|---|---|
| Send a delayed prompt, open Activity and return before completion. | The same agent turn remains active. Only one request reaches the backend. |
| Agent completes while Activity or wallet review is open. | The current page remains open. The completed response appears once in its original conversation. |
| Return to an already loaded conversation. | Existing history is reused without an unnecessary history request. |
| Switch between conversations during an active turn. | The response is associated with the original conversation. |
| Sign out or replace the authenticated session. | Old messages and pending response handlers cannot update the new session. |
| WebSocket disconnects after a prompt is sent. | The frontend reports uncertain delivery. Reconnection does not automatically resend the prompt. |
| A transaction settles while an agent request is active. | Both operations continue independently through the shared connection. Activity updates without opening another wallet prompt. |

### Cancellation Verification

Cancellation must be verified independently from navigation persistence.

| Scenario | Expected result |
|---|---|
| Press Stop after returning to Chat. | Cancellation targets the correct active turn. |
| Press Stop before backend acceptance. | The pending cancellation is associated with the correct turn once accepted. |
| A delayed Stop arrives after a newer turn starts. | The newer turn remains unaffected. |
| Completion occurs before cancellation succeeds. | The completed answer is preserved. |
| Press Stop multiple times. | Repeated cancellation requests do not affect unrelated turns. |
| An existing blockchain transaction has already been broadcast. | Transaction verification continues independently of agent cancellation. |

Further cancellation verification must trace the signal through the agent runtime, model inference, MCP tool execution, transaction construction and simulation.

The objective is to determine whether cancellation actually stops processing and releases resources, rather than merely updating the frontend state.

### Reported Test Results

| Test suite | Result |
|---|---|
| Frontend TypeScript type-checking | Passed |
| Frontend tests | 56 passed |
| Focused core chat tests | 7 passed |
| Anvil-backed execution tests | 11 passed |
| Broader core tests | 38 passed, 3 failed, 1 skipped |
| Signed-in browser navigation walkthrough | Not performed |

The three broader core failures were reported to involve attachment processing in an environment missing `pdfjs-dist`.

One OCR test was skipped.

The attachment failures require confirmation before they can be treated as unrelated to the implementation.

### Remaining Verification and Future Work

Before considering Phase 5 fully verified:

1. Manually test Chat → Activity → Chat in a signed-in browser using a delayed agent response.
2. Confirm that navigation causes no duplicate requests, socket reconnections or unnecessary history loading.
3. Verify that an off-page response appears in the original conversation without automatically changing the current page.
4. Independently audit cancellation propagation and resource cleanup.
5. Resolve or explain the attachment test failures.

The following optimization opportunities remain outside the current implementation:

| Optimization | Objective |
|---|---|
| Conditional simulation replay | Avoid repeating transaction simulations when the original evidence already represents the executable subset. |
| RunRegistry indexing | Avoid repeated scans of retained runs during agent admission. |
| Completed-run retention | Bound registry memory without breaking existing REST contracts. |
| Frontend rendering | Eliminate unnecessary rendering caused by progress updates, if demonstrated through measurement. |
| Durable agent recovery | Recover accepted agent turns after browser reload, connection loss or backend restart without duplicate execution. |

The architectural principle is that application pages control visibility, while the authenticated session owns active operations. The backend remains responsible for transaction correctness, execution safety and blockchain verification.

## 6. Autopay execution path (the one case where the backend signs)

For a prompt sent with `executionMode: 'autopay'` and a valid `aps_...` session token (see [autopay.md](autopay.md)), the model still only sees placeholders and never the key or token. The host selects the Autopay wallet (`withAutopayAccount`), the reviewed ticket records `executionMode:'autopay'` and the session reference, and `AutopayExecutor` (polling every `AUTOPAY_POLL_INTERVAL_MS`) runs the same `claimStep → authorizeWallet → sign → submitStep → verifyStep` calls with the wallet's decrypted key held only in a short-lived buffer. Additional host checks: owner, chain and account must be the Autopay wallet's; ticket newer than the arming; each step within `max_tx_wei`; whole ticket within the remaining budget (value plus gas reserve); session nonce advanced compare-and-set; budget reserved/settled/released in the append-only ledger; a result report is written for the owner. Autopay tickets are never offered to the MetaMask runner.

## 7. Trust boundary: enforced in code, outside the LLM

- Identity, wallet and chain: from the verified session, injected by the host (`ChatHost`, MCP host metadata); model arguments cannot override them.
- Transaction content: the builder cannot hand the simulator raw JSON; the queue is host-owned and the ticket is published from the stored simulation whose hash matches the snapshot (`SIMULATION_MISMATCH` otherwise).
- Policy (allowed chains/operations, per-transaction, per-prompt, daily/monthly, gas, blocked addresses) is evaluated by core's policy engine on the final candidate and again at publication through the policy fingerprint; reviewer approval is not a policy check.
- The reviewer can only approve/reject/rebuild; it cannot publish, choose a simulation ID or change mode (host forces dry run for `prepare`).
- Wallet mode: the backend never holds a key and never broadcasts. It authorizes an attempt, then verifies the hash the user's wallet reported against the ticket. This verification is **after the fact**: it cannot stop a compromised frontend from sending a different transaction, only mark it `mismatch` and halt later steps.
- Ticket access is owner-scoped (`ticket_not_found` for foreign tickets); every transition is compare-and-set; reporting the same hash twice is idempotent; a hash cannot be reused (`tx_hash_reused`).

## 8. Known issues / limitations / pending work

Verified 2026-12-01 unless marked "handover".

1. **One wallet claim per (chain, wallet) is global.** `execution_wallet_claims` has `PRIMARY KEY(chain_id, wallet_address)` ([migrations/index.ts](../../core/src/db/migrations/index.ts):1017-1027). A claim whose outcome is ambiguous (browser closed after a prompt) is intentionally not released by a timer and blocks every other ticket for that wallet until recovered/released. There is no operator tooling or expiry for orphaned claims.
2. **Verification is post-hoc.** A user-approved wallet transaction that differs from the ticket is detected only after it is mined ([viem-verifier.ts](../../core/src/execution/viem-verifier.ts):`firstMismatch`). Earlier submitted steps cannot be undone.
3. **Ticket TTL is checked at every `authorizeWallet`** ([execution.service.ts](../../core/src/execution/execution.service.ts):219), so a long multi-step ticket (for example waiting on an approval confirmation) can expire between steps and leave later steps unsignable. Hash reports are still accepted after expiry. Default 15 min (`EXECUTION_TICKET_TTL_MS`), counted from the simulation, not from review.
4. **No idempotency key on `chat.send`.** A retried send after an uncertain delivery starts a fresh turn. Execution routes are idempotent per attempt id and hash; a repeated `ticket_ready` announcement is not authorization (handover §10 P2).
5. **Actual fees are not recorded.** Cumulative gas for earlier mined transactions uses reviewed maxima, not actual fees; token spending evidence comes only from `Transfer` logs ([token-spending.ts](../../core/src/execution/token-spending.ts)). Rows before migration 37 have NULL evidence and, when token limits are configured, publication fails closed with `WORKFLOW_USAGE_UNAVAILABLE` while the historical daily/monthly check is best-effort ([transaction-spending.repository.ts](../../core/src/repositories/transaction-spending.repository.ts):82).
6. **Fork-state handling uses drop/replay**, not snapshots; failed steps do not automatically restore fork state and internal simulation work can exceed one pass (handover §4, §10). Cumulative per-step reports can reach the 1,000,000-character column bound for very large batches.
7. **Restart and recovery edges.** `recoverInterruptedRuns` fails only non-workflow runs; an interrupted planned model call without a published ticket stops explicitly; published stages reconcile after restart. Backend leases assume one host (handover §4, §10).
8. **Planner subtasks run sequentially** even when independent; wait is per ticket settlement.
9. **Frontend/Autopay differences.** Autopay steps run one at a time inside the executor; wallet-style pipelining is not guaranteed there.
10. **Original Phase-5 verification gaps** listed in section 5 (manual navigation walkthrough, cancellation propagation audit, attachment test failures) were not re-run for this revision; the handover reports 95 frontend and 56 agent tests passing and notes the full core suite and live model/wallet runs were not executed.
11. **Request-time TOCTOU in policy fingerprint.** The fingerprint covers `user_policy_configs` and `phonebook_blocked` only; it does not cover contract allowlists or token registry changes (registry code is loaded at process start).

## 9. Config knobs

`EXECUTION_TICKET_TTL_MS` (900000), `EXECUTION_CONFIRMATIONS` (1), `EXECUTION_RECEIPT_TIMEOUT_MS` (60000), `EXECUTION_RPC_TIMEOUT_MS` (10000), `RPC_URL_<chainId>`, `SIMULATOR_*` (see [simulator.md](simulator.md)), `CHAT_RUN_TIMEOUT_MS` (300000), `CHAT_MAX_RUNS_PER_USER` (2), `AUTOPAY_*` ([autopay.md](autopay.md)); agent-side `PLANNER_MAX_STEPS` (6, max 20), model token budget 100,000, history 10, clarification cap 2 ([agents.md](agents.md)). Hard-coded: reviewer correction limit 3, planner plan revisions 3, StepWatcher backoff 1-30 s, step-watcher/`StepWatcher` one loop per step, prerequisite waits in the frontend runner.
