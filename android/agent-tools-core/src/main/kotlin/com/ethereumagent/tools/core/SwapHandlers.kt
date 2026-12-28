package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolException
import com.ethereumagent.tools.contract.ToolOutput
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*

private const val RECEIPT_WAIT_MS = 120_000L
private const val RECEIPT_POLL_MS = 2_000L
private val SWAP_FIELDS = setOf("chainId", "tokenIn", "tokenOut", "amountIn", "slippageBps")

/** EIP-7702 delegation designator (0xef0100 ++ address): code an EOA carries after delegating, still key-controlled. */
private val DELEGATION_DESIGNATOR = Regex("^0xef0100[0-9a-fA-F]{40}$", RegexOption.IGNORE_CASE)

/** An account that can send its own transactions: no code, or only an EIP-7702 delegation. */
internal fun isEoaCode(code: String) = code == "0x" || DELEGATION_DESIGNATOR.matches(code)

internal fun ToolHandlers.swapChain(chainId: Long) =
    SwapChain(ports.chainReads ?: throw ToolException("INTERNAL_ERROR", "Swap chain reads are not configured."), chainId)

internal suspend fun ToolHandlers.swapAccount(context: ToolCallContext): ConnectedAccount {
    val account = ports.connectedAccount?.account(context)
        ?: throw ToolException("WALLET_NOT_CONNECTED", "Connect a wallet to swap tokens.")
    if (account.type != "eoa" || !ADDRESS.matches(account.address)) invalid("Swaps require a connected EOA.")
    return account
}

internal suspend fun ToolHandlers.swapTokens(args: JsonObject, context: ToolCallContext): ToolOutput {
    args.rejectUnknown(SWAP_FIELDS)
    val tokenIn = swapSymbol(args.requiredString("tokenIn"), "tokenIn")
    val tokenOut = swapSymbol(args.requiredString("tokenOut"), "tokenOut")
    if (tokenOut == "ETH") invalid("Use a registered ERC-20 output token such as WETH.", "tokenOut")
    val slippage = args.integer("slippageBps") ?: 50
    if (slippage !in 1..500) invalid("Slippage must be 1 to 500 basis points.", "slippageBps")
    val account = swapAccount(context)
    val chainId = args.integer("chainId")
        ?: invalid("chainId is required: pass the network the user named, or the default network from your instructions if they named none.", "chainId")
    if (chainId !in 1..9_007_199_254_740_991L) invalid("chainId must be a positive safe integer.", "chainId")
    val chain = swapChain(chainId)
    val raw = codec.resolveString(context, args.requiredString("amountIn"), "amountIn").trim()
    val request = SwapRequest(
        tokenIn, tokenOut, swapUnits(raw, chain.deployment.token(if (tokenIn == "ETH") "WETH" else tokenIn).decimals).toString(),
        slippage.toInt(),
    )
    val input = request.input(chain.deployment)
    if (input.address == request.output(chain.deployment).address) invalid("Use different input and output tokens.", "tokenOut")
    val owner = account.address
    val (quote, allowance) = swapRpc {
        val block = chain.latestBlock()
        if (!isEoaCode(chain.code(owner, block))) invalid("Swaps require an EOA.")
        requireBalance(chain, owner, request, block)
        chain.quote(request, block) to if (request.native) null else chain.allowance(owner, input, block)
    }
    if (allowance == null || allowance >= request.amountIn.toBigInteger()) {
        return swapView(context, prepareSwap(context, chainId, owner, quote))
    }
    val approval = prepareApproval(context, chainId, owner, request)
    if (approval.ticketId == null) return approvalView("approval_blocked", reason = approval.reason)
    val ticket = approval.ticketId
    if (!approval.created) {
        return if (approval.sameRequest) continueSwap(
            buildJsonObject { put("approvalTicketId", ticket) }, context,
        ) else approvalView("approval_blocked", reason = "APPROVAL_IN_PROGRESS")
    }
    executeTxn(buildJsonObject { put("ticketId", ticket) }, context, internalApproval = true)
    return withTimeoutOrNull(RECEIPT_WAIT_MS) {
        while (true) {
            val result = continueSwap(buildJsonObject { put("approvalTicketId", ticket) }, context, quietRpc = true)
            if ((result as ToolOutput.Json).value.jsonObject["status"]?.jsonPrimitive?.content != "approval_required") return@withTimeoutOrNull result
            delay(RECEIPT_POLL_MS)
        }
        @Suppress("UNREACHABLE_CODE")
        approvalView("approval_required", ticket)
    } ?: approvalView("approval_required", ticket)
}

