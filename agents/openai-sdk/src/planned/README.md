# Planner-assisted wallet runtime

Start from `core/`:

```sh
npm run http:planned
```

`http:minimal` still selects the single-agent runtime. Both share builders, simulation,
intent review, policy enforcement, Autopay and the wallet controller. Startup applies
migrations 40 (workflow checkpoints/root links) and 41 (remove database step caps).
Existing data and wallet claims are preserved; resetting the database is unnecessary.

## Runtime wiring

`src/shared/chat-runtime.ts` configures common environment/model settings, the state
store, MCP connection and reviewed wallet builder. Each architecture supplies its own
runtime factory: `minimal/chat-runtime.ts` creates the minimal runtime;
`planned/chat-runtime.ts` creates the planner and workflow coordinator. The shared
starter has no architecture switch or planner imports. Add another architecture by
creating its entry point and passing a runtime factory to `createConfiguredRuntime`.

## Flow

1. A tool-free planner organizes the full firewall-sanitized request and attachment
   evidence into logical subtasks. Short examples guide semantic grouping; there are
   no keyword or per-recipient splitting rules. The builder retains tool selection.
2. A code coordinator supplies the builder with the original and organized request,
   global conditions, active scope, prior outcomes, remaining objectives, clarification
   answers and relevant reference-origin chains. The reviewer receives that same scope.
3. Approved sends create a ticket from the reviewed simulation. The next subtask waits
   for that ticket to settle. Independent transactions *inside* a ticket retain fast
   hash-acknowledgement advancement; explicit prerequisites still need confirmation.
4. Failed prerequisites and partial results reach the next builder invocation. It can
   report blocked dependent work while continuing independently authorized objectives.
   It may revise only pending items, at most three times, using structured `pendingTasks`.
5. Missing construction inputs pause only the active subtask. Its masked conversation
   is retained. Answering rebuilds its fresh queue, preserving completed/published work.
   Later subtasks get compact summaries, not older tool conversations. Host-verified
   transaction outcomes are distinguished from builder-reported reasoning.
6. Prepare-only plans use a single combined construction/simulation/review scope for
   the buildable sequence. They never create an execution ticket. Missing exact amounts
   still require clarification; simulated proceeds are estimates, not actual receipts.
7. Chat shows the builder's validated wording. Verified settlement remains in workflow
   state and Activity, without technical per-stage chat messages. A fully completed request
   closes with `Request completed.`; partial/unsuccessful outcomes are identified separately.
   There is no extra model call for completion. Synchronous builder replies remain visible
   alongside the closing message, including prepare-only previews.

The original request remains the authority. A planner hint cannot authorize sending,
reset prompt spending limits, expand Autopay authorization or promise atomic execution
across separate tickets. Parent publication checks aggregate confirmed spending, plus
candidate spending. Token spending uses recorded receipt evidence. Configured cumulative
gas uses conservative reviewed maxima for earlier mined transactions, because actual
receipt fees are not currently persisted by verification. Unsent/skipped items do not
count as spending. No new receipt-to-amount adapter or document retrieval layer is added.

## Persistence, recovery and UI

Workflow JSON lives on `agent_runs`, per-stage state on `agent_steps`, and each child
transaction attempt links to its root run. One processing lease plus the invocation lock
prevents duplicate dispatch. Backend execution events advance awaiting workflows; one
reconciliation timer checks only awaiting-execution workflows (including ticket expiry).
An interrupted published stage resumes reconciliation after restart. An interrupted model
invocation without a published ticket stops explicitly rather than replaying unknown work.

Owner-checked `chat.workflow.subscribe` pushes snapshots; unsubscribe removes the listener.
Chat restores subscriptions on reconnect, refreshes history for background questions/results,
and forwards later tickets/previews to the shared controller. Optional `workflowReply`
metadata binds a clarification to a workflow, subtask and question version; stale metadata
is rejected. `/cancel` prevents further subtasks and new wallet authorizations. Already-open
wallet requests and broadcast transactions must still be reconciled in Activity.

## Limits and checks

There is **no fixed transaction-count limit** in either runtime. Queues, intent/report/tool
schemas, digests, execution listings, the database and step routes support positions above
ten (including HTTP positions above 99). No truncation or count-based auto-splitting occurs.
Existing payload limits (including 1 MB stored simulation JSON), model/token/time budgets,
policy limits and swap-builder structural validation still apply. Large cumulative simulation
reports can hit the payload budget and fail explicitly; this is not an unlimited-resource mode.
`PLANNER_MAX_STEPS` controls logical objectives, not transactions. The planner and builder/reviewer
share the configured token budget within each coordinator invocation.

Offline checks:

```sh
# agents/openai-sdk/
npm run typecheck
npm run test:minimal
npm run test:planned
node --import tsx scripts/minimal-review.test.ts
```
