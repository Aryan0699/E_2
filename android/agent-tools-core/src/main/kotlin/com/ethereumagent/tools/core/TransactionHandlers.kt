package com.ethereumagent.tools.core

import com.ethereumagent.simulator.contract.ExecutionAccount
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.NativeTransferStep
import com.ethereumagent.simulator.contract.SimulatorErrorCode
import com.ethereumagent.simulator.contract.SimulatorException
import com.ethereumagent.tools.contract.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*
import kotlin.coroutines.coroutineContext

/** Chains both the simulator and the wallet support. */
internal val SUPPORTED_CHAINS = setOf(1L, 11_155_111L)
internal const val MAX_PROPOSAL_STEPS = 10
private const val NATIVE_TRANSFER = "native_transfer"

internal fun ToolHandlers.store() = ports.transactions ?: throw ToolException("INTERNAL_ERROR", "Transaction storage is not configured.")
private fun ToolCallContext.promptId() = turnId ?: "direct"

private suspend fun ToolHandlers.connectedWallet(context: ToolCallContext): ConnectedAccount {
    val account = ports.connectedAccount?.account(context) ?: context.walletAddress?.let { ConnectedAccount("eoa", it) }
    if (account == null || !ADDRESS.matches(account.address)) throw ToolException("WALLET_NOT_CONNECTED", "No wallet is connected.")
    return account
}

private fun success(body: JsonObjectBuilder.() -> Unit = {}) = ToolOutput.Json(buildJsonObject { put("success", true); body() })

// ---------------------------------------------------------------- build_txn

/**
 * Adds one native transfer to this prompt's proposal (the "big JSON"). The first call of a prompt
 * creates the proposal and supersedes any other open proposal of the same chat. Returns only success.
 */
internal suspend fun ToolHandlers.buildTxn(args: JsonObject, context: ToolCallContext): ToolOutput {
    args.rejectUnknown(setOf("to", "value", "chain_id"))
    val chainId = proposalChain(args)
    val resolved = codec.resolveFields(context, args, setOf("to", "value"))
    val to = resolveAddress(resolved.requiredString("to").trim(), ports.contractReferences, chainId)
    val wei = ethToWei(resolved.requiredString("value").trim().replace(",", ""), allowZero = false)
    appendProposalStep(context, chainId) { index -> ProposalStep(index, NATIVE_TRANSFER, to, wei.toString()) }
    return success()
}

internal fun proposalChain(args: JsonObject): Long {
    val chainId = args.requiredLong("chain_id")
    if (chainId !in SUPPORTED_CHAINS) throw ToolException("UNSUPPORTED_CHAIN", "chain_id must be 1 (Ethereum) or 11155111 (Sepolia).", listOf(ToolErrorDetail("chain_id", "unsupported chain")))
    return chainId
}

/**
 * Adds one step to this prompt's proposal (the "big JSON"); build_txn and build_smart_txn both use it.
 * The first call of a prompt creates the proposal and supersedes any other open proposal of the same
 * chat. Returns the new step's index.
 */
internal suspend fun ToolHandlers.appendProposalStep(context: ToolCallContext, chainId: Long, step: (index: Int) -> ProposalStep): Int {
    val store = store()
    val now = ports.clock.nowMs()
    return store.atomically {
        val existing = store.openProposalForPrompt(context.userId, context.chatSessionId, context.promptId())
        val proposal = existing ?: Proposal(
            ports.ids.next("proposal"), context.userId, context.chatSessionId, context.promptId(), chainId,
            emptyList(), ProposalStatus.DRAFT, now, now,
        ).also { store.supersedeOpenProposals(context.userId, context.chatSessionId, it.proposalId, now) }
        if (proposal.chainId != chainId) throw ToolException("CHAIN_MISMATCH", "Every transaction of one request must be on the same chain.", listOf(ToolErrorDetail("chain_id", "differs from earlier transactions")))
        if (proposal.steps.size >= MAX_PROPOSAL_STEPS) throw ToolException("PROPOSAL_FULL", "A request can contain at most $MAX_PROPOSAL_STEPS transactions.")
        if (existing != null && existing.status != ProposalStatus.DRAFT) {
            // Adding a step invalidates an earlier simulation of this proposal and its ticket.
            store.supersedeActiveTickets(context.userId, context.chatSessionId)
        }
        val added = step(proposal.steps.size + 1)
        store.saveProposal(proposal.copy(steps = proposal.steps + added, status = ProposalStatus.DRAFT, updatedAtMs = now))
        added.stepIndex
    }
}

// ---------------------------------------------------------------- simulate_txn