/** One continuation per approval at a time, process-wide: the agent's polling and app recovery can race. */
private object SwapContinuationLocks {
    private val locks = java.util.concurrent.ConcurrentHashMap<String, kotlinx.coroutines.sync.Mutex>()
    fun of(approvalTicketId: String) = locks.getOrPut(approvalTicketId) { kotlinx.coroutines.sync.Mutex() }
}

internal suspend fun ToolHandlers.continueSwap(
    args: JsonObject,
    context: ToolCallContext,
    quietRpc: Boolean = false,
): ToolOutput {
    args.rejectUnknown(setOf("approvalTicketId"))
    val id = args.requiredString("approvalTicketId").trim()
    if (id.length > 128) invalid("approvalTicketId is too long.", "approvalTicketId")
    // Serialized so a swap ticket is prepared once: the second caller sees the stored result.
    return SwapContinuationLocks.of(id).withLock { continueSwapLocked(id, args, context, quietRpc) }
}

private suspend fun ToolHandlers.continueSwapLocked(
    id: String,
    args: JsonObject,
    context: ToolCallContext,
    quietRpc: Boolean,
): ToolOutput {
    val store = store()
    val pending = store.swapContinuation(context.userId, context.chatSessionId, id)
        ?: throw ToolException("TICKET_NOT_FOUND", "The swap approval was not found in this chat.")
    pending.result?.let { return swapView(context, it) }
    pending.terminalReason?.let { return approvalView("approval_blocked", id, it) }
    val approval = store.simulationByTicket(pending.userId, pending.sessionId, id)
        ?: throw ToolException("TICKET_NOT_FOUND", "The swap approval ticket is missing.")
    val row = store.executionSteps(pending.userId, pending.sessionId, id).singleOrNull()
    if (row == null) {
        if (ports.clock.nowMs() >= (approval.ticketExpiresAtMs ?: 0) && !ActiveExecutions.hasTicket(id)) {
            return endApproval(pending, "TICKET_EXPIRED")
        }
        return approvalView("approval_required", id)
    }
    if (row.status in ExecutionStepStatus.UNRESOLVED) {
        if (!ActiveExecutions.hasTicket(id)) reconciler.reconcile(pending.userId)
        if (store.executionSteps(pending.userId, pending.sessionId, id).singleOrNull()?.status in ExecutionStepStatus.UNRESOLVED) {
            return approvalView("approval_required", id)
        }
        return continueSwapLocked(id, args, context, quietRpc)
    }
    if (row.status == ExecutionStepStatus.REVERTED) return endApproval(pending, row.errorCode ?: "APPROVAL_REVERTED")
    if (row.status !in setOf(ExecutionStepStatus.SENT, ExecutionStepStatus.CONFIRMED)) {
        return endApproval(pending, row.errorCode ?: "APPROVAL_FAILED")
    }
    val hash = row.txHash?.takeIf(HASH::matches) ?: return endApproval(pending, "APPROVAL_TRANSACTION_MISMATCH")
    val chain = swapChain(pending.chainId)
    val step = approvalStep(pending.chainId, pending.request.tokenIn, pending.request.amountIn)
    val receipt = try {
        swapRpc { chain.receipt(hash, pending.owner, step) }
    } catch (e: ToolException) {
        if (!quietRpc) throw e
        return approvalView("approval_required", id)
    }
    when (receipt) {
        null -> return approvalView("approval_required", id)
        SwapReceipt.REVERTED -> return endApproval(pending, "APPROVAL_REVERTED")
        SwapReceipt.MISMATCH -> return endApproval(pending, "APPROVAL_TRANSACTION_MISMATCH")
        SwapReceipt.CONFIRMED -> if (row.status != ExecutionStepStatus.CONFIRMED) {
            store.saveExecutionStep(row.copy(status = ExecutionStepStatus.CONFIRMED, updatedAtMs = ports.clock.nowMs()))
        }
    }
    val account = ports.connectedAccount?.account(context)
    if (account?.type != "eoa" || !account.address.equals(pending.owner, true) ||
        (account.chainId != null && account.chainId != pending.chainId)
    ) return approvalView("approval_required", id, "CONNECT_APPROVING_WALLET")

    val quote = try {
        swapRpc {
            val block = chain.latestBlock()
            val allowance = chain.allowance(pending.owner, pending.request.input(chain.deployment), block)
            if (allowance < pending.request.amountIn.toBigInteger()) {
                endApproval(pending, "ALLOWANCE_INSUFFICIENT")
                invalid("The confirmed allowance does not cover the swap.", "amountIn")
            }
            requireBalance(chain, pending.owner, pending.request, block)
            chain.quote(pending.request, block)
        }
    } catch (e: ToolException) {
        if (!quietRpc || e.code != "UPSTREAM_ERROR") throw e
        return approvalView("approval_required", id)
    }
    return swapView(context, prepareSwap(context.copy(turnId = pending.promptId), pending.chainId, pending.owner, quote, pending))
}

