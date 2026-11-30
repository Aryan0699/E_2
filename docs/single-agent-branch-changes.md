# Changes since `single_agent`

> Historical snapshot through `5a0155a`. For the current planner/shared-startup implementation and pending work, see the [implementation handover](implementation-handover.md).

This file records the functional changes applied after bringing the `single_agent_withReviewer` work into this branch, followed by the integration fixes, per-request Autopay, and ERC-20 swap work.

## Comparison and scope

| Item | Reference |
| --- | --- |
| Current branch | `single_agent_merged_kind_of` |
| Original `single_agent` baseline | `96e8ad279813f1afcbbb9aed07175b7f1f10c0e9` |
| Implementation snapshot described here | `5a0155a358bbfdcbbe4fdc3934d29178078f59b0` |
| Documentation date | 30 November 2026 |

The comparison uses the actual code difference from the pinned baseline. Earlier conversation plans are included only where they became implementation. The latest commit still records unresolved swap problems; those are listed below rather than treated as completed fixes.

The main integration commits on this branch are:

| Commit | Work covered |
| --- | --- |
| `c994128` | Integrated reviewer-branch functionality with the newer `single_agent` code, including wallet progress, policy, simulation, and compatibility fixes. Despite its title, Git records this as a single-parent integration commit. |
| `8b4d155` | Fixed Autopay account selection and added explicit per-request Autopay selection and reviewed prepare-only previews. |
| `5a0155a` | Integrated token/deployment lookups, swap construction, approvals, dependency handling, UI support, and the subsequent continuation fix. Its commit message also notes remaining problems. |

The ERC-20 source commits were `2878d6039aee5fa5abe555e48fb5e727d62a6a4a` and `534c7246f2559952f9624819243cfab478cbaf1b`. Their functionality was adapted to the current architecture rather than copied as an independent proposal pipeline.

## 1. Existing functionality that was preserved

The baseline already had a private transaction build buffer, native/ERC-20 builders, arbitrary contract-call execution, a single tool-using agent, placeholder resolution and output masking, Autopay infrastructure, wallet claims/attempt IDs, and authenticated chat/execution APIs.

It also already contained attachments and their firewall checks, chat management, policy settings, custom chains, richer simulation displays, and transaction-history/graph work. Those are not all new features from this integration.

The changes below extend or correct that existing functionality.

## 2. Private queue and preparation flow

- Strengthened the existing build buffer into a validated invocation-local queue with immutable attempt snapshots.
- Native and smart-contract builds return `{ status: "queued", queuedCount }` to the builder agent. Resolved addresses, wei values, calldata, and annotations stay inside trusted code.
- Added the agent-facing `simulate_transaction({})` flow. The agent does not assemble or supply the final transaction array, execution wallet, chain, or simulation ID.
- The adapter supplies queued steps, normalizes native hex wei with `BigInt`, adds native `data: "0x"`, and preserves contract annotations.
- Serialized queue mutations and preparation, including asynchronous reference resolution. Preserved protection against duplicate tool-call processing.
- Limited the queue to ten actual transactions; swap approvals also consume this limit. Failed builds do not partially append their output.
- Added explicit freeze, cancellation, disposal, and late-result handling. A late build cannot repopulate a cancelled queue.
- Clear the mutable queue after publication, a requested rebuild, terminal failure, clarification, cancellation, or invocation completion.
- Clarification keeps the logical task and saved answers, but resumes with a fresh queue and rebuilds the request.

Standalone MCP/CLI interfaces remain different from the chat adapter: the underlying builders can still return unsigned transaction objects, and `propose_transaction` remains available for compatibility.

## 3. Fresh intent reviewer