/** Simulates a proposal and issues a ticket for the retained transfers. */
internal suspend fun ToolHandlers.simulateTxn(
    args: JsonObject,
    context: ToolCallContext,
    deploymentProposal: String? = null,
    expectedAccount: String? = null,
): ToolOutput {
    args.rejectUnknown(emptySet())
    val store = store()
    val simulator = ports.simulation ?: throw ToolException("INTERNAL_ERROR", "Transaction simulation is not configured.")
    val account = connectedWallet(context)
    if (expectedAccount != null && !account.address.equals(expectedAccount, true)) {
        throw ToolException("WRONG_ACCOUNT", "The connected wallet changed.")
    }
    val proposal = (if (deploymentProposal == null) store.latestOpenProposal(context.userId, context.chatSessionId)
        else store.proposal(context.userId, context.chatSessionId, deploymentProposal))
        ?.takeIf { it.steps.isNotEmpty() } ?: throw ToolException("NO_PROPOSAL", "This chat has no transactions to simulate.")
    val deploying = proposal.steps.any { it.deployment != null }
    if (deploying != (deploymentProposal != null)) {
        throw ToolException("DEPLOYMENT_REVIEW_REQUIRED", "Review the deployment from Smart Contract Mode.")
    }
    val intent = ExecutionIntent(
        version = "1", requestId = proposal.proposalId, chainId = proposal.chainId,
        account = ExecutionAccount("eoa", account.address),
        steps = proposal.steps.map { if (deploying) DeploymentRuntime.deploymentIntentStep(it) else NativeTransferStep(it.kind, it.to, it.value, it.data) },
    )
    val scope = PolicyScope(context.userId, account.address.lowercase(), proposal.chainId)
    // Without a saved policy (revision 0) this is a no-limits policy, so payments still simulate and execute.
    val snapshot = ports.policy?.readSafely(scope)
    val evaluation = try {
        if (snapshot == null) {
            PolicySimulation(simulator.simulate(intent), emptyList())
        } else {
            val replayable = simulator as? ReplaySimulationPort
                ?: throw ToolException("SIMULATION_UNAVAILABLE", "Pinned simulation replay is not configured.")
            val rules = TransactionPolicy(snapshot.rules)
            val spent = if (rules.hasDailyCap) store.spent(scope, ports.clock.nowMs()) else java.math.BigInteger.ZERO
            if (deploying) simulateDeployment(replayable, intent, proposal.steps, rules, spent, ports.policyLog)
            else simulateWithPolicy(replayable, intent, proposal.steps, rules, spent, ports.policyLog)
        }
    }
    catch (error: CancellationException) { throw error }
    catch (error: SimulatorException) { throw simulatorFailure(error) }
    coroutineContext.ensureActive()

    val report = evaluation.report
    val retainedCount = if (snapshot == null) proposal.steps.size else evaluation.steps.count { it.retained }
    val deploymentValid = !deploying || report != null && snapshot != null &&
        retainedCount == proposal.steps.size && proposal.steps.zip(report.steps).all { (step, facts) ->
            val address = step.deployment?.predictedAddress
            address == null || facts.output.equals("0x" + address.drop(2).padStart(64, '0'), true)
        }
    val passed = report != null && report.outcome.allSucceeded && report.steps.size == retainedCount &&
        retainedCount > 0 && deploymentValid
    if (deploying && passed) {
        val evidence = requireNotNull(proposal.steps.first().deployment)
        val block = "0x" + report.chain.blockNumber.toBigInteger().toString(16)
        DeploymentRuntime(ports).verifyFactory(proposal.chainId, DeploymentFactory(evidence.factory, evidence.factoryCodeHash), block)
    }
    val failed = report?.steps?.firstOrNull { it.status != "success" }
    val skipped = evaluation.steps.firstOrNull { !it.retained }
    val now = ports.clock.nowMs()
    val ticketId = if (passed) ports.ids.next("ticket") else null
    val record = SimulationRecord(
        simulationId = ports.ids.next("sim"), proposalId = proposal.proposalId, userId = context.userId,
        sessionId = context.chatSessionId, promptId = context.promptId(), account = account.address,
        chainId = proposal.chainId, blockNumber = report?.chain?.blockNumber, intentHash = report?.intentHash,
        passed = passed, failedStep = if (passed) null else (skipped?.stepIndex ?: report?.outcome?.failedStep ?: failed?.index),
        reasonCode = if (passed) null else skipped?.reasonCode ?: safeReasonCode(failed?.reasonCode) ?: "simulation_failed",
        report = report, ticketId = ticketId, ticketStatus = ticketId?.let { TicketStatus.ACTIVE },
        ticketExpiresAtMs = ticketId?.let { Math.addExact(now, ports.ticketTtlMs) }, createdAtMs = now,
        policyRevision = snapshot?.revision, stepDecisions = evaluation.steps,
    )
    store.atomically {
        if (store.proposal(context.userId, context.chatSessionId, proposal.proposalId) != proposal) {
            throw ToolException("TICKET_STALE", "The transactions changed while they were being simulated.")
        }
        if (snapshot != null && ports.policy?.readSafely(scope)?.revision != snapshot.revision) {
            throw ToolException("TICKET_STALE", "The policy changed while these transfers were being simulated.")
        }
        store.supersedeActiveTickets(context.userId, context.chatSessionId)
        val updated = store.compareAndSetProposalStatus(
            proposal.proposalId, context.chatSessionId, ProposalStatus.OPEN,
            if (passed) ProposalStatus.SIMULATED else ProposalStatus.SIMULATION_FAILED, now,
        )
        if (!updated) throw ToolException("TICKET_STALE", "The transactions changed while they were being simulated.")
        store.saveSimulation(record)
    }
    val retainedIndexes = evaluation.steps.filter { it.retained }.map { it.stepIndex }.toSet()
    val duplicates = if (passed) duplicateWarnings(context, proposal.steps.filter { snapshot == null || it.stepIndex in retainedIndexes }) else emptyMap()
    return if (passed) success {
        put("ticketId", ticketId); put("stepCount", retainedCount)
        if (evaluation.steps.isNotEmpty()) put("steps", decisionsView(evaluation.steps))
        if (duplicates.isNotEmpty()) put("warnings", JsonArray(duplicates.keys.sorted().map { buildJsonObject { put("stepIndex", it); put("code", "possible_duplicate") } }))
    }
    else ToolOutput.Json(buildJsonObject {
        put("success", false); put("failedStep", record.failedStep); put("reasonCode", record.reasonCode)
        if (evaluation.steps.isNotEmpty()) put("steps", decisionsView(evaluation.steps))
    })
}