private suspend fun ToolHandlers.endApproval(pending: SwapContinuation, reason: String): ToolOutput {
    val current = store().atomically {
        val row = requireNotNull(store().swapContinuation(pending.userId, pending.sessionId, pending.approvalTicketId))
        if (row.result == null && row.terminalReason == null) store().saveSwapContinuation(row.copy(terminalReason = reason))
        row
    }
    current.result?.let {
        return swapView(ToolCallContext(pending.userId, pending.sessionId, turnId = pending.promptId), it)
    }
    return approvalView("approval_blocked", pending.approvalTicketId, current.terminalReason ?: reason)
}

private data class ApprovalPreparation(val ticketId: String?, val reason: String?, val created: Boolean, val sameRequest: Boolean)

private suspend fun ToolHandlers.prepareApproval(
    context: ToolCallContext, chainId: Long, owner: String, request: SwapRequest,
): ApprovalPreparation {
    val scope = PolicyScope(context.userId, owner.lowercase(), chainId)
    val snapshot = swapPolicy(scope)
    val store = store()
    val proposal = contractProposal(context, chainId, approvalStep(chainId, request.tokenIn, request.amountIn))
    val evaluation = evaluateContract(proposal, owner, snapshot)
    return store.atomically {
        val pending = store.pendingSwapContinuations(context.userId).firstOrNull { existing ->
            existing.chainId == chainId && existing.owner.equals(owner, true) && existing.request.tokenIn == request.tokenIn &&
                !canDiscardApproval(existing)
        }
        if (pending != null) {
            if (pending.sessionId != context.chatSessionId) return@atomically ApprovalPreparation(null, "APPROVAL_IN_PROGRESS", false, false)
            return@atomically ApprovalPreparation(pending.approvalTicketId, null, false, pending.request == request)
        }
        val record = persistContract(proposal, owner, snapshot, evaluation)
        record.ticketId?.let { id ->
            store.saveSwapContinuation(SwapContinuation(id, context.userId, context.chatSessionId, proposal.promptId, owner, chainId, request, ports.clock.nowMs()))
        }
        ApprovalPreparation(record.ticketId, record.reasonCode, true, true)
    }
}

private suspend fun ToolHandlers.canDiscardApproval(approval: SwapContinuation): Boolean {
    val ticket = store().simulationByTicket(approval.userId, approval.sessionId, approval.approvalTicketId) ?: return true
    val row = store().executionSteps(approval.userId, approval.sessionId, approval.approvalTicketId).singleOrNull()
    return if (row == null) {
        ports.clock.nowMs() >= (ticket.ticketExpiresAtMs ?: 0) && !ActiveExecutions.hasTicket(approval.approvalTicketId)
    } else row.status in setOf(ExecutionStepStatus.REJECTED, ExecutionStepStatus.FAILED, ExecutionStepStatus.CANCELLED, ExecutionStepStatus.REVERTED)
}

private suspend fun ToolHandlers.prepareSwap(
    context: ToolCallContext,
    chainId: Long,
    owner: String,
    quote: SwapQuote,
    continuation: SwapContinuation? = null,
): SwapPreparation {
    val scope = PolicyScope(context.userId, owner.lowercase(), chainId)
    val snapshot = swapPolicy(scope)
    val proposal = contractProposal(context, chainId, swapStep(chainId, owner, quote))
    val evaluation = evaluateContract(proposal, owner, snapshot)
    return store().atomically {
        val pending = continuation?.let { store().swapContinuation(it.userId, it.sessionId, it.approvalTicketId) }
        pending?.result?.let { return@atomically it }
        if (pending?.terminalReason != null) throw ToolException("TICKET_STALE", "The approval continuation has ended.")
        val record = persistContract(proposal, owner, snapshot, evaluation)
        val result = SwapPreparation(chainId, record.ticketId, quote, evaluation.check)
        if (pending != null) store().saveSwapContinuation(pending.copy(result = result))
        result
    }
}

internal fun ToolHandlers.contractProposal(context: ToolCallContext, chainId: Long, step: ProposalStep): Proposal {
    val now = ports.clock.nowMs()
    return Proposal(
        ports.ids.next("proposal"), context.userId, context.chatSessionId, context.turnId ?: "direct",
        chainId, listOf(step), ProposalStatus.CONTRACT_READY, now, now,
    )
}