- Added a separate, compact intent-review call after simulation, using the configured model without the builder's chat history.
- The reviewer receives the original sanitized request, clarification answers, relevant reference origins, per-item construction inputs, outcomes, and gas information.
- Added persistent provenance for trusted reference producers such as contact resolution and reference calculation.
- Reviewer decisions are `approve`, `rebuild_required`, or `cannot_proceed`, with send/dry-run intent, findings, and warnings. Legacy decisions are normalized conservatively.
- A concrete construction mismatch returns to the builder and empties the queue for a complete rebuild. At most three corrections are allowed under the same task.
- Genuine simulation or policy failures do not automatically mean construction was wrong and do not justify unchanged rebuilds.
- The reviewer does not ask clarification questions. Missing construction inputs remain the builder's responsibility before simulation.
- User-specified gas conditions are advisory warnings. Configured backend policies remain mandatory. Explicit non-gas conditions, such as all-or-none, remain intent requirements.
- Added an exact rational comparison helper for reviewer conditions. Its model-facing tool is named `reference_calculator` and returns boolean comparison results. The ordinary floating-point reference calculator remains available to the builder.

Main code: [reviewer.ts](../agents/openai-sdk/src/minimal/reviewer.ts), [intent-review.ts](../core/src/transactions/intent-review.ts).

## 4. Publish an approved stored simulation

- Added a trusted workflow that binds task, attempt, owner, chat, selected wallet, chain, snapshot, simulation, and review.
- The builder does not receive `execute_txn` or `propose_transaction` as active handoff tools in the reviewed chat flow. `execute_txn` can appear as a host-generated observation; it is not an LLM-selected simulation ID.
- Host code publishes an approved send request from its stored simulation. Publication does not invoke preparation/simulation again.
- Repeated publication returns the existing ticket instead of creating another one.
- Recheck simulation age, the policy/blocked-address fingerprint, and transaction snapshot/handoff integrity before publication.
- Superseded, abandoned, stale, mismatched, or unapproved attempts cannot publish.
- An approved prepare-only request produces a reviewed preview and no signable execution ticket.

“No second simulation at publication” does not mean every step runs on a fork only once: exclusion replay and construction corrections can require additional internal simulation passes.

Main code: [reviewed-execution.ts](../core/src/transactions/reviewed-execution.ts).

## 5. Simulation exclusions and policy corrections

- Replaced recipient-type/independence heuristics that could discard otherwise successful transfers after another item failed.
- Eligible item failures are removed, and the remaining ordered candidate is checked on a fresh fork. Successful self-transfers, token transfers, and contract calls are not rejected merely because of their recipient type.
- Preserve original item numbering, failure reasons, exclusions, and the mapping to compacted executable steps.
- Individual denials such as `recipient_blocked`, `transaction_limit_exceeded`, and `unsupported_operation` can exclude the affected item.
- Access, infrastructure, integrity, invalid-context/policy, and other non-skippable failures continue to block preparation.
- Evaluate cumulative post-simulation gas policy once on the final successfully simulated candidate instead of repeatedly treating cumulative reports as individual post-policy checks.
- Evaluate aggregate amount/spending rules against the final executable candidate. An aggregate denial does not trigger removal of extra valid items merely to fit the limit.
- Later swap work adds explicit prerequisite exclusions: removing an approval removes its dependent swap as well, without removing unrelated items.

This remains a fresh-fork drop-and-replay implementation. Per-step snapshot restoration was not introduced.

## 6. Tagged contract policy and actual token spending

- Carried structured call annotations and parameter tags through smart building, intent validation/hashing, storage, and policy evaluation.
- Validate annotation shape, role/type compatibility, and canonical calldata decoding.
- Extract tagged recipients and outgoing token quantities for applicable policy checks. Preserve explicit `not_evaluated` results for unsupported or missing semantics.
- Extend batch spending calculations to include identified token spending from contract calls.
- Record confirmed token spending from receipt evidence and use it in historical spending calculations.
- Do not count a declared maximum input ceiling as the actual historical amount spent.
- Retain a limited compatibility fallback for older direct ERC-20 transfers; missing contract-call receipt evidence is not asserted to be zero spending.
- For supported swaps, decode input token, input quantity, and recipient from calldata. Count native ETH input once rather than also treating it as WETH spending.
- Check nonzero approvals against applicable per-transaction token caps, while keeping approval grants out of transferred-token prompt/day/month totals. Approving and then swapping 100 tokens must not appear as 200 tokens transferred.
- Recognize zero-allowance revocation without counting it as outgoing token spending.