private fun decisionsView(decisions: List<SimulationStepDecision>) = JsonArray(decisions.map { decision ->
    buildJsonObject {
        put("stepIndex", decision.stepIndex)
        put("status", decision.status)
        decision.stage?.let { put("stage", it) }
        decision.reasonCode?.let { put("reasonCode", it) }
    }
})

private fun simulatorFailure(error: SimulatorException): ToolException = when (error.code) {
    SimulatorErrorCode.INVALID_INTENT, SimulatorErrorCode.UNSUPPORTED_CHAIN, SimulatorErrorCode.CHAIN_MISMATCH,
    SimulatorErrorCode.ACCOUNT_NOT_EOA, SimulatorErrorCode.RECIPIENT_NOT_EOA ->
        ToolException("SIMULATION_INVALID", "These transactions cannot be simulated (${error.code.name.lowercase()}).", cause = error)
    else -> ToolException("SIMULATION_UNAVAILABLE", "The simulator could not run (${error.code.name.lowercase()}).", cause = error)
}

// ---------------------------------------------------------------- execute_txn

/**
 * Executes the chat's latest passed simulation, identified by its ticket: the user reviews the
 * simulated transfers in the app, then every step is sent to the wallet one by one. A rejected
 * or failed step does not stop the remaining ones. Each step's outcome is stored.
 */