/** Called inside the caller's store transaction so a ticket and its continuation are committed together. */
internal suspend fun ToolHandlers.persistContract(
    proposal: Proposal,
    owner: String,
    snapshot: PolicySnapshot,
    evaluation: ContractEvaluation,
): SimulationRecord {
    val scope = PolicyScope(proposal.userId, owner.lowercase(), proposal.chainId)
    if (swapPolicy(scope).revision != snapshot.revision) throw ToolException("TICKET_STALE", "The wallet policy changed during simulation.")
    val store = store()
    val check = evaluation.check
    val report = evaluation.report
    val now = ports.clock.nowMs()
    val available = report != null && check.blockedReason == null
    val ticketId = if (available) ports.ids.next("ticket") else null
    val reason = check.blockedReason
    val decision = when {
        available -> SimulationStepDecision(1, "passed")
        reason in CONTRACT_POLICY_FAILURES || report == null ->
            SimulationStepDecision(1, ExecutionStepStatus.POLICY_VIOLATED, "swap_policy", reason)
        else -> SimulationStepDecision(1, ExecutionStepStatus.SIMULATION_FAILED, "simulate", reason)
    }
    val record = SimulationRecord(
        simulationId = ports.ids.next("sim"), proposalId = proposal.proposalId, userId = proposal.userId,
        sessionId = proposal.sessionId, promptId = proposal.promptId, account = owner, chainId = proposal.chainId,
        blockNumber = report?.chain?.blockNumber, intentHash = report?.intentHash, passed = available,
        failedStep = if (available) null else 1, reasonCode = reason, report = report, ticketId = ticketId,
        ticketStatus = ticketId?.let { TicketStatus.ACTIVE }, ticketExpiresAtMs = ticketId?.let { now + ports.ticketTtlMs },
        createdAtMs = now, policyRevision = snapshot.revision, stepDecisions = listOf(decision), contractCheck = check,
    )
    store.saveProposal(proposal.copy(status = if (available) ProposalStatus.CONTRACT_READY else ProposalStatus.CONSUMED))
    store.saveSimulation(record)
    reason?.let { ports.policyLog.event(decision.stage ?: "swap_policy", 1, it) }
    return record
}

private val CONTRACT_POLICY_FAILURES = setOf("SLIPPAGE_LIMIT_EXCEEDED", "SLIPPAGE_UNVERIFIED", "GAS_LIMIT_EXCEEDED", "GAS_UNVERIFIED")

private suspend fun requireBalance(chain: SwapChain, owner: String, request: SwapRequest, block: SwapBlock) {
    if (chain.balance(owner, request, block) < request.amountIn.toBigInteger()) {
        invalid("The connected wallet has insufficient input balance.", "amountIn")
    }
}

internal suspend fun ToolHandlers.swapView(context: ToolCallContext, result: SwapPreparation): ToolOutput {
    val quote = result.quote
    val request = quote.request
    val deployment = swapDeployment(result.chainId)
    val decimals = request.output(deployment).decimals
    val inputDecimals = request.input(deployment).decimals
    suspend fun amount(value: String, precision: Int) = codec.redactAmount(context, formatSwapUnits(value, precision), "swap_tokens")
    val input = amount(request.amountIn, inputDecimals)
    val quoted = amount(quote.quotedAmountOut, decimals)
    val minimum = amount(quote.minimumAmountOut, decimals)
    val simulated = result.check.measurement?.let { amount(it.amountOut, decimals) }
    return ToolOutput.Json(buildJsonObject {
        put("status", if (result.ticketId != null) "awaiting_signature" else "blocked")
        put("proposal", buildJsonObject {
            put("status", if (result.ticketId != null) "awaiting_signature" else "blocked")
            result.ticketId?.let { put("ticketId", it); put("stepCount", 1) }
            result.check.blockedReason?.let { put("reasonCode", it) }
            result.check.revertReason?.let { put("warning", it) }
        })
        put("quote", buildJsonObject {
            put("chainId", result.chainId); put("tokenIn", request.tokenIn); put("tokenOut", request.tokenOut)
            put("amountIn", input); put("quotedAmountOut", quoted); put("minimumAmountOut", minimum)
            put("slippageBps", request.slippageBps); put("poolFee", quote.poolFee); put("quoteBlock", quote.quoteBlock)
            result.check.measurement?.let {
                put("simulatedAmountOut", simulated)
                put("simulatedSlippagePercent", it.slippagePercent)
                if (it.priceQuote) put("measurementSource", "pool_quote_after_revert")
            }
        })
    })
}

private fun approvalView(status: String, ticketId: String? = null, reason: String? = null): ToolOutput =
    ToolOutput.Json(buildJsonObject {
        put("status", status)
        put("approval", buildJsonObject {
            ticketId?.let { put("ticketId", it); put("stepCount", 1) }
            reason?.let { put("reasonCode", it) }
        })
        if (status == "approval_required") put("message", "The approval has no confirmed continuation yet. Check it with continue_swap.")
    })

private fun JsonObject.integer(key: String): Long? {
    val value = this[key] ?: return null
    return (value as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull
        ?: invalid("$key must be an integer.", key)
}