Arbitrary contract calls already existed in the baseline. The additions here are annotation validation, tagged policy interpretation, and receipt-based spending accounting; they do not establish complete semantics for every contract.

## 7. Wallet execution and duplicate-prompt protection

- Replaced the confirmed-prefix cursor with individual transaction status handling.
- Rejecting one wallet confirmation skips that item and permits later independent items to continue.
- After the wallet returns a hash and the backend acknowledges it, advance to the next independent request without waiting for mining confirmation.
- Keep submitted transactions under verification even if the unsent remainder is cancelled.
- Added partial-completion status and per-item progress counts.
- Added one shared frontend execution controller across Chat and Activity. Repeated announcements/views reuse the same job; jobs for the same wallet are serialized.
- Strengthened backend wallet claims to serialize prompts across tickets/tabs, with durable attempt IDs and claim/authorize/report ownership checks.
- Preserve `claim → preflight → authorize → wallet → report hash → verify`. Ambiguous pre-hash outcomes are not automatically released or resent.
- Retain verified-hash recovery for an interrupted signing attempt.
- Added execution-runtime/background watcher support for submitted receipts, alongside app-session verification.
- Reviewed send requests begin wallet handoff automatically; the ordinary path no longer requires a separate platform approval before the wallet confirmation. Manual continue/recovery controls remain where needed.

Main code: [execution.service.ts](../core/src/execution/execution.service.ts), [controller.ts](../frontend/src/features/execution/controller.ts), [runner.ts](../frontend/src/features/execution/runner.ts).

## 8. Per-request Autopay and account-mismatch fix

- Enabling an Autopay session makes it available; it no longer selects Autopay for every chat request.
- Added **Use Autopay for this request** in the chat composer. Normal requests default to connected-wallet signing.
- Preserve the selected mode during clarification and capture it for retries; reset the composer selection after completion/cancellation/error.
- Validate the opted-in session's owner, network, wallet, and current live-session identity.
- Send the secret session token separately from chat text. Only the execution mode and a non-secret authorized session reference travel through trusted agent/MCP metadata.
- Use the same authoritative execution-wallet selector at the reference gate and MCP account validation. This fixes comparing an Autopay transaction account against the UI login wallet.
- Bind the selected session to the stored simulation and ticket. The executor considers only explicitly opted-in tickets and cannot switch them to another session or wallet.
- Keep Autopay tickets out of the frontend's MetaMask runner. Their UI shows Autopay progress instead of a connected-wallet signing action.
- Include execution mode/session binding in clarification-resumption context checks.
- Fix Autopay progress handling to use individual submitted/settled records rather than assuming a confirmed prefix.

The Autopay keystore, encryption, budget/arming infrastructure, and wallet management were already present. Its executor still follows its own sequential verification/error handling; ordinary wallet prompt pipelining should not be assumed to apply identically to Autopay.

## 9. Disabled-Autopay routes and polling

- Keep Autopay routes mounted even when the server feature is disabled, avoiding repeated route-not-found responses from the frontend.
- Status returns a normal response with `available: false`; disabled actions/results return `AUTOPAY_DISABLED`.
- Frontend polling respects feature availability and avoids repeatedly requesting unavailable results.

## 10. ERC-20 and Uniswap swap integration