internal suspend fun ToolHandlers.executeTxn(
    args: JsonObject,
    context: ToolCallContext,
    internalApproval: Boolean = false,
    /** The user asked for this review themselves (e.g. "Review swap" on a saved ticket): no repeat guard. */
    userInitiated: Boolean = false,
    deploymentAuthorized: Boolean = false,
): ToolOutput {
    args.rejectUnknown(setOf("ticketId"))
    val ticketId = args.requiredString("ticketId").trim().also { if (it.length > 128) invalid("ticketId is too long.", "ticketId") }
    val store = store()
    val executor = ports.execution ?: throw ToolException("INTERNAL_ERROR", "Transaction execution is not configured.")
    var account = connectedWallet(context)
    val now = ports.clock.nowMs()

    val simulation = store.simulationByTicket(context.userId, context.chatSessionId, ticketId)
        ?: throw ToolException("TICKET_NOT_FOUND", "The ticket was not found in this chat.")
    when (simulation.ticketStatus) {
        TicketStatus.CONSUMED -> throw ToolException("TICKET_CONSUMED", "This ticket was already executed.")
        TicketStatus.SUPERSEDED -> throw ToolException("TICKET_STALE", "A newer simulation replaced this ticket.")
        TicketStatus.EXPIRED -> throw ToolException("TICKET_EXPIRED", "The ticket has expired.")
    }
    val proposal = store.proposal(context.userId, context.chatSessionId, simulation.proposalId)
        ?: throw ToolException("TICKET_STALE", "The simulated transactions no longer exist.")
    val deployment = proposal.steps.firstOrNull()?.deployment
    if (deployment != null && !deploymentAuthorized) {
        throw ToolException("DEPLOYMENT_REVIEW_REQUIRED", "Review the deployment from Smart Contract Mode.")
    }
    val deploymentRuntime = deployment?.let { DeploymentRuntime(ports) }
    val action = proposal.steps.singleOrNull()?.contract
    if (action?.operation == ContractOperation.APPROVAL && !internalApproval) {
        throw ToolException("INVALID_INPUT", "Approve swap allowance inside the swap tool.")
    }
    if (action == null && store.latestNativeSimulation(context.userId, context.chatSessionId)?.simulationId != simulation.simulationId) {
        throw ToolException("TICKET_STALE", "A newer simulation replaced this ticket.")
    }
    if (now >= (simulation.ticketExpiresAtMs ?: 0)) {
        store.compareAndSetTicketStatus(ticketId, context.chatSessionId, TicketStatus.ACTIVE, TicketStatus.EXPIRED)
        throw ToolException("TICKET_EXPIRED", "The ticket has expired.")
    }
    if (!account.address.equals(simulation.account, ignoreCase = true)) throw ToolException("WRONG_ACCOUNT", "The connected wallet is not the simulated sender.")
    if (account.chainId != null && account.chainId != simulation.chainId) {
        // Ask the app to switch the wallet session's network, then check again.
        if (executor.ensureChain(context.chatSessionId, simulation.chainId)) account = connectedWallet(context)
        if (account.chainId != null && account.chainId != simulation.chainId) {
            throw ToolException("WRONG_CHAIN", "The wallet is on a different network than these transactions.")
        }
        if (!account.address.equals(simulation.account, ignoreCase = true)) throw ToolException("WRONG_ACCOUNT", "The connected wallet is not the simulated sender.")
    }
    val scope = PolicyScope(context.userId, simulation.account.lowercase(), simulation.chainId)
    val policySource = ports.policy
    if (action != null && (simulation.contractCheck == null || policySource == null ||
            !contractBindingValid(proposal.chainId, simulation.account, proposal.steps.single()))) {
        throw ToolException("TICKET_STALE", "The contract ticket could not be verified.")
    }
    if (policySource != null && policySource.readSafely(scope).revision != simulation.policyRevision) {
        store.compareAndSetTicketStatus(ticketId, context.chatSessionId, TicketStatus.ACTIVE, TicketStatus.SUPERSEDED)
        ports.policyLog.event("ticket", null, "POLICY_CHANGED")
        throw ToolException("TICKET_STALE", "The policy changed. Run a new simulation.")
    }
    val plan = executionPlan(ticketId, context, simulation, proposal, duplicateWarnings(context, proposal.steps))
    if (!userInitiated && deployment == null) guardRepeatedExecution(context, proposal, plan)

    // Claim the ticket: exactly one execute_txn call can win it.
    store.atomically {
        if (!store.compareAndSetTicketStatus(ticketId, context.chatSessionId, TicketStatus.ACTIVE, TicketStatus.CONSUMED)) {
            throw ToolException("TICKET_CONSUMED", "This ticket was already executed.")
        }
        if (!store.compareAndSetProposalStatus(proposal.proposalId, context.chatSessionId, setOf(if (action == null) ProposalStatus.SIMULATED else ProposalStatus.CONTRACT_READY), ProposalStatus.EXECUTING, now)) {
            throw ToolException("TICKET_STALE", "The simulated transactions changed after the simulation.")
        }
    }

    val results = mutableMapOf<Int, ExecutionStepRecord>()
    var invalidation: String? = null
    var rejectedCheck: ContractCheck? = null
    suspend fun record(step: ExecutionPlanStep, status: String, txHash: String? = null, errorCode: String? = null, evidence: Pair<String?, String?>? = null) {
        val previous = results[step.stepIndex]
        val recordedAt = ports.clock.nowMs()
        val row = ExecutionStepRecord(
            ticketId, step.stepIndex, simulation.simulationId, proposal.proposalId, context.userId, context.chatSessionId,
            step.to, step.value, status,
            when {
                status == ExecutionStepStatus.POLICY_VIOLATED -> "blocked"
                simulation.policyRevision == null -> POLICY_NOT_CHECKED
                else -> "passed"
            },
            txHash, errorCode, recordedAt,
            nonceBefore = evidence?.first ?: previous?.nonceBefore, blockBefore = evidence?.second ?: previous?.blockBefore,
            attemptedAtMs = previous?.attemptedAtMs ?: recordedAt.takeIf { status == ExecutionStepStatus.PENDING },
            data = step.data,
        )
        store.saveExecutionStep(row); results[step.stepIndex] = row
    }
    ActiveExecutions.begin(ticketId, proposal.proposalId)
    var reviewAnswered = false
    try {
        reconciler.reconcile(context.userId)
        // The review cannot outlive the ticket: confirming later would act on a stale simulation.
        val reviewWindow = ((simulation.ticketExpiresAtMs ?: now) - ports.clock.nowMs()).coerceAtLeast(0)
        val approved = withTimeoutOrNull(reviewWindow) {
            if (simulation.contractCheck?.revertReason != null) executor.reviewRevertingSwap(plan) else executor.review(plan)
        }
        reviewAnswered = approved != null
        if (approved == null) {
            invalidation = "TICKET_EXPIRED"
            ports.policyLog.event("ticket", null, "TICKET_EXPIRED")
            plan.steps.forEach { record(it, ExecutionStepStatus.CANCELLED, errorCode = "REVIEW_TIMEOUT") }
        }
        val proposedSteps = proposal.steps.associateBy { it.stepIndex }
        // A rejection in the wallet ends the whole ticket: the wallet never prompts again for it.
        var rejectedInWallet = false
        for ((dispatchIndex, step) in plan.steps.withIndex()) {
            if (invalidation != null) break
            if (approved != true) {
                record(step, ExecutionStepStatus.CANCELLED, errorCode = "USER_CANCELLED"); continue
            }
            if (rejectedInWallet) {
                record(step, ExecutionStepStatus.CANCELLED, errorCode = "USER_REJECTED_EARLIER_STEP"); continue
            }
            // Evidence for reconciliation, taken before the wallet can use the nonce.
            val outcome = try {
                executor.sendChecked(plan, step) {
                    if (ports.clock.nowMs() >= (simulation.ticketExpiresAtMs ?: 0)) return@sendChecked "TICKET_EXPIRED"
                    if (action != null) {
                        val connected = swapAccount(context)
                        if (!connected.address.equals(plan.from, true)) return@sendChecked "WRONG_ACCOUNT"
                        if (connected.chainId != null && connected.chainId != plan.chainId) return@sendChecked "WRONG_CHAIN"
                        val current = swapPolicy(scope)
                        if (current.revision != simulation.policyRevision) return@sendChecked "POLICY_CHANGED"
                        val check = evaluateContract(proposal, plan.from, current, simulation.contractCheck, step).check
                        check.blockedReason?.let {
                            rejectedCheck = check
                            return@sendChecked it
                        }
                    }
                    if (deploymentRuntime != null) {
                        val liveAccount = connectedWallet(context)
                        if (!liveAccount.address.equals(plan.from, true)) return@sendChecked "WRONG_ACCOUNT"
                        if (liveAccount.chainId != plan.chainId) return@sendChecked "WRONG_CHAIN"
                        deploymentRuntime.verifyFactory(plan.chainId, DeploymentFactory(deployment.factory, deployment.factoryCodeHash))
                        val target = step.deployment?.predictedAddress
                        if (target != null && deploymentRuntime.code(plan.chainId, target) != "0x") {
                            return@sendChecked "DEPLOYMENT_ADDRESS_OCCUPIED"
                        }
                    }
                    val evidence = chainEvidence(plan.chainId, plan.from)
                    coroutineContext.ensureActive()
                    store.atomically {
                        val dispatchTime = ports.clock.nowMs()
                        if (dispatchTime >= (simulation.ticketExpiresAtMs ?: 0)) {
                            return@atomically "TICKET_EXPIRED"
                        }
                        if (policySource != null) {
                            val current = policySource.readSafely(scope)
                            if (current.revision != simulation.policyRevision) return@atomically "POLICY_CHANGED"
                            val rules = TransactionPolicy(current.rules)
                            if (rules.hasDailyCap) {
                                var amount = store.spent(scope, dispatchTime)
                                for (remaining in plan.steps.drop(dispatchIndex)) {
                                    val candidate = proposedSteps.getValue(remaining.stepIndex)
                                    val decision = rules.pre(candidate, amount)
                                    if (decision != null) return@atomically decision
                                    amount += candidate.value.toBigInteger()
                                }
                            }
                        }
                        record(step, ExecutionStepStatus.PENDING, evidence = evidence)
                        null
                    }
                }
            }
            catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                if (results[step.stepIndex]?.status == ExecutionStepStatus.PENDING) {
                    StepOutcome.Unconfirmed("INTERNAL_ERROR")
                } else {
                    StepOutcome.TicketInvalid(if (error is ToolException && error.code == "POLICY_UNAVAILABLE") error.code else "DISPATCH_CHECK_FAILED")
                }
            }
            when (outcome) {
                is StepOutcome.Sent -> {
                    record(step, ExecutionStepStatus.SENT, txHash = outcome.txHash)
                    if (deploymentRuntime != null && step.deployment != null) {
                        invalidation = try {
                            deploymentRuntime.verifyStep(plan.chainId, step.deployment, outcome.txHash)
                        } catch (error: CancellationException) {
                            throw error
                        } catch (_: Exception) {
                            "DEPLOYMENT_PROBE_UNAVAILABLE"
                        }
                        if (invalidation == null) record(step, ExecutionStepStatus.CONFIRMED, txHash = outcome.txHash)
                        if (invalidation == "DEPLOYMENT_REVERTED") {
                            record(step, ExecutionStepStatus.REVERTED, txHash = outcome.txHash, errorCode = invalidation)
                        }
                    }
                }
                StepOutcome.Rejected -> { record(step, ExecutionStepStatus.REJECTED, errorCode = "USER_REJECTED"); rejectedInWallet = true }
                is StepOutcome.Failed -> record(step, ExecutionStepStatus.FAILED, errorCode = safeReasonCode(outcome.code) ?: "WALLET_FAILURE")
                StepOutcome.Cancelled -> record(step, ExecutionStepStatus.CANCELLED, errorCode = "USER_STOPPED")
                is StepOutcome.Unconfirmed -> record(step, ExecutionStepStatus.UNCONFIRMED, errorCode = safeReasonCode(outcome.code) ?: "NO_ANSWER")
                is StepOutcome.TicketInvalid -> {
                    invalidation = safeReasonCode(outcome.code) ?: "DISPATCH_CHECK_FAILED"
                    ports.policyLog.event("ticket", step.stepIndex, requireNotNull(invalidation))
                }
            }
            if (deploymentRuntime != null && outcome !is StepOutcome.Sent && invalidation == null) {
                invalidation = "DEPLOYMENT_STEP_INCOMPLETE"
            }
        }
    } finally {
        withContext(NonCancellable) {
            // Interrupted: a step that was handed to the wallet may have been sent (unconfirmed);
            // a step never handed over certainly was not (cancelled).
            plan.steps.forEach { step ->
                when (results[step.stepIndex]?.status) {
                    null -> record(
                        step,
                        if (rejectedCheck?.blockedReason in setOf("SLIPPAGE_LIMIT_EXCEEDED", "SLIPPAGE_UNVERIFIED")) {
                            ExecutionStepStatus.POLICY_VIOLATED
                        } else ExecutionStepStatus.CANCELLED,
                        errorCode = invalidation ?: "INTERRUPTED",
                    )
                    ExecutionStepStatus.PENDING -> record(step, ExecutionStepStatus.UNCONFIRMED, errorCode = "INTERRUPTED")
                }
            }
            store.atomically {
                invalidation?.let { code ->
                    val status = if (code == "TICKET_EXPIRED") TicketStatus.EXPIRED else TicketStatus.SUPERSEDED
                    store.compareAndSetTicketStatus(ticketId, context.chatSessionId, TicketStatus.CONSUMED, status)
                    val rejected = rejectedCheck
                    if (rejected != null) {
                        store.simulationByTicket(context.userId, context.chatSessionId, ticketId)?.let {
                            store.saveSimulation(it.copy(contractCheck = rejected))
                        }
                    }
                }
                // Rebuildable only if the user never answered the review: once they decided, the ticket's
                // proposal is finished, so a later attempt needs a new request (and a new review).
                val reopen = invalidation != null && !reviewAnswered && results.values.none { it.attemptedAtMs != null }
                store.compareAndSetProposalStatus(
                    proposal.proposalId, context.chatSessionId, setOf(ProposalStatus.EXECUTING),
                    if (reopen && action == null) ProposalStatus.DRAFT else ProposalStatus.CONSUMED, ports.clock.nowMs(),
                )
            }
            ActiveExecutions.end(ticketId, proposal.proposalId)
        }
    }
    // A broadcast without an answer may already be mined: check once now.
    if (action != null || results.values.any { it.status == ExecutionStepStatus.UNCONFIRMED }) {
        reconciler.reconcile(context.userId)
        store.executionSteps(context.userId, context.chatSessionId, ticketId).forEach { results[it.stepIndex] = it }
    }
    val steps = plan.steps.map { results.getValue(it.stepIndex) }
    val rejectedSwap = action?.quote?.let { quote ->
        rejectedCheck?.let { (swapView(context, SwapPreparation(proposal.chainId, null, quote, it)) as ToolOutput.Json).value }
    }
    return ToolOutput.Json(buildJsonObject {
        put("success", steps.any { it.status in setOf(ExecutionStepStatus.SENT, ExecutionStepStatus.CONFIRMED) })
        rejectedSwap?.let { put("swap", it) }
        put("steps", stepsView(context, steps, simulation.stepDecisions))
        invalidation?.let { put("reasonCode", it); put("requiresNewSimulation", true) }
        if (steps.any { it.status == ExecutionStepStatus.UNCONFIRMED }) put("note", UNCONFIRMED_NOTE)
    })
}

internal const val UNCONFIRMED_NOTE = "Status unconfirmed: the wallet received the request but gave no answer, so the transfer may or may not have been sent. Do not build or send it again. Tell the user to check their wallet's activity, and check again later with execution_status."

/** The sender's pending nonce and the chain head, as decimals; null parts when the RPC is unavailable. */
private suspend fun ToolHandlers.chainEvidence(chainId: Long, from: String): Pair<String?, String?> {
    val rpc = ports.chainReads ?: return null to null
    fun dec(element: JsonElement?) = (element as? JsonPrimitive)?.contentOrNull?.takeIf { it.startsWith("0x") }?.let { java.math.BigInteger(it.drop(2).ifEmpty { "0" }, 16).toString() }
    val nonce = runCatching { dec(rpc.call(chainId, "eth_getTransactionCount", buildJsonArray { add(from); add("pending") })) }.getOrNull()
    val block = runCatching { dec(rpc.call(chainId, "eth_blockNumber", JsonArray(emptyList()))) }.getOrNull()
    return nonce to block
}

/**
 * Idempotency within one request (prompt): the agent may not reopen a review the user already answered.
 * - Once the user declined anything in this prompt (wallet rejection, or Cancel in the app's review),
 *   nothing more is executed for it: a declined review must not pop up again in another form.
 * - A step identical to one already sent, or possibly sent, for this prompt is never offered again.
 * A new user message is a new prompt, so the user can always ask again explicitly.
 */