- Added Sepolia WETH and chain-specific Uniswap SwapRouter02, QuoterV2, and factory lookups.
- Added `swap_tokens` to the registry, builder allowlists, prompts, and local/example configuration.
- Resolve supported token/deployment addresses server-side; check the selected wallet's balance/allowance and verify the RPC chain.
- Pin discovery, allowance/balance reads, and quotes to one block; choose the best quoted pool among supported fee tiers.
- Convert decimal input amounts exactly and reject excess precision rather than round it.
- Support registered ERC-20 input/output and native ETH input for exact-input, single-hop swaps.
- Derive and encode minimum output from slippage. Default is 50 bps (0.5%); the tool caps slippage at 500 bps (5%).
- Queue exact approval if needed, including a zero reset before replacing an insufficient nonzero USDT allowance.
- Keep approval/reset/swap JSON private from the builder agent. The reviewer receives original input references plus relevant token, slippage, and output-quote facts.
- Use the same simulation/reviewer/send-or-preview flow as other transactions; `swap_tokens` does not directly publish tickets.
- Add swap token discovery to simulator state reads and readable swap/minimum-output displays to the transaction panel and preview.
- Include the slippage limit in host-generated result messaging.

### Adaptation from the source commits

The source branch used an approval ticket followed by `continue_swap`, a fresh quote, and a separate swap ticket. This integration instead uses one reviewed batch containing the required approval/reset/swap steps.

The minimum output and calldata remain fixed after review. There is no separate automatic `continue_swap` re-quote/ticket pipeline. A changed market can cause preflight or execution to fail; a new quote requires a new preparation request.

## 11. Dependency handling and the stuck-continuation fix

- Added `dependsOn` positions to execution steps and transaction requests, included in the canonical intent hash.
- Validate that dependencies refer only to unique earlier steps.
- Offset dependency positions when a multi-step swap build is appended after earlier queued transactions.
- Remove descendants of an excluded prerequisite and remap surviving dependency positions during candidate compaction and reviewed publication.
- Enforce confirmation prerequisites in backend claim and authorization checks.
- Skip dependent unsent items after a prerequisite is rejected, reverted, or otherwise fails; preserve unrelated prepared items where the execution path permits continuation.
- Wait for approval confirmation before asking the wallet to sign the dependent swap.
- Fixed the observed hang where the panel showed a confirmed approval but the shared runner still waited on a view-owned callback. The runner now reads persisted backend status once per second only while a prerequisite is pending, independently of the React view's lifecycle.
- Stop an expired pending dependency wait instead of waiting indefinitely. Already confirmed approvals are not replayed when resuming an existing ticket.

The frontend WebSocket still renders live progress. Receipt waiting inside the shared runner no longer depends on the view's WebSocket callback surviving navigation or replacement.

## 12. Token approvals and revocation UI

- Added authenticated `GET /chat/transactions/approvals` for the signed-in wallet and chain.
- Discover token/spender pairs from recent confirmed app transactions, deduplicate them, and read current allowances and token metadata on-chain.
- Bound the history scan and RPC concurrency. Empty results do not require an RPC call.
- Added a Permissions panel with allowance display, refresh, token/spender details, and explicit revocation confirmation.
- Revocation submits `approve(spender, 0)` from the matching connected wallet, waits for its receipt, and reads allowance again before reporting success.
- Clearly indicate that revocation costs gas and takes effect after confirmation.

This list is not a complete external approval index: older approvals, approvals made outside the app, and approvals from another wallet can be absent. The panel is scoped to the signed-in wallet, not an aggregate of UI and Autopay wallets.

## 13. Routes and event changes

| Surface | Change |
| --- | --- |
| WebSocket `chat.send` | Added per-request `executionMode` and conditional Autopay session authorization. |
| Chat `ticket_ready` event | Includes execution mode, so an Autopay ticket does not open the wallet-signing runner. |
| Chat `simulation_ready` event | Announces an approved prepare-only simulation preview. |
| `GET /chat/simulations/:id` | Added owner-scoped access to approved reviewed simulation details, original items, warnings, and exclusions. |
| Existing ticket/execution APIs | Extended individual progress, skipped/partial states, claims, and dependency enforcement. |
| `/autopay` | Remains mounted when disabled and reports availability explicitly. |
| `GET /chat/transactions/approvals` | Added current-allowance listing for recorded approval candidates. |

Existing authenticated HTTP/WebSocket infrastructure and the separate execution HTTP handler were retained; this work was not a backend framework or transport rewrite.

## 14. Database changes

Migrations 1–36 were preserved. This integration appended:

| Migration | Stored change |
| --- | --- |
| 37 — `confirmed_token_spending` | `trxn_status.token_spending_json` for confirmed receipt evidence. |
| 38 — `transaction_intent_review` | `transaction_attempts` for task/attempt snapshots, simulation/review links, correction counts, policy fingerprint and lifecycle; `reference_origins` for scoped provenance. |
| 39 — `transaction_wallet_progress` | Skipped transaction and partial execution support, plus durable `execution_wallet_claims`. |

Per-request Autopay references, swap quote snapshots, and dependency data use existing stored JSON structures. The later Autopay/swap additions did not require another migration.

Earlier development database resets were local maintenance requested during testing, not a required deployment step or a new automatic reset behavior. Migration 26's historical name mismatch is not a new rename introduced here.

## 15. Prompt, interface, and test updates

- Replaced older instructions telling the model to copy builder output into a final proposal with the current queue/simulation/review responsibilities.
- Clarified builder versus reviewer duties, send versus prepare-only authorization, bounded corrections, advisory gas conditions, and host-controlled publication.
- Added accurate Activity, Permissions, Phonebook, Autopay, swap, and revocation guidance.
- Extended tests for intent review/provenance, publication integrity, migration compatibility, partial simulation, actual token spending, wallet rejection/claims, duplicate starts, background verification, and disabled-feature polling.
- Added swap tests for exact quantities, minimum output, pinned reads, liquidity/RPC failures, native input, allowance handling, USDT reset, dependency remapping and execution gating.
- Added real MCP-boundary tests using separate login and Autopay addresses, and frontend regression coverage for continuing from persisted approval status without a view subscription.

Implementation tests, typechecks, and builds passed during the work. These checks use test/mocked dependencies where appropriate; they do not establish that every live RPC, liquidity route, model interpretation, or wallet interaction works end-to-end.

## 16. Current limitations and reported open issues

- Native ETH output and multi-hop swaps are unsupported by `swap_tokens`.
- Swaps are limited to the registered tokens/deployments and supported pool fee tiers. Missing liquidity or failed quotes stop construction.
- Quotes are fixed after review; automatic fresh quoting after approval is not part of this batch design.
- Approval-specific dependencies are supported, but arbitrary dependencies between all user-requested operations are not inferred automatically.
- Clarification rebuilds the task; it does not restore a mutable partially built queue.
- Pre-hash reload recovery requires a known hash or explicit recovery action; automatic resend remains prohibited.
- General contract/NFT/internal-effect policy coverage remains best-effort. `not_evaluated` is not proof that a check passed.
- The latest commit message reports unresolved calculator/decimal handling, inconsistent interpretation of “convert” versus “swap” and token names, combined swap-and-pay behavior/output-amount handling, and address-list verification concerns. These are recorded development observations, not fixes completed by this document.
- The approved preview exists, but preview/detail presentation parity was also noted as unfinished in the Autopay commit message.

## 17. Current high-level flow

```text
Sanitized request + saved clarification answers + authorized execution mode
  → builder tool calls
  → private queue of unsigned transactions and source references
  → simulate_transaction({})
  → policy checks + simulation + eligible-subset replay where necessary
  → stored simulation + fresh intent review
      → construction mismatch: bounded whole-queue rebuild
      → cannot proceed: explain the blocker
      → approved prepare-only: owner-visible reviewed preview
      → approved send: publish one ticket from the stored eligible result
          → connected-wallet mode: shared wallet runner
          → opted-in Autopay mode: authorized Autopay executor
          → dependency confirmations + hash reporting + receipt verification
          → per-item progress and final/partial outcome
```

To inspect the exact pinned implementation difference from the repository root:

```bash
git diff --stat 96e8ad279813f1afcbbb9aed07175b7f1f10c0e9 5a0155a358bbfdcbbe4fdc3934d29178078f59b0
git diff 96e8ad279813f1afcbbb9aed07175b7f1f10c0e9 5a0155a358bbfdcbbe4fdc3934d29178078f59b0
```