private suspend fun ToolHandlers.guardRepeatedExecution(context: ToolCallContext, proposal: Proposal, plan: ExecutionPlan) {
    val store = store()
    val promptOf = mutableMapOf<String, String?>()
    val earlier = store.recentExecutionSteps(context.userId, ports.clock.nowMs() - REPEAT_WINDOW_MS)
        .filter { it.sessionId == context.chatSessionId && it.proposalId != proposal.proposalId }
        .filter { step ->
            promptOf.getOrPut(step.proposalId) { store.proposal(step.userId, step.sessionId, step.proposalId)?.promptId } == proposal.promptId
        }
    // A refused proposal can never run in this prompt: retire it so later builds start a fresh one.
    suspend fun retire() = store.atomically {
        store.compareAndSetTicketStatus(plan.ticketId, context.chatSessionId, TicketStatus.ACTIVE, TicketStatus.SUPERSEDED)
        store.compareAndSetProposalStatus(proposal.proposalId, context.chatSessionId, ProposalStatus.OPEN + ProposalStatus.CONTRACT_READY, ProposalStatus.SUPERSEDED, ports.clock.nowMs())
    }
    if (earlier.any { it.status == ExecutionStepStatus.REJECTED || (it.status == ExecutionStepStatus.CANCELLED && it.errorCode == "USER_CANCELLED") }) {
        retire()
        ports.policyLog.event("ticket", null, "USER_DECLINED")
        throw ToolException(
            "USER_DECLINED",
            "The user declined a transaction in this request. Do not build, simulate or execute it again; report the outcome and wait for the user's next message.",
        )
    }
    val submitted = earlier.filter { it.status in setOf(ExecutionStepStatus.SENT, ExecutionStepStatus.CONFIRMED) || it.status in ExecutionStepStatus.UNRESOLVED }
    val repeated = plan.steps.firstOrNull { step ->
        submitted.any { it.to.equals(step.to, true) && it.value == step.value && it.data.equals(step.data, true) }
    }
    if (repeated != null) {
        retire()
        ports.policyLog.event("ticket", repeated.stepIndex, "ALREADY_SUBMITTED")
        throw ToolException(
            "ALREADY_SUBMITTED",
            "An identical transaction was already sent (or may have been) for this request. Never resend it; use execution_status to check it.",
            listOf(ToolErrorDetail("stepIndex", repeated.stepIndex.toString())),
        )
    }
}

private const val REPEAT_WINDOW_MS = 6 * 60 * 60 * 1000L

/** Transfers identical to one sent (or possibly sent) by this user in the last 30 minutes, from any chat. */
private suspend fun ToolHandlers.duplicateWarnings(context: ToolCallContext, steps: List<ProposalStep>): Map<Int, String> {
    val recent = store().recentExecutionSteps(context.userId, ports.clock.nowMs() - 30 * 60_000)
        .filter { it.status in setOf(ExecutionStepStatus.SENT, ExecutionStepStatus.CONFIRMED) || it.status in ExecutionStepStatus.UNRESOLVED }
    return steps.mapNotNull { step ->
        val same = recent.firstOrNull { it.to.equals(step.to, true) && it.value == step.value && it.data.equals(step.data, true) } ?: return@mapNotNull null
        val minutes = ((ports.clock.nowMs() - same.updatedAtMs) / 60_000).coerceAtLeast(0)
        step.stepIndex to "The same transfer was ${if (same.status in setOf(ExecutionStepStatus.SENT, ExecutionStepStatus.CONFIRMED)) "sent" else "possibly sent"} $minutes min ago."
    }.toMap()
}

private fun executionPlan(ticketId: String, context: ToolCallContext, simulation: SimulationRecord, proposal: Proposal, warnings: Map<Int, String> = emptyMap()): ExecutionPlan {
    val report = simulation.report ?: throw ToolException("TICKET_STALE", "The ticket has no complete simulation.")
    val decisions = simulation.stepDecisions.associateBy { it.stepIndex }
    val retained = if (simulation.policyRevision == null && decisions.isEmpty()) proposal.steps
        else proposal.steps.filter { decisions[it.stepIndex]?.retained == true }
    if (retained.isEmpty() || retained.size != report.steps.size ||
        (!report.outcome.allSucceeded && simulation.contractCheck?.revertReason == null) ||
        (simulation.policyRevision != null && decisions.keys != proposal.steps.map { it.stepIndex }.toSet())) {
        throw ToolException("TICKET_STALE", "The ticket does not match the retained transfers.")
    }
    return ExecutionPlan(
        ticketId = ticketId, userId = context.userId, sessionId = context.chatSessionId, promptId = simulation.promptId,
        chainId = simulation.chainId, from = simulation.account,
        steps = retained.zip(report.steps).map { (step, facts) ->
            val check = simulation.contractCheck
            val revert = check?.revertReason != null
            ExecutionPlanStep(
                step.stepIndex, step.to, step.value, facts.estimatedGasCost, warnings[step.stepIndex],
                data = step.data, contract = if (check == null) null else step.contract?.review(proposal.chainId, check, facts),
                gas = facts.gasLimit.takeIf { revert }, maxFeePerGas = facts.maxFeePerGas.takeIf { revert },
                maxPriorityFeePerGas = facts.maxPriorityFeePerGas.takeIf { revert },
                call = step.call, deployment = step.deployment,
            )
        },
        balanceBefore = report.accountState.native.before, balanceAfter = report.accountState.native.after,
        estimatedGasCost = report.gas.estimated, blockNumber = report.chain.blockNumber,
        skippedSteps = proposal.steps.mapNotNull { step ->
            decisions[step.stepIndex]?.takeUnless { it.retained }?.let { SkippedTransfer(step, it) }
        },
    )
}

// ---------------------------------------------------------------- execution_status

internal suspend fun ToolHandlers.executionStatus(args: JsonObject, context: ToolCallContext): ToolOutput {
    args.rejectUnknown(setOf("ticketId"))
    val ticketId = args.requiredString("ticketId").trim()
    val store = store()
    val simulation = store.simulationByTicket(context.userId, context.chatSessionId, ticketId)
        ?: throw ToolException("TICKET_NOT_FOUND", "The ticket was not found in this chat.")
    reconciler.reconcile(context.userId) // resolve unknown outcomes from the chain before reporting
    val steps = store.executionSteps(context.userId, context.chatSessionId, ticketId)
    return ToolOutput.Json(buildJsonObject {
        put("ticketId", ticketId); put("ticketStatus", simulation.ticketStatus)
        put("steps", stepsView(context, steps, simulation.stepDecisions))
        if (steps.any { it.status in ExecutionStepStatus.UNRESOLVED }) put("note", UNCONFIRMED_NOTE)
    })
}

/** The LLM's view of execution steps: status codes only, and tx hashes as references. */
private suspend fun ToolHandlers.stepsView(context: ToolCallContext, steps: List<ExecutionStepRecord>, decisions: List<SimulationStepDecision>): JsonArray {
    val views = steps.associate { step -> step.stepIndex to buildJsonObject {
        put("stepIndex", step.stepIndex); put("status", step.status); put("policyStatus", step.policyStatus)
        step.txHash?.let { put("txHash", codec.redact(context, it, ReferenceFormat.TAG_TRANSACTION_HASH, "execute_txn")) }
        step.errorCode?.let { put("errorCode", it) }
    } }.toMutableMap()
    for (decision in decisions.filterNot { it.retained }) {
        views[decision.stepIndex] = buildJsonObject {
            put("stepIndex", decision.stepIndex)
            put("status", decision.status)
            put("policyStatus", if (decision.status == ExecutionStepStatus.POLICY_VIOLATED) "violated" else POLICY_NOT_CHECKED)
            decision.stage?.let { put("stage", it) }
            decision.reasonCode?.let { put("reasonCode", it) }
        }
    }
    return JsonArray(views.toSortedMap().values.toList())
}
